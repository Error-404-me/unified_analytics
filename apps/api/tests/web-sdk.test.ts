import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { createClient, type Env, type KV } from '../../../packages/web-sdk/src/client.js';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, prepareDatabase } from './helpers/app.js';

const SITE = 'https://site.example';

/** The real SDK talking to a real listening API over HTTP, pretending to be a browser on SITE. */
describe('web SDK against the real API', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let base: string;
  let key: string;
  let projectId: string;
  let wrongOriginKey: string;

  const storage = (): KV => {
    const m = new Map<string, string>();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k), keys: () => [...m.keys()] };
  };

  function sdk(apiKey = key, origin = SITE, kv = storage(), fetchImpl: typeof fetch = fetch) {
    const env: Env = {
      fetch: (url, init) =>
        fetchImpl(url, {
          method: init.method,
          headers: { ...init.headers, origin, 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36' },
          body: init.body,
        }) as unknown as ReturnType<Env['fetch']>,
      now: () => Date.now(),
      random: Math.random,
      randomId: () => crypto.randomUUID(),
      storage: kv,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      language: () => 'en-US',
    };
    return createClient({ apiKey, endpoint: base }, env);
  }
  const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await app.pgPool.query(sql, params)).rows as T[];

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
    const { token } = await bootstrapAdmin(app);
    const make = async (name: string, allowedOrigins: string[]) => {
      const p = await app.inject({ method: 'POST', url: '/projects', headers: bearer(token), payload: { name, platform: 'website', allowedOrigins } });
      const id = p.json().project.id as string;
      const k = await app.inject({ method: 'POST', url: `/projects/${id}/api-keys`, headers: bearer(token), payload: { name: 'sdk' } });
      return { id, secret: k.json().secret as string };
    };
    const good = await make('SDK site', [SITE]);
    projectId = good.id;
    key = good.secret;
    wrongOriginKey = (await make('Another site', ['https://another.example'])).secret;
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  });
  after(async () => app.close());

  it('delivers page views and custom events that the server stores correctly', async () => {
    const client = sdk();
    client.page('/pricing?secret=1', { referrer: 'https://news.example/post?x=1', utm: { source: 'nl', medium: 'email', campaign: 'dec' } });
    client.track('signup_clicked', { plan: 'pro' });
    await client.flush();
    assert.equal(client.pending(), 0);

    const [visitor] = await rows<{ id: string; browser: string; os: string; language: string }>(
      'SELECT * FROM visitors WHERE project_id = $1', [projectId]);
    assert.equal(visitor!.browser, 'Chrome');
    assert.equal(visitor!.language, 'en-US');
    const [session] = await rows<{ entry_path: string; event_count: number; page_view_count: number; referrer: string; utm_source: string }>(
      'SELECT * FROM sessions WHERE visitor_id = $1', [visitor!.id]);
    assert.equal(session!.entry_path, '/pricing');
    assert.equal(session!.event_count, 2);
    assert.equal(session!.page_view_count, 1);
    assert.equal(session!.referrer, 'https://news.example/post');
    assert.equal(session!.utm_source, 'nl');
  });

  it('a lost response followed by a retry never double counts', async () => {
    let calls = 0;
    // First attempt reaches the server, but the "network" loses the answer.
    const flaky: typeof fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (++calls === 1) throw new TypeError('connection reset');
      return response;
    };
    const kv = storage();
    const client = sdk(key, SITE, kv, flaky);
    client.track('purchase');
    await client.flush();
    assert.equal(client.pending(), 1, 'the SDK believes the event is unsent');
    await client.flush(); // retry with the same eventId
    assert.equal(client.pending(), 0);
    const stored = await rows('SELECT 1 FROM events WHERE project_id = $1 AND name = $2', [projectId, 'purchase']);
    assert.equal(stored.length, 1);
  });

  it('delivers events saved by an earlier page load', async () => {
    const kv = storage();
    const down: typeof fetch = async () => { throw new TypeError('offline'); };
    const first = sdk(key, SITE, kv, down);
    first.track('written_offline');
    await first.flush();
    first.flushOnExit(); // page closes, queue persisted (the send fails too)
    first.destroy();
    const second = sdk(key, SITE, kv);
    assert.equal(second.pending(), 1);
    await second.flush();
    const stored = await rows('SELECT 1 FROM events WHERE project_id = $1 AND name = $2', [projectId, 'written_offline']);
    assert.equal(stored.length, 1);
  });

  it('switches itself off when the server refuses its origin or key, storing nothing', async () => {
    const before = Number((await rows<{ n: string }>('SELECT count(*) AS n FROM events'))[0]!.n);
    const wrongOrigin = sdk(wrongOriginKey, SITE); // key belongs to a project that does not allow SITE
    wrongOrigin.track('nope');
    await wrongOrigin.flush();
    assert.equal(wrongOrigin.isEnabled(), false);

    const badKey = sdk(`ua_abcdefgh_${'Z'.repeat(43)}`);
    badKey.track('nope');
    await badKey.flush();
    assert.equal(badKey.isEnabled(), false);
    assert.equal(Number((await rows<{ n: string }>('SELECT count(*) AS n FROM events'))[0]!.n), before);
  });

  it('splits a large backlog into several accepted batches', async () => {
    const client = sdk();
    for (let i = 0; i < 50; i++) client.track(`bulk_${i}`);
    await client.flush();
    assert.equal(client.pending(), 0);
    const stored = await rows<{ n: string }>(`SELECT count(*) AS n FROM events WHERE project_id = $1 AND name LIKE 'bulk_%'`, [projectId]);
    assert.equal(Number(stored[0]!.n), 50);
  });
});
