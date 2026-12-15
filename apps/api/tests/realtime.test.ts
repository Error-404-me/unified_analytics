import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { after, afterEach, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { JWT_ISSUER } from '../src/plugins/auth.js';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, forgeJwt, prepareDatabase, TEST_ORIGIN } from './helpers/app.js';

const SITE = 'https://site.example';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Msg = Record<string, any>;

/** A tiny WebSocket test client that remembers every message and lets tests wait for one. */
class Client {
  messages: Msg[] = [];
  closed: { code: number; reason: string } | null = null;
  private consumed = new Set<Msg>();
  private listeners: Array<() => void> = [];

  private constructor(readonly ws: WebSocket) {
    ws.addEventListener('message', (e) => {
      this.messages.push(JSON.parse(String(e.data)));
      this.notify();
    });
    ws.addEventListener('close', (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.notify();
    });
  }
  static connect(url: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const client = new Client(ws);
      ws.addEventListener('open', () => resolve(client), { once: true });
      ws.addEventListener('error', () => reject(new Error('connection failed')), { once: true });
    });
  }
  private notify() {
    for (const fn of [...this.listeners]) fn();
  }
  send(message: object | string) {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }
  /** Resolves with the first not-yet-consumed message matching `match`. */
  waitFor(match: (m: Msg) => boolean, timeoutMs = 3000): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = this.messages.find((m) => !this.consumed.has(m) && match(m));
        if (found) {
          this.consumed.add(found);
          cleanup();
          resolve(found);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        const counts: Record<string, number> = {};
        for (const m of this.messages) counts[m.type] = (counts[m.type] ?? 0) + 1;
        const errors = this.messages.filter((m) => m.type === 'error');
        reject(new Error(`timed out waiting for a message; received ${JSON.stringify(counts)} errors=${JSON.stringify(errors)} closed=${JSON.stringify(this.closed)}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.listeners = this.listeners.filter((l) => l !== check);
      };
      this.listeners.push(check);
      check();
    });
  }
  waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.closed) {
          cleanup();
          resolve(this.closed);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('timed out waiting for the connection to close'));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.listeners = this.listeners.filter((l) => l !== check);
      };
      this.listeners.push(check);
      check();
    });
  }
  of(type: string) {
    return this.messages.filter((m) => m.type === type);
  }
  close() {
    this.ws.close();
  }
}

describe('realtime (WebSocket)', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let token: string;
  let httpBase: string;
  let wsUrl: string;
  let web: { id: string; key: string };
  let web2: { id: string; key: string };
  const open: Client[] = [];

  const connect = async (url = wsUrl) => {
    const client = await Client.connect(url);
    open.push(client);
    return client;
  };
  const authed = async (jwt = token) => {
    const client = await connect();
    client.send({ type: 'auth', token: jwt });
    await client.waitFor((m) => m.type === 'auth_ok');
    return client;
  };
  const claims = (overrides: Record<string, unknown> = {}) => ({
    sub: randomUUID(), typ: 'access', iss: JWT_ISSUER, iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 600, ...overrides,
  });

  async function makeProject(name: string) {
    const created = await app.inject({
      method: 'POST', url: '/projects', headers: bearer(token),
      payload: { name, platform: 'website', allowedOrigins: [SITE] },
    });
    const id = created.json().project.id as string;
    const key = await app.inject({ method: 'POST', url: `/projects/${id}/api-keys`, headers: bearer(token), payload: { name: 'k' } });
    return { id, key: key.json().secret as string };
  }
  async function collect(project: { key: string }, events: object[], visitor = randomUUID()) {
    const res = await fetch(`${httpBase}/v1/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': project.key, origin: SITE },
      body: JSON.stringify({ anonymousId: visitor, events }),
    });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    return JSON.parse(text) as { accepted: number; duplicates: number };
  }
  const ev = (name: string, extra: Record<string, unknown> = {}) => ({
    eventId: randomUUID(), type: 'custom', name, timestamp: new Date().toISOString(), ...extra,
  });
  const view = (path: string, extra: Record<string, unknown> = {}) => ({
    eventId: randomUUID(), type: 'page_view', name: 'page_view', path, timestamp: new Date().toISOString(), ...extra,
  });

  /** Raw HTTP upgrade request, so tests can set an Origin header and read the refusal status. */
  function rawUpgrade(origin?: string, base = httpBase): Promise<{ status: number; error?: string; socket?: import('node:net').Socket }> {
    return new Promise((resolve, reject) => {
      const url = new URL(base);
      const req = http.request({
        host: url.hostname, port: url.port, path: '/realtime', agent: false, // never reuse a connection the server closed
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...(origin && { Origin: origin }),
        },
      });
      req.on('response', (res) => {
        res.on('error', () => undefined); // the server may reset the connection after refusing
        res.resume();
        resolve({ status: res.statusCode ?? 0 });
      });
      req.on('upgrade', (res, socket) => {
        socket.on('error', () => undefined); // the test destroys it; a reset is expected
        resolve({ status: res.statusCode ?? 0, socket });
      });
      req.on('error', (error) => resolve({ status: -1, error: (error as NodeJS.ErrnoException).code }));
      req.end();
    });
  }

  before(async () => {
    await prepareDatabase();
    app = await createTestApp({ REALTIME_ACTIVE_INTERVAL_MS: '250' });
    ({ token } = await bootstrapAdmin(app));
    httpBase = await app.listen({ port: 0, host: '127.0.0.1' });
    wsUrl = `${httpBase.replace('http', 'ws')}/realtime`;
    web = await makeProject('Live Site');
    web2 = await makeProject('Other Live Site');
  });
  // Every test starts with no connections left over from the previous one.
  afterEach(async () => {
    for (const c of open.splice(0)) c.close();
    for (let i = 0; i < 60 && app.realtime.connectionCount() > 0; i++) await sleep(25);
  });
  after(async () => {
    await app.close();
  });

  describe('authentication', () => {
    it('closes a connection that does not authenticate within 5 seconds', async () => {
      const client = await connect();
      const closed = await client.waitClose(7000);
      assert.equal(closed.code, 4401);
    });

    it('requires auth as the first message', async () => {
      const client = await connect();
      client.send({ type: 'subscribe', projectId: web.id });
      assert.equal((await client.waitClose()).code, 4401);
    });

    it('refuses bad tokens: garbage, wrong type, expired, wrong signature, wrong issuer', async () => {
      const tokens = [
        'garbage',
        forgeJwt(claims({ typ: 'refresh' })),
        forgeJwt(claims({ exp: Math.floor(Date.now() / 1000) - 10 })),
        forgeJwt(claims({ iss: 'someone-else' })),
        forgeJwt(claims(), 'a-completely-different-secret-of-32-chars!!'),
        forgeJwt({ sub: randomUUID(), typ: 'access', iss: JWT_ISSUER }), // no expiry
      ];
      for (const bad of tokens) {
        const client = await connect();
        client.send({ type: 'auth', token: bad });
        assert.equal((await client.waitClose()).code, 4401, bad.slice(0, 20));
        assert.equal(client.of('auth_ok').length, 0);
      }
    });

    it('accepts a valid access token and answers ping', async () => {
      const client = await connect();
      client.send({ type: 'auth', token });
      const ok = await client.waitFor((m) => m.type === 'auth_ok');
      assert.ok(Date.parse(ok.expiresAt) > Date.now());
      client.send({ type: 'ping' });
      await client.waitFor((m) => m.type === 'pong');
    });

    it('does not accept a tracking key as a credential', async () => {
      const client = await connect();
      client.send({ type: 'auth', token: web.key });
      assert.equal((await client.waitClose()).code, 4401);
    });

    it('ends the connection when the access token expires, but a refreshed token keeps it alive', async () => {
      const soon = () => forgeJwt(claims({ exp: Math.floor(Date.now() / 1000) + 2 }));
      const expiring = await authed(soon());
      const closed = await expiring.waitClose(5000);
      assert.equal(closed.code, 4408);
      assert.equal(expiring.of('error')[0]?.code, 'TOKEN_EXPIRED');

      const sub = randomUUID();
      const renewed = await authed(forgeJwt(claims({ sub, exp: Math.floor(Date.now() / 1000) + 2 })));
      renewed.send({ type: 'auth', token: forgeJwt(claims({ sub, exp: Math.floor(Date.now() / 1000) + 600 })) });
      await renewed.waitFor((m) => m.type === 'auth_ok' && m !== renewed.messages[0]);
      await sleep(2600);
      assert.equal(renewed.closed, null, 'still connected after the first token would have expired');
      renewed.send({ type: 'ping' });
      await renewed.waitFor((m) => m.type === 'pong');
    });

    it('refuses to switch to a different user mid-connection', async () => {
      const client = await authed(forgeJwt(claims()));
      client.send({ type: 'auth', token: forgeJwt(claims()) }); // different random sub
      assert.equal((await client.waitClose()).code, 4401);
    });

    it('only accepts browsers from the dashboard origin', async () => {
      assert.equal((await rawUpgrade('https://evil.example')).status, 403);
      const good = await rawUpgrade(TEST_ORIGIN);
      assert.equal(good.status, 101);
      good.socket?.destroy();
      const none = await rawUpgrade();
      assert.equal(none.status, 101, 'non-browser clients send no Origin');
      none.socket?.destroy();
    });
  });

  describe('subscriptions and live data', () => {
    it('subscribes and sends an immediate active snapshot', async () => {
      const client = await authed();
      client.send({ type: 'subscribe', projectId: web.id });
      await client.waitFor((m) => m.type === 'subscribed' && m.projectId === web.id);
      const snapshot = await client.waitFor((m) => m.type === 'active');
      assert.deepEqual(
        { projectId: snapshot.projectId, windowSeconds: snapshot.windowSeconds, activeVisitors: snapshot.activeVisitors, pages: snapshot.pages },
        { projectId: web.id, windowSeconds: 300, activeVisitors: 0, pages: [] },
      );
    });

    it('reports unknown projects and bad messages without dropping the connection', async () => {
      const client = await authed();
      client.send({ type: 'subscribe', projectId: randomUUID() });
      assert.equal((await client.waitFor((m) => m.type === 'error')).code, 'NOT_FOUND');
      client.send({ type: 'subscribe', projectId: 'not-a-uuid' });
      await client.waitFor((m) => m.type === 'error' && m.code === 'INVALID_MESSAGE');
      client.send('{not json');
      await client.waitFor((m) => m.type === 'error' && m.message === 'Messages must be JSON.');
      client.send({ type: 'subscribe', projectId: web.id, extra: 1 }); // extra fields are ignored
      await client.waitFor((m) => m.type === 'subscribed');
      assert.equal(client.closed, null);
    });

    it('pushes a stored event within moments, without properties or internal project ids inside it', async () => {
      const client = await authed();
      client.send({ type: 'subscribe', projectId: web.id });
      await client.waitFor((m) => m.type === 'subscribed');
      const marker = `live_${randomUUID().slice(0, 8)}`;
      await collect(web, [view('/live-page'), ev(marker, { properties: { plan: 'pro-secret-plan' } })]);

      const pageEvent = await client.waitFor((m) => m.type === 'event' && m.event.path === '/live-page');
      const custom = await client.waitFor((m) => m.type === 'event' && m.event.name === marker);
      assert.equal(pageEvent.projectId, web.id);
      assert.deepEqual(Object.keys(custom.event).sort(), ['name', 'occurredAt', 'path', 'sessionId', 'type', 'visitorId']);
      assert.ok(!JSON.stringify(client.messages).includes('pro-secret-plan'), 'properties are not broadcast');

      const active = await client.waitFor((m) => m.type === 'active' && m.activeVisitors >= 1);
      assert.ok(active.pages.some((p: { path: string }) => p.path === '/live-page'));
    });

    it('only sends events of subscribed projects', async () => {
      const client = await authed();
      client.send({ type: 'subscribe', projectId: web.id });
      await client.waitFor((m) => m.type === 'subscribed');
      const foreign = `foreign_${randomUUID().slice(0, 8)}`;
      const mine = `mine_${randomUUID().slice(0, 8)}`;
      await collect(web2, [ev(foreign)]);
      await collect(web, [ev(mine)]);
      await client.waitFor((m) => m.type === 'event' && m.event.name === mine);
      assert.ok(!client.messages.some((m) => m.event?.name === foreign), 'nothing from the other project');
      assert.ok(!client.messages.some((m) => m.projectId === web2.id));
    });

    it('does not announce late (offline-queued) events or repeated retries', async () => {
      const client = await authed();
      client.send({ type: 'subscribe', projectId: web.id });
      await client.waitFor((m) => m.type === 'subscribed');
      const late = `late_${randomUUID().slice(0, 8)}`;
      const once = `once_${randomUUID().slice(0, 8)}`;
      await collect(web, [ev(late, { timestamp: new Date(Date.now() - 30 * 60_000).toISOString() })]);
      const repeated = ev(once);
      const visitor = randomUUID();
      await collect(web, [repeated], visitor);
      await collect(web, [repeated], visitor); // retry of the same event
      await client.waitFor((m) => m.type === 'event' && m.event.name === once);
      await sleep(300);
      assert.ok(!client.messages.some((m) => m.event?.name === late), 'late events are stored but not "live"');
      assert.equal(client.messages.filter((m) => m.event?.name === once).length, 1, 'retries are announced once');
    });

    it('stops sending after unsubscribe, and on disconnect releases everything', async () => {
      const client = await authed();
      client.send({ type: 'subscribe', projectId: web.id });
      await client.waitFor((m) => m.type === 'subscribed');
      assert.ok(app.realtime.watchers(web.id) >= 1);
      client.send({ type: 'unsubscribe', projectId: web.id });
      await client.waitFor((m) => m.type === 'unsubscribed');
      const quiet = `quiet_${randomUUID().slice(0, 8)}`;
      await collect(web, [ev(quiet)]);
      await sleep(400);
      assert.ok(!client.messages.some((m) => m.event?.name === quiet));

      client.send({ type: 'subscribe', projectId: web.id });
      await client.waitFor((m) => m.type === 'subscribed' && m !== client.of('subscribed')[0]);
      const before = app.realtime.watchers(web.id);
      client.close();
      for (let i = 0; i < 20 && app.realtime.watchers(web.id) >= before; i++) await sleep(50);
      assert.equal(app.realtime.watchers(web.id), before - 1);
    });

    it('lowers the active count by itself when visitors go quiet', async () => {
      const project = await makeProject('Quiet Site');
      await collect(project, [view('/here')]);
      const client = await authed();
      client.send({ type: 'subscribe', projectId: project.id });
      await client.waitFor((m) => m.type === 'active' && m.activeVisitors === 1);
      await app.pgPool.query(`UPDATE visitors SET last_seen_at = now() - interval '1 hour', first_seen_at = now() - interval '1 hour' WHERE project_id = $1`, [project.id]);
      const down = await client.waitFor((m) => m.type === 'active' && m.activeVisitors === 0, 4000);
      assert.deepEqual(down.pages.length >= 0, true);
    });

    it('sends an active update only when something changed', async () => {
      const project = await makeProject('Steady Site');
      const client = await authed();
      client.send({ type: 'subscribe', projectId: project.id });
      await client.waitFor((m) => m.type === 'active');
      await sleep(1200); // several 250 ms ticks with no change
      assert.equal(client.of('active').length, 1, 'no repeated identical updates');
    });
  });

  describe('limits and abuse', () => {
    it('allows at most 20 subscriptions per connection', async () => {
      const client = await authed();
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) ids.push((await makeProject(`Bulk ${i}`)).id);
      for (const id of ids) client.send({ type: 'subscribe', projectId: id });
      await client.waitFor((m) => m.type === 'subscribed' && client.of('subscribed').length >= 20, 5000);
      client.send({ type: 'subscribe', projectId: web.id });
      assert.equal((await client.waitFor((m) => m.type === 'error')).code, 'TOO_MANY_SUBSCRIPTIONS');
    });

    it('disconnects clients that flood it with messages', async () => {
      const client = await authed();
      for (let i = 0; i < 40; i++) client.send({ type: 'ping' });
      assert.equal((await client.waitClose()).code, 1008);
    });

    it('rejects oversized and binary messages', async () => {
      const big = await authed();
      big.send(JSON.stringify({ type: 'auth', token: 'x'.repeat(6000) }));
      assert.equal((await big.waitClose()).code, 1009);
      const binary = await authed();
      binary.ws.send(new Uint8Array([1, 2, 3]));
      assert.equal((await binary.waitClose()).code, 1003);
    });

    it('refuses new connections beyond the configured maximum with 503, and recovers', async () => {
      const small = await createTestApp({ REALTIME_MAX_CONNECTIONS: '3' });
      try {
        const base = await small.listen({ port: 0, host: '127.0.0.1' });
        const url = `${base.replace('http', 'ws')}/realtime`;
        const held = [await connect(url), await connect(url), await connect(url)];
        assert.equal(small.realtime.connectionCount(), 3);
        assert.equal((await rawUpgrade(undefined, base)).status, 503);
        held[0]!.close();
        for (let i = 0; i < 60 && small.realtime.connectionCount() >= 3; i++) await sleep(25);
        const again = await rawUpgrade(undefined, base);
        assert.equal(again.status, 101);
        again.socket?.destroy();
      } finally {
        for (const c of open.splice(0)) c.close();
        await small.close();
      }
    });
  });
});
