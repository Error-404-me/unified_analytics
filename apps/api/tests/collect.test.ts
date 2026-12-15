import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, prepareDatabase } from './helpers/app.js';

const SITE = 'https://site.example';
const OTHER_SITE = 'https://other.example';
const MINUTE = 60_000;
const CHROME_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

describe('POST /v1/collect', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let token: string;
  let web: { id: string; key: string };
  let web2: { id: string; key: string };
  let mobile: { id: string; key: string };

  // --- helpers ---------------------------------------------------------------
  const admin = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: bearer(token), ...(payload && { payload }) });

  async function makeProject(name: string, platform: string, allowedOrigins: string[] = []) {
    const created = await admin('POST', '/projects', { name, platform, allowedOrigins });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().project.id as string;
    const key = await admin('POST', `/projects/${id}/api-keys`, { name: 'test' });
    return { id, key: key.json().secret as string };
  }

  const ev = (overrides: Record<string, unknown> = {}) => ({
    eventId: randomUUID(),
    type: 'page_view',
    name: 'page_view',
    path: '/',
    ...overrides,
  });
  const at = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
  const newVisitorId = () => randomUUID();

  const collect = (
    key: string | undefined,
    body: object,
    headers: Record<string, string> = {},
    server: FastifyInstance = app,
  ) =>
    server.inject({
      method: 'POST',
      url: '/v1/collect',
      headers: { ...(key !== undefined && { 'x-api-key': key }), ...headers },
      payload: body,
    });
  const send = (anonymousId: string, events: unknown[], extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    collect(web.key, { anonymousId, events, ...extra }, headers);

  const q = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
    (await app.pgPool.query(text, params)).rows as T[];
  const count = async (table: 'visitors' | 'sessions' | 'events', projectId: string) =>
    Number((await q<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE project_id = $1`, [projectId]))[0]!.n);
  const sessionsOf = (projectId: string, anonymousId: string) =>
    q<{
      id: string; started_at: Date; last_activity_at: Date; entry_path: string | null; exit_path: string | null;
      referrer: string | null; referrer_domain: string | null; utm_source: string | null;
      utm_medium: string | null; utm_campaign: string | null; page_view_count: number; event_count: number;
    }>(
      `SELECT s.* FROM sessions s JOIN visitors v ON v.id = s.visitor_id AND v.project_id = s.project_id
       WHERE s.project_id = $1 AND v.anonymous_id = $2 ORDER BY s.started_at`,
      [projectId, anonymousId],
    );
  const visitorOf = async (projectId: string, anonymousId: string) =>
    (await q<Record<string, unknown>>('SELECT * FROM visitors WHERE project_id = $1 AND anonymous_id = $2', [projectId, anonymousId]))[0];

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
    ({ token } = await bootstrapAdmin(app));
    web = await makeProject('Web Site', 'website', [SITE]);
    web2 = await makeProject('Other Site', 'website', [OTHER_SITE]);
    mobile = await makeProject('Mobile App', 'android');
  });
  after(async () => app.close());

  // --- authentication --------------------------------------------------------
  describe('authentication', () => {
    it('rejects a missing, malformed or unknown key with one identical 401', async () => {
      const bodies = new Set<string>();
      for (const key of [undefined, '', 'nonsense', `ua_abcdefgh_${'A'.repeat(43)}`]) {
        const res = await collect(key, { anonymousId: newVisitorId(), events: [ev()] });
        assert.equal(res.statusCode, 401, String(key));
        assert.equal(res.json().error.code, 'INVALID_API_KEY');
        bodies.add(res.body);
      }
      assert.equal(bodies.size, 1);
    });

    it('rejects dashboard access tokens (they are not tracking keys)', async () => {
      const res = await app.inject({
        method: 'POST', url: '/v1/collect', headers: bearer(token), payload: { anonymousId: newVisitorId(), events: [ev()] },
      });
      assert.equal(res.statusCode, 401);
    });

    it('rejects revoked keys and keys of paused or archived projects, storing nothing', async () => {
      const p = await makeProject('Lifecycle', 'ios');
      const visitor = newVisitorId();
      assert.equal((await collect(p.key, { anonymousId: visitor, events: [ev()] })).statusCode, 202);

      await admin('PATCH', `/projects/${p.id}`, { status: 'paused' });
      assert.equal((await collect(p.key, { anonymousId: visitor, events: [ev()] })).statusCode, 401);
      await admin('PATCH', `/projects/${p.id}`, { status: 'active' });
      assert.equal((await collect(p.key, { anonymousId: visitor, events: [ev()] })).statusCode, 202);

      await admin('DELETE', `/projects/${p.id}`); // archive
      assert.equal((await collect(p.key, { anonymousId: visitor, events: [ev()] })).statusCode, 401);
      assert.equal(await count('events', p.id), 2, 'only the two accepted requests stored data');

      const keys = (await admin('GET', `/projects/${web.id}/api-keys`)).json().keys as { id: string }[];
      const extra = (await admin('POST', `/projects/${web.id}/api-keys`, { name: 'temp' })).json();
      assert.equal((await collect(extra.secret, { anonymousId: newVisitorId(), events: [ev()] })).statusCode, 202);
      await admin('DELETE', `/projects/${web.id}/api-keys/${extra.key.id}`);
      assert.equal((await collect(extra.secret, { anonymousId: newVisitorId(), events: [ev()] })).statusCode, 401);
      assert.ok(keys.length >= 1);
    });

    it('writes only into the project that owns the key', async () => {
      const visitor = newVisitorId();
      await collect(mobile.key, { anonymousId: visitor, events: [ev({ type: 'screen_view', name: 'screen_view', path: 'Home' })] });
      assert.equal((await visitorOf(mobile.id, visitor))?.anonymous_id, visitor);
      assert.equal(await visitorOf(web.id, visitor), undefined);
      assert.equal(await visitorOf(web2.id, visitor), undefined);
    });
  });

  // --- origins and CORS ------------------------------------------------------
  describe('browser origins and CORS', () => {
    it('accepts an allowed origin and echoes it in the CORS header (no credentials)', async () => {
      const res = await send(newVisitorId(), [ev()], {}, { origin: SITE });
      assert.equal(res.statusCode, 202);
      assert.equal(res.headers['access-control-allow-origin'], SITE);
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
    });

    it('refuses other origins with 403 and stores nothing', async () => {
      const visitor = newVisitorId();
      for (const origin of [OTHER_SITE, 'https://site.example.evil.com', 'http://site.example', 'null', SITE + '/']) {
        const res = await send(visitor, [ev()], {}, { origin });
        assert.equal(res.statusCode, 403, origin);
        assert.equal(res.json().error.code, 'ORIGIN_NOT_ALLOWED');
      }
      assert.equal(await visitorOf(web.id, visitor), undefined);
    });

    it('does not let a key be used from another project’s origin', async () => {
      const res = await collect(web.key, { anonymousId: newVisitorId(), events: [ev()] }, { origin: OTHER_SITE });
      assert.equal(res.statusCode, 403);
    });

    it('allows requests with no Origin (servers, curl) because the key is the credential', async () => {
      assert.equal((await send(newVisitorId(), [ev()])).statusCode, 202);
    });

    it('refuses browser origins for mobile projects', async () => {
      const res = await collect(mobile.key, { anonymousId: newVisitorId(), events: [ev()] }, { origin: SITE });
      assert.equal(res.statusCode, 403);
    });

    it('answers a browser preflight for any origin, without credentials', async () => {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/v1/collect',
        headers: {
          origin: 'https://brand-new-site.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,x-api-key',
        },
      });
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], 'https://brand-new-site.example');
      assert.match(String(res.headers['access-control-allow-headers']).toLowerCase(), /x-api-key/);
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
      assert.equal(res.headers['access-control-max-age'], '86400');
    });

    it('keeps the dashboard API locked to the dashboard origin', async () => {
      const evil = await app.inject({
        method: 'OPTIONS',
        url: '/projects',
        headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
      });
      assert.equal(evil.headers['access-control-allow-origin'], undefined);
      const good = await app.inject({
        method: 'OPTIONS',
        url: '/projects',
        headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
      });
      assert.equal(good.headers['access-control-allow-origin'], 'http://localhost:5173');
      assert.equal(good.headers['access-control-allow-credentials'], 'true');
    });

    it('applies the same origin rule to GET /v1/verify', async () => {
      const bad = await app.inject({ method: 'GET', url: '/v1/verify', headers: { 'x-api-key': web.key, origin: OTHER_SITE } });
      assert.equal(bad.statusCode, 403);
      const good = await app.inject({ method: 'GET', url: '/v1/verify', headers: { 'x-api-key': web.key, origin: SITE } });
      assert.equal(good.statusCode, 200);
    });
  });

  // --- storing events --------------------------------------------------------
  describe('storing events', () => {
    it('creates one visitor, one session and the events, with correct counters', async () => {
      const visitor = newVisitorId();
      const base = Date.now() - 10 * MINUTE;
      const res = await send(visitor, [
        ev({ path: '/home', timestamp: new Date(base).toISOString() }),
        ev({ type: 'click', name: 'signup_clicked', path: '/home', timestamp: new Date(base + 5_000).toISOString(), properties: { plan: 'pro', nested: { a: [1, 2] } } }),
        ev({ path: '/pricing', timestamp: new Date(base + 60_000).toISOString() }),
      ]);
      assert.equal(res.statusCode, 202, res.body);
      assert.deepEqual(res.json(), { accepted: 3, duplicates: 0, rejected: [] });
      assert.equal(res.headers['cache-control'], 'no-store');

      const sessions = await sessionsOf(web.id, visitor);
      assert.equal(sessions.length, 1);
      const s = sessions[0]!;
      assert.equal(s.event_count, 3);
      assert.equal(s.page_view_count, 2, 'only page/screen views count as views');
      assert.equal(s.entry_path, '/home');
      assert.equal(s.exit_path, '/pricing');
      assert.equal(s.started_at.getTime(), base);
      assert.equal(s.last_activity_at.getTime(), base + 60_000, 'duration = last activity - start');

      const stored = await q<{ name: string; properties: unknown; occurred_at: Date; received_at: Date }>(
        `SELECT name, properties, occurred_at, received_at FROM events WHERE session_id = $1 ORDER BY occurred_at`, [s.id]);
      assert.deepEqual(stored.map((e) => e.name), ['page_view', 'signup_clicked', 'page_view']);
      assert.deepEqual(stored[1]!.properties, { plan: 'pro', nested: { a: [1, 2] } });
      assert.ok(stored[0]!.received_at.getTime() >= Date.now() - 60_000, 'receivedAt is server time');
    });

    it('treats the same anonymousId as one visitor across requests, and per project', async () => {
      const visitor = newVisitorId();
      await send(visitor, [ev()]);
      await send(visitor, [ev()]);
      const rows = await q('SELECT 1 FROM visitors WHERE project_id = $1 AND anonymous_id = $2', [web.id, visitor]);
      assert.equal(rows.length, 1);

      // Same id used with another project's key: a different visitor, no data linking.
      await collect(web2.key, { anonymousId: visitor, events: [ev()] });
      const v1 = await visitorOf(web.id, visitor);
      const v2 = await visitorOf(web2.id, visitor);
      assert.ok(v1 && v2);
      assert.notEqual(v1.id, v2.id);
    });

    it('tracks first and last seen', async () => {
      const visitor = newVisitorId();
      const t1 = Date.now() - 3 * 60 * MINUTE;
      const t2 = Date.now() - 1 * 60 * MINUTE;
      await send(visitor, [ev({ timestamp: new Date(t1).toISOString() })]);
      await send(visitor, [ev({ timestamp: new Date(t2).toISOString() })]);
      const v = (await visitorOf(web.id, visitor))!;
      assert.equal((v.first_seen_at as Date).getTime(), t1);
      assert.equal((v.last_seen_at as Date).getTime(), t2);
    });

    it('stores mobile screen views with their names', async () => {
      const visitor = newVisitorId();
      await collect(mobile.key, {
        anonymousId: visitor,
        context: { os: 'Android', osVersion: '14', deviceType: 'mobile', appVersion: '2.3.1', language: 'en-US' },
        events: [
          ev({ type: 'app_lifecycle', name: 'app_launch', path: undefined }),
          ev({ type: 'screen_view', name: 'screen_view', path: 'Settings > Profile?tab=1' }),
        ],
      });
      const s = (await sessionsOf(mobile.id, visitor))[0]!;
      assert.equal(s.entry_path, 'Settings > Profile?tab=1', 'screen names are kept verbatim');
      assert.equal(s.event_count, 2);
      assert.equal(s.page_view_count, 1);
      const v = (await visitorOf(mobile.id, visitor))!;
      assert.equal(v.app_version, '2.3.1');
      assert.equal(v.language, 'en-US');
      assert.equal(v.device_type, 'mobile');
    });
  });

  // --- sessions --------------------------------------------------------------
  describe('sessions', () => {
    it('keeps events within the timeout in one session and splits after it (30 min default)', async () => {
      const visitor = newVisitorId();
      const t0 = Date.now() - 4 * 60 * MINUTE;
      const stamp = (min: number) => new Date(t0 + min * MINUTE).toISOString();
      await send(visitor, [ev({ path: '/a', timestamp: stamp(0) })]);
      await send(visitor, [ev({ path: '/b', timestamp: stamp(25) })]); // 25 min later: same session
      await send(visitor, [ev({ path: '/c', timestamp: stamp(50) })]); // 25 min after last activity: same session
      await send(visitor, [ev({ path: '/d', timestamp: stamp(81) })]); // 31 min after last: NEW session
      const s = await sessionsOf(web.id, visitor);
      assert.equal(s.length, 2);
      assert.equal(s[0]!.event_count, 3);
      assert.equal(s[0]!.entry_path, '/a');
      assert.equal(s[0]!.exit_path, '/c');
      assert.equal(s[1]!.event_count, 1);
      assert.equal(s[1]!.entry_path, '/d');
    });

    it('splits sessions inside a single batch too', async () => {
      const visitor = newVisitorId();
      const t0 = Date.now() - 5 * 60 * MINUTE;
      const stamp = (min: number) => new Date(t0 + min * MINUTE).toISOString();
      const res = await send(visitor, [
        ev({ path: '/x', timestamp: stamp(0) }),
        ev({ path: '/y', timestamp: stamp(10) }),
        ev({ path: '/z', timestamp: stamp(120) }),
      ]);
      assert.equal(res.json().accepted, 3);
      assert.equal((await sessionsOf(web.id, visitor)).length, 2);
    });

    it('honours a project-specific timeout', async () => {
      const p = await makeProject('Short Timeout', 'ios');
      await admin('PATCH', `/projects/${p.id}`, { sessionTimeoutMinutes: 5 });
      const visitor = newVisitorId();
      const t0 = Date.now() - 60 * MINUTE;
      await collect(p.key, { anonymousId: visitor, events: [ev({ type: 'screen_view', path: 'A', timestamp: new Date(t0).toISOString() })] });
      await collect(p.key, { anonymousId: visitor, events: [ev({ type: 'screen_view', path: 'B', timestamp: new Date(t0 + 4 * MINUTE).toISOString() })] });
      await collect(p.key, { anonymousId: visitor, events: [ev({ type: 'screen_view', path: 'C', timestamp: new Date(t0 + 10 * MINUTE).toISOString() })] });
      assert.equal((await sessionsOf(p.id, visitor)).length, 2);
    });

    it('places late, out-of-order events into the right session (offline queues)', async () => {
      const visitor = newVisitorId();
      const t0 = Date.now() - 3 * 60 * MINUTE;
      const stamp = (min: number) => new Date(t0 + min * MINUTE).toISOString();
      await send(visitor, [ev({ path: '/late-arrival-later', timestamp: stamp(20) })]);
      // An older event shows up afterwards, 20 minutes earlier than the first one.
      await send(visitor, [ev({ path: '/really-first', timestamp: stamp(0) })]);
      let s = await sessionsOf(web.id, visitor);
      assert.equal(s.length, 1, 'joins the existing session');
      assert.equal(s[0]!.started_at.getTime(), t0, 'the session now starts at the earlier event');
      assert.equal(s[0]!.entry_path, '/really-first');
      assert.equal(s[0]!.exit_path, '/late-arrival-later');
      assert.equal(s[0]!.event_count, 2);

      // An event hours earlier is a different session and must not disturb the first.
      await send(visitor, [ev({ path: '/ancient', timestamp: new Date(t0 - 90 * MINUTE).toISOString() })]);
      s = await sessionsOf(web.id, visitor);
      assert.equal(s.length, 2);
      assert.equal(s[0]!.entry_path, '/ancient');
      assert.equal(s[1]!.entry_path, '/really-first');
    });

    it('records referrer and UTM from the first event of a session; own-site referrers are ignored', async () => {
      const visitor = newVisitorId();
      await send(visitor, [
        ev({
          path: '/landing?utm_source=x&secret=1#frag',
          referrer: 'https://news.example/post/1?ref=abc#c',
          utm: { source: 'newsletter', medium: 'email', campaign: 'launch' },
        }),
        ev({ path: '/next', referrer: 'https://other-news.example/ignored-because-session-started' }),
      ], {}, { origin: SITE });
      const s = (await sessionsOf(web.id, visitor))[0]!;
      assert.equal(s.entry_path, '/landing', 'query string and fragment are not stored');
      assert.equal(s.referrer, 'https://news.example/post/1');
      assert.equal(s.referrer_domain, 'news.example');
      assert.deepEqual([s.utm_source, s.utm_medium, s.utm_campaign], ['newsletter', 'email', 'launch']);

      const internal = newVisitorId();
      await send(internal, [ev({ referrer: `${SITE}/previous` })], {}, { origin: SITE });
      const si = (await sessionsOf(web.id, internal))[0]!;
      assert.equal(si.referrer, null);
      assert.equal(si.referrer_domain, null);
    });
  });

  // --- deduplication ---------------------------------------------------------
  describe('deduplication', () => {
    it('ignores a retried batch completely', async () => {
      const visitor = newVisitorId();
      const batch = [ev({ path: '/one' }), ev({ path: '/two' })];
      assert.deepEqual((await send(visitor, batch)).json(), { accepted: 2, duplicates: 0, rejected: [] });
      const again = await send(visitor, batch);
      assert.equal(again.statusCode, 202);
      assert.deepEqual(again.json(), { accepted: 0, duplicates: 2, rejected: [] });
      const s = await sessionsOf(web.id, visitor);
      assert.equal(s.length, 1);
      assert.equal(s[0]!.event_count, 2, 'counters are not inflated by retries');
      assert.equal(s[0]!.page_view_count, 2);
    });

    it('stores only the new events of a partly repeated batch', async () => {
      const visitor = newVisitorId();
      const old = ev({ path: '/old' });
      await send(visitor, [old]);
      const res = await send(visitor, [old, ev({ path: '/new' })]);
      assert.deepEqual(res.json(), { accepted: 1, duplicates: 1, rejected: [] });
      assert.equal((await sessionsOf(web.id, visitor))[0]!.event_count, 2);
    });

    it('drops an eventId repeated inside one batch', async () => {
      const visitor = newVisitorId();
      const e = ev();
      const res = await send(visitor, [e, { ...e }, ev({ path: '/other' })]);
      assert.deepEqual(res.json(), { accepted: 2, duplicates: 1, rejected: [] });
    });

    it('treats an eventId already used by another visitor as a duplicate, without creating a phantom visitor', async () => {
      const first = newVisitorId();
      const second = newVisitorId();
      const shared = ev();
      await send(first, [shared]);
      const res = await send(second, [shared]);
      assert.deepEqual(res.json(), { accepted: 0, duplicates: 1, rejected: [] });
      assert.equal(await visitorOf(web.id, second), undefined, 'no phantom visitor');
    });

    it('does not leave empty sessions when some events collide with another visitor’s ids', async () => {
      const first = newVisitorId();
      const second = newVisitorId();
      const shared = ev();
      await send(first, [shared]);
      const res = await send(second, [shared, ev({ path: '/fresh' })]);
      assert.deepEqual(res.json(), { accepted: 1, duplicates: 1, rejected: [] });
      const s = await sessionsOf(web.id, second);
      assert.equal(s.length, 1);
      assert.equal(s[0]!.event_count, 1);
    });

    it('is safe under concurrent identical retries', async () => {
      const visitor = newVisitorId();
      const batch = [ev({ path: '/p' }), ev({ path: '/q' }), ev({ path: '/r' })];
      const results = await Promise.all(Array.from({ length: 6 }, () => send(visitor, batch)));
      for (const r of results) assert.equal(r.statusCode, 202, r.body);
      assert.equal(results.reduce((n, r) => n + r.json().accepted, 0), 3, 'stored exactly once overall');
      const s = await sessionsOf(web.id, visitor);
      assert.equal(s.length, 1);
      assert.equal(s[0]!.event_count, 3);
      assert.equal(s[0]!.page_view_count, 3);
      assert.equal((await q('SELECT 1 FROM events WHERE session_id = $1', [s[0]!.id])).length, 3);
    });
  });

  // --- concurrency -----------------------------------------------------------
  describe('concurrency', () => {
    it('creates exactly one visitor and one session for simultaneous requests from a new visitor', async () => {
      const visitor = newVisitorId();
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) => send(visitor, [ev({ path: `/p${i}`, timestamp: at(-5 * MINUTE + i * 1000) })])),
      );
      for (const r of results) assert.equal(r.statusCode, 202, r.body);
      const visitors = await q('SELECT 1 FROM visitors WHERE project_id = $1 AND anonymous_id = $2', [web.id, visitor]);
      assert.equal(visitors.length, 1);
      const s = await sessionsOf(web.id, visitor);
      assert.equal(s.length, 1, 'no duplicate sessions from the race');
      assert.equal(s[0]!.event_count, 12);
      assert.equal(s[0]!.page_view_count, 12);
    });
  });

  // --- time handling ---------------------------------------------------------
  describe('timestamps', () => {
    it('uses server time when no timestamp is sent', async () => {
      const visitor = newVisitorId();
      await send(visitor, [ev()]);
      const [row] = await q<{ occurred_at: Date }>(
        `SELECT e.occurred_at FROM events e JOIN visitors v ON v.id = e.visitor_id WHERE v.anonymous_id = $1`, [visitor]);
      assert.ok(Math.abs(row!.occurred_at.getTime() - Date.now()) < 60_000);
    });

    it('keeps small clock drift but clamps far-future timestamps to now', async () => {
      const drift = newVisitorId();
      const future = newVisitorId();
      const driftTs = Date.now() + 2 * MINUTE;
      await send(drift, [ev({ timestamp: new Date(driftTs).toISOString() })]);
      await send(future, [ev({ timestamp: at(3 * 60 * MINUTE) })]);
      const get = async (id: string) =>
        (await q<{ occurred_at: Date }>(`SELECT e.occurred_at FROM events e JOIN visitors v ON v.id = e.visitor_id WHERE v.anonymous_id = $1`, [id]))[0]!.occurred_at.getTime();
      assert.equal(await get(drift), driftTs);
      assert.ok(Math.abs((await get(future)) - Date.now()) < 60_000, 'clamped to now, not 3 hours ahead');
    });

    it('rejects events older than 7 days', async () => {
      const res = await send(newVisitorId(), [ev({ timestamp: at(-8 * 86_400_000) }), ev({ timestamp: at(-6 * 86_400_000) })]);
      const body = res.json();
      assert.equal(body.accepted, 1);
      assert.equal(body.rejected.length, 1);
      assert.equal(body.rejected[0].index, 0);
      assert.equal(body.rejected[0].code, 'TIMESTAMP_TOO_OLD');
    });
  });

  // --- device info -----------------------------------------------------------
  describe('device information and privacy', () => {
    it('derives browser, OS and device from the User-Agent for websites', async () => {
      const visitor = newVisitorId();
      await send(visitor, [ev()], {}, { 'user-agent': CHROME_WINDOWS });
      const v = (await visitorOf(web.id, visitor))!;
      assert.deepEqual(
        [v.browser, v.browser_version, v.os, v.os_version, v.device_type],
        ['Chrome', '126', 'Windows', '10', 'desktop'],
      );
      assert.ok(!JSON.stringify(v).includes('Mozilla'), 'the raw User-Agent is never stored');
    });

    it('lets SDK-supplied context override the User-Agent', async () => {
      const visitor = newVisitorId();
      await send(visitor, [ev()], { context: { browser: 'Custom WebView', deviceType: 'tv' } }, { 'user-agent': CHROME_WINDOWS });
      const v = (await visitorOf(web.id, visitor))!;
      assert.equal(v.browser, 'Custom WebView');
      assert.equal(v.device_type, 'tv');
      assert.equal(v.os, 'Windows');
    });

    it('ignores the User-Agent for mobile projects (SDK context only)', async () => {
      const visitor = newVisitorId();
      await collect(mobile.key, { anonymousId: visitor, events: [ev({ type: 'screen_view', path: 'Home' })] }, { 'user-agent': CHROME_WINDOWS });
      const v = (await visitorOf(mobile.id, visitor))!;
      assert.equal(v.browser, null);
      assert.equal(v.os, null);
    });

    it('stores no IP address anywhere', async () => {
      const visitor = newVisitorId();
      await send(visitor, [ev()], {}, { 'x-forwarded-for': '203.0.113.77' });
      const dump = JSON.stringify([
        await visitorOf(web.id, visitor),
        ...(await sessionsOf(web.id, visitor)),
      ]);
      assert.ok(!dump.includes('203.0.113.77') && !dump.includes('127.0.0.1'));
    });

    it('records a country only when a trusted proxy header is allowed', async () => {
      const untrusted = newVisitorId();
      await send(untrusted, [ev()], {}, { 'cf-ipcountry': 'PH' });
      assert.equal((await visitorOf(web.id, untrusted))!.country, null);

      const proxied = await createTestApp({ TRUST_PROXY: 'true' });
      try {
        const visitor = newVisitorId();
        const res = await collect(web.key, { anonymousId: visitor, events: [ev()] }, { 'cf-ipcountry': 'ph' }, proxied);
        assert.equal(res.statusCode, 202);
        assert.equal((await visitorOf(web.id, visitor))!.country, 'PH');
      } finally {
        await proxied.close();
      }
    });
  });

  // --- validation and hostile input -----------------------------------------
  describe('validation', () => {
    it('rejects a bad envelope with 400 and field details', async () => {
      const cases: [string, object][] = [
        ['missing anonymousId', { events: [ev()] }],
        ['short anonymousId', { anonymousId: 'abc', events: [ev()] }],
        ['anonymousId with bad characters', { anonymousId: 'has spaces and !!', events: [ev()] }],
        ['events missing', { anonymousId: newVisitorId() }],
        ['events empty', { anonymousId: newVisitorId(), events: [] }],
        ['events not an array', { anonymousId: newVisitorId(), events: 'nope' }],
        ['too many events', { anonymousId: newVisitorId(), events: Array.from({ length: 51 }, () => ev()) }],
        ['bad context', { anonymousId: newVisitorId(), events: [ev()], context: { language: 'not a language!' } }],
      ];
      for (const [label, body] of cases) {
        const res = await collect(web.key, body);
        assert.equal(res.statusCode, 400, label);
        assert.equal(res.json().error.code, 'VALIDATION_ERROR', label);
      }
    });

    it('accepts exactly 50 events', async () => {
      const res = await send(newVisitorId(), Array.from({ length: 50 }, (_, i) => ev({ path: `/p${i}` })));
      assert.equal(res.statusCode, 202);
      assert.equal(res.json().accepted, 50);
    });

    it('rejects malformed JSON, wrong content types and oversized bodies', async () => {
      const bad = await app.inject({ method: 'POST', url: '/v1/collect', headers: { 'x-api-key': web.key, 'content-type': 'application/json' }, payload: '{not json' });
      assert.equal(bad.statusCode, 400);
      const wrongType = await app.inject({ method: 'POST', url: '/v1/collect', headers: { 'x-api-key': web.key, 'content-type': 'text/xml' }, payload: '<a/>' });
      assert.equal(wrongType.statusCode, 415);
      const huge = await send(newVisitorId(), [ev({ properties: { blob: 'x'.repeat(200_000) } })]);
      assert.equal(huge.statusCode, 413);
    });

    it('does not even parse the body of unauthenticated requests', async () => {
      const res = await app.inject({ method: 'POST', url: '/v1/collect', headers: { 'content-type': 'application/json' }, payload: '{not json' });
      assert.equal(res.statusCode, 401, 'auth runs before body parsing');
    });

    it('rejects bad events individually and still stores the good ones', async () => {
      const visitor = newVisitorId();
      const good = ev({ path: '/good' });
      const res = await send(visitor, [
        good, // 0 ok
        ev({ type: 'explode' }), // 1 unknown type
        ev({ path: undefined }), // 2 page_view without a path
        ev({ eventId: 'short' }), // 3 bad id
        ev({ properties: { password: 'hunter2' } }), // 4 sensitive key
        ev({ properties: { note: 'card 4111 1111 1111 1111' } }), // 5 card number
        ev({ name: 'bad\u0000name' }), // 6 NUL character
        ev({ properties: { s: '\ud800' } }), // 7 lone surrogate
        ev({ properties: { blob: 'x'.repeat(9_000) } }), // 8 too big
        42, // 9 not an object
        null, // 10 null
        ev({ timestamp: 'yesterday' }), // 11 bad timestamp
        ev({ timestamp: '2026-02-31T10:00:00Z' }), // 12 impossible date
        ev({ name: '   ' }), // 13 blank name
        ev({ properties: [1, 2, 3] }), // 14 properties must be an object
      ]);
      assert.equal(res.statusCode, 202, res.body);
      const body = res.json();
      assert.equal(body.accepted, 1);
      assert.equal(body.duplicates, 0);
      const codes = Object.fromEntries(body.rejected.map((r: { index: number; code: string }) => [r.index, r.code]));
      assert.deepEqual(codes, {
        1: 'INVALID_EVENT', 2: 'INVALID_EVENT', 3: 'INVALID_EVENT', 4: 'SENSITIVE_PROPERTY', 5: 'SENSITIVE_PROPERTY',
        6: 'INVALID_EVENT', 7: 'INVALID_PROPERTIES', 8: 'INVALID_PROPERTIES', 9: 'INVALID_EVENT', 10: 'INVALID_EVENT',
        11: 'INVALID_EVENT', 12: 'INVALID_EVENT', 13: 'INVALID_EVENT', 14: 'INVALID_EVENT',
      });
      assert.ok(!res.body.includes('hunter2') && !res.body.includes('4111'), 'rejected values are never echoed back');
      assert.equal(body.rejected.find((r: { index: number }) => r.index === 3).eventId, 'short');
      assert.equal((await sessionsOf(web.id, visitor))[0]!.event_count, 1);
    });

    it('stores nothing and creates no visitor when every event is rejected', async () => {
      const visitor = newVisitorId();
      const res = await send(visitor, [ev({ type: 'nope' }), ev({ properties: { token: 'x' } })]);
      assert.equal(res.statusCode, 202);
      assert.equal(res.json().accepted, 0);
      assert.equal(res.json().rejected.length, 2);
      assert.equal(await visitorOf(web.id, visitor), undefined);
    });

    it('ignores unknown fields so newer SDKs keep working', async () => {
      const res = await collect(web.key, { anonymousId: newVisitorId(), futureField: true, events: [{ ...ev(), somethingNew: 1 }] });
      assert.equal(res.statusCode, 202);
      assert.equal(res.json().accepted, 1);
    });

    it('is safe against injection-style strings (stored as plain data)', async () => {
      const visitor = newVisitorId();
      const evil = `'); DROP TABLE events; --`;
      const res = await send(visitor, [ev({ name: evil, properties: { note: evil, '$ne': 1 } })]);
      assert.equal(res.statusCode, 202);
      const [row] = await q<{ name: string; properties: Record<string, unknown> }>(
        `SELECT e.name, e.properties FROM events e JOIN visitors v ON v.id = e.visitor_id WHERE v.anonymous_id = $1`, [visitor]);
      assert.equal(row!.name, evil);
      assert.equal(row!.properties.note, evil);
      assert.ok((await count('events', web.id)) > 0, 'the table still exists');
    });
  });

  // --- rate limiting ---------------------------------------------------------
  describe('rate limiting', () => {
    it('limits collection per client and answers 429', async () => {
      const limited = await createTestApp({ COLLECT_RATE_LIMIT_MAX: '3' });
      try {
        const statuses: number[] = [];
        for (let i = 0; i < 5; i++) {
          statuses.push((await collect(web.key, { anonymousId: newVisitorId(), events: [ev()] }, {}, limited)).statusCode);
        }
        assert.deepEqual(statuses, [202, 202, 202, 429, 429]);
      } finally {
        await limited.close();
      }
    });
  });

  // --- invariants over everything the tests above wrote ----------------------
  describe('data consistency after all of the above', () => {
    it('has no empty sessions and session counters equal the real event counts', async () => {
      const empty = await q('SELECT s.id FROM sessions s WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id)');
      assert.equal(empty.length, 0, 'no session without events');

      const wrongCounters = await q(
        `SELECT s.id FROM sessions s WHERE s.event_count <> (SELECT count(*) FROM events e WHERE e.session_id = s.id)
            OR s.page_view_count <> (SELECT count(*) FROM events e WHERE e.session_id = s.id AND e.type IN ('page_view','screen_view'))`);
      assert.equal(wrongCounters.length, 0, 'counters match reality');

      const badTimes = await q(
        `SELECT s.id FROM sessions s WHERE s.started_at <> (SELECT min(occurred_at) FROM events e WHERE e.session_id = s.id)
            OR s.last_activity_at <> (SELECT max(occurred_at) FROM events e WHERE e.session_id = s.id)`);
      assert.equal(badTimes.length, 0, 'session start/end equal the first/last event');

      const visitorsWithoutEvents = await q('SELECT v.id FROM visitors v WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.visitor_id = v.id)');
      assert.equal(visitorsWithoutEvents.length, 0, 'no phantom visitors');
    });
  });
});
