import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, prepareDatabase } from './helpers/app.js';

const SITE = 'https://site.example';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const UA = {
  chromeWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
};

/** Midnight UTC two days ago: all seeded events are 2-3 days old, well inside the 7-day ingestion limit. */
const now = new Date();
const day0 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 2 * DAY;
const at = (ms: number) => new Date(ms).toISOString();
const range = (from: number, to: number, extra = '') => `from=${encodeURIComponent(at(from))}&to=${encodeURIComponent(at(to))}${extra}`;
const WINDOW = range(day0, day0 + 2 * DAY);

describe('analytics', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let token: string;
  let web: { id: string; key: string };
  let other: { id: string; key: string };
  let sessionA1: string;

  const get = (url: string, auth: Record<string, string> | null = bearer(token)) =>
    app.inject({ method: 'GET', url, headers: auth ?? {} });
  const json = async (url: string) => {
    const res = await get(url);
    assert.equal(res.statusCode, 200, `${url} -> ${res.body}`);
    return res.json();
  };
  const base = () => `/projects/${web.id}/analytics`;

  async function makeProject(name: string) {
    const created = await app.inject({
      method: 'POST', url: '/projects', headers: bearer(token),
      payload: { name, platform: 'website', allowedOrigins: [SITE] },
    });
    const id = created.json().project.id as string;
    const key = await app.inject({ method: 'POST', url: `/projects/${id}/api-keys`, headers: bearer(token), payload: { name: 'k' } });
    return { id, key: key.json().secret as string };
  }

  async function track(
    project: { key: string }, visitor: string, ua: string, events: object[],
  ) {
    const res = await app.inject({
      method: 'POST', url: '/v1/collect',
      headers: { 'x-api-key': project.key, origin: SITE, 'user-agent': ua },
      payload: { anonymousId: visitor, events },
    });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().rejected.length, 0, JSON.stringify(res.json().rejected));
  }
  const ev = (type: string, name: string, ms: number, extra: Record<string, unknown> = {}) => ({
    eventId: randomUUID(), type, name, timestamp: at(ms), ...extra,
  });
  const view = (path: string, ms: number, extra: Record<string, unknown> = {}) => ev('page_view', 'page_view', ms, { path, ...extra });

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
    ({ token } = await bootstrapAdmin(app));
    web = await makeProject('Analytics Site');
    other = await makeProject('Other Site');

    const A = randomUUID(), B = randomUUID(), C = randomUUID();
    // A: two sessions on day 0 (4h37m gap > 30 min timeout)
    await track(web, A, UA.chromeWindows, [
      view('/home', day0 + 10 * HOUR, { referrer: 'https://google.example/search?q=x', utm: { source: 'newsletter' } }),
      view('/pricing', day0 + 10 * HOUR + MIN),
      ev('click', 'signup_clicked', day0 + 10 * HOUR + 2 * MIN, { properties: { plan: 'pro' } }),
    ]);
    await track(web, A, UA.chromeWindows, [view('/home', day0 + 15 * HOUR)]);
    // B: mobile, day 1, converts
    await track(web, B, UA.safariIphone, [
      view('/home', day0 + DAY + 9 * HOUR),
      ev('custom', 'purchase', day0 + DAY + 9 * HOUR + 30_000, { properties: { amount: 20 } }),
    ]);
    // C: bounces late on day 1 (UTC) = early day 2 in Manila
    await track(web, C, UA.firefoxLinux, [view('/pricing', day0 + DAY + 22 * HOUR)]);
    // Another project with its own data that must never leak into the first one.
    await track(other, randomUUID(), UA.chromeWindows, [view('/secret', day0 + 11 * HOUR), view('/secret2', day0 + 11 * HOUR + MIN)]);

    const sessions = await json(`${base()}/sessions?${WINDOW}&limit=100`);
    sessionA1 = sessions.sessions.find((s: { entryPath: string; eventCount: number }) => s.entryPath === '/home' && s.eventCount === 3).id;
  });
  after(async () => app.close());

  describe('summary', () => {
    it('counts visitors, sessions, views, events, bounce and duration', async () => {
      const body = await json(`${base()}/summary?${WINDOW}`);
      assert.deepEqual(body.current, {
        visitors: 3, newVisitors: 3, sessions: 4, pageViews: 5, events: 7, avgSessionSeconds: 37.5, bounceRate: 0.5,
      });
    });

    it('compares with the equally long period before it', async () => {
      const body = await json(`${base()}/summary?${WINDOW}`);
      assert.equal(body.previousRange.to, at(day0));
      assert.equal(body.previousRange.from, at(day0 - 2 * DAY));
      assert.deepEqual(body.previous, {
        visitors: 0, newVisitors: 0, sessions: 0, pageViews: 0, events: 0, avgSessionSeconds: 0, bounceRate: null,
      });
    });

    it('uses half-open ranges: an event exactly at "to" belongs to the next range', async () => {
      const exactlyAtEnd = await json(`${base()}/summary?${range(day0, day0 + 10 * HOUR)}`);
      assert.equal(exactlyAtEnd.current.events, 0);
      const includes = await json(`${base()}/summary?${range(day0, day0 + 10 * HOUR + 1)}`);
      assert.equal(includes.current.events, 1);
    });

    it('supports presets and defaults to the last 7 days', async () => {
      const body = await json(`${base()}/summary`);
      assert.equal(body.current.sessions, 4);
      const span = Date.parse(body.range.to) - Date.parse(body.range.from);
      assert.equal(span, 7 * DAY);
      const day = await json(`${base()}/summary?range=24h`);
      assert.equal(Date.parse(day.range.to) - Date.parse(day.range.from), DAY);
    });

    it('keeps projects isolated', async () => {
      const mine = await json(`${base()}/pages?${WINDOW}`);
      assert.ok(!JSON.stringify(mine).includes('secret'));
      const theirs = await json(`/projects/${other.id}/analytics/summary?${WINDOW}`);
      assert.equal(theirs.current.sessions, 1);
      assert.equal(theirs.current.events, 2);
    });
  });

  describe('timeseries', () => {
    it('buckets by UTC day and fills nothing in wrongly', async () => {
      const body = await json(`${base()}/timeseries?${WINDOW}&interval=day`);
      assert.equal(body.points.length, 2);
      assert.deepEqual(
        body.points.map((p: Record<string, unknown>) => [p.visitors, p.sessions, p.pageViews, p.events]),
        [[1, 2, 3, 4], [2, 2, 2, 3]],
      );
      assert.equal(body.points[0].start, at(day0).replace('.000Z', 'Z'));
    });

    it('cuts days in the requested time zone (Asia/Manila is UTC+8)', async () => {
      const body = await json(`${base()}/timeseries?${WINDOW}&interval=day&tz=Asia/Manila`);
      assert.deepEqual(
        body.points.map((p: Record<string, unknown>) => [p.sessions, p.events]),
        [[2, 4], [1, 2], [1, 1]],
        'C (22:00 UTC) lands on the third local day',
      );
      assert.equal(body.points[0].start, at(day0 - 8 * HOUR).replace('.000Z', 'Z'), 'first local midnight in UTC');
      assert.match(body.points[0].local, /T00:00:00$/);
    });

    it('returns zero-filled hourly buckets', async () => {
      const body = await json(`${base()}/timeseries?${range(day0 + 9 * HOUR, day0 + 12 * HOUR)}&interval=hour`);
      assert.deepEqual(
        body.points.map((p: Record<string, unknown>) => [p.sessions, p.events]),
        [[0, 0], [1, 3], [0, 0]],
      );
    });

    it('picks hours for short ranges and days for long ones by default', async () => {
      assert.equal((await json(`${base()}/timeseries?range=24h`)).interval, 'hour');
      assert.equal((await json(`${base()}/timeseries?range=30d`)).interval, 'day');
    });

    it('refuses ranges that would need more than 1000 buckets', async () => {
      const res = await get(`${base()}/timeseries?range=90d&interval=hour`);
      assert.equal(res.statusCode, 400);
    });
  });

  describe('breakdowns', () => {
    it('ranks pages with views, visitors, entries and exits', async () => {
      const { pages } = await json(`${base()}/pages?${WINDOW}`);
      assert.deepEqual(pages, [
        { path: '/home', views: 3, visitors: 2, entries: 3, exits: 2 },
        { path: '/pricing', views: 2, visitors: 2, entries: 1, exits: 2 },
      ]);
      const limited = await json(`${base()}/pages?${WINDOW}&limit=1`);
      assert.equal(limited.pages.length, 1);
    });

    it('groups sessions by referrer and UTM, with null meaning direct', async () => {
      const refs = await json(`${base()}/acquisition?${WINDOW}`);
      assert.deepEqual(refs.items, [
        { value: 'google.example', sessions: 1, visitors: 1 },
        { value: null, sessions: 3, visitors: 3 },
      ].sort((a, b) => b.sessions - a.sessions));
      const utm = await json(`${base()}/acquisition?${WINDOW}&by=utm_source`);
      assert.deepEqual(utm.items, [
        { value: null, sessions: 3, visitors: 3 },
        { value: 'newsletter', sessions: 1, visitors: 1 },
      ]);
    });

    it('groups active visitors by device attributes', async () => {
      assert.deepEqual((await json(`${base()}/audience?${WINDOW}`)).items, [
        { value: 'desktop', visitors: 2 },
        { value: 'mobile', visitors: 1 },
      ]);
      assert.deepEqual((await json(`${base()}/audience?${WINDOW}&by=browser`)).items, [
        { value: 'Chrome', visitors: 1 },
        { value: 'Firefox', visitors: 1 },
        { value: 'Safari', visitors: 1 },
      ]);
      assert.deepEqual((await json(`${base()}/audience?${WINDOW}&by=country`)).items, [{ value: null, visitors: 3 }]);
    });

    it('ranks events and filters by type', async () => {
      const all = await json(`${base()}/events?${WINDOW}`);
      assert.deepEqual(all.events, [
        { name: 'page_view', type: 'page_view', count: 5, visitors: 3 },
        { name: 'purchase', type: 'custom', count: 1, visitors: 1 },
        { name: 'signup_clicked', type: 'click', count: 1, visitors: 1 },
      ]);
      const custom = await json(`${base()}/events?${WINDOW}&type=custom`);
      assert.deepEqual(custom.events.map((e: { name: string }) => e.name), ['purchase']);
    });
  });

  describe('sessions and visitors', () => {
    it('lists sessions newest first and pages through them without gaps or repeats', async () => {
      const first = await json(`${base()}/sessions?${WINDOW}&limit=3`);
      assert.equal(first.sessions.length, 3);
      assert.ok(first.nextCursor);
      const second = await json(`${base()}/sessions?${WINDOW}&limit=3&cursor=${first.nextCursor}`);
      assert.equal(second.sessions.length, 1);
      assert.equal(second.nextCursor, null);
      const all = [...first.sessions, ...second.sessions];
      assert.equal(new Set(all.map((s: { id: string }) => s.id)).size, 4);
      const starts = all.map((s: { startedAt: string }) => s.startedAt);
      assert.deepEqual(starts, [...starts].sort().reverse());
      assert.equal(all[0].browser, 'Firefox');
      assert.equal(all[0].durationSeconds, 0);
      const a1 = all.find((s: { id: string }) => s.id === sessionA1);
      assert.equal(a1.durationSeconds, 120);
      assert.equal(a1.referrerDomain, 'google.example');
    });

    it('shows one session with its events in order, including properties', async () => {
      const { session, events, truncated } = await json(`${base()}/sessions/${sessionA1}`);
      assert.equal(session.entryPath, '/home');
      assert.equal(truncated, false);
      assert.deepEqual(events.map((e: { name: string }) => e.name), ['page_view', 'page_view', 'signup_clicked']);
      assert.deepEqual(events[2].properties, { plan: 'pro' });
    });

    it('does not reveal another project’s sessions', async () => {
      const res = await get(`/projects/${other.id}/analytics/sessions/${sessionA1}`);
      assert.equal(res.statusCode, 404);
      assert.equal((await get(`${base()}/sessions/${randomUUID()}`)).statusCode, 404);
    });

    it('lists visitors with their session and event totals', async () => {
      const { visitors, nextCursor } = await json(`${base()}/visitors?${WINDOW}`);
      assert.equal(nextCursor, null);
      assert.equal(visitors.length, 3);
      const desktop = visitors.find((v: { browser: string }) => v.browser === 'Chrome');
      assert.deepEqual([desktop.sessionCount, desktop.eventCount], [2, 4]);
      assert.ok(!JSON.stringify(visitors).includes('anonymous'), 'anonymous ids are not exposed');
    });
  });

  describe('active visitors and overview', () => {
    it('counts only visitors seen inside the active window', async () => {
      assert.deepEqual(await json(`${base()}/active`), { windowSeconds: 300, activeVisitors: 0, pages: [] });
      await track(web, randomUUID(), UA.chromeWindows, [view('/live', Date.now() - 10_000)]);
      const active = await json(`${base()}/active`);
      assert.equal(active.activeVisitors, 1);
      assert.deepEqual(active.pages, [{ path: '/live', visitors: 1 }]);
    });

    it('summarises every non-archived project, and reads archived ones directly', async () => {
      const spare = await makeProject('Spare');
      const body = await json(`/analytics/overview?${WINDOW}`);
      const mine = body.projects.find((p: { id: string }) => p.id === web.id);
      assert.deepEqual(
        [mine.visitors, mine.sessions, mine.pageViews, mine.events],
        [3, 4, 5, 7],
      );
      const empty = body.projects.find((p: { id: string }) => p.id === spare.id);
      assert.deepEqual([empty.visitors, empty.sessions, empty.events, empty.activeVisitors], [0, 0, 0, 0]);

      await app.inject({ method: 'DELETE', url: `/projects/${spare.id}`, headers: bearer(token) }); // archive
      const after = await json(`/analytics/overview?${WINDOW}`);
      assert.ok(!after.projects.some((p: { id: string }) => p.id === spare.id));
      assert.equal((await get(`/projects/${spare.id}/analytics/summary?${WINDOW}`)).statusCode, 200);
    });
  });

  describe('access and validation', () => {
    it('requires a dashboard access token', async () => {
      for (const url of [`${base()}/summary`, `/analytics/overview`, `${base()}/sessions/${sessionA1}`]) {
        assert.equal((await get(url, null)).statusCode, 401, url);
        assert.equal((await get(url, { authorization: `Bearer ${web.key}` })).statusCode, 401, `tracking key on ${url}`);
        assert.equal((await get(url, { 'x-api-key': web.key })).statusCode, 401, `x-api-key on ${url}`);
      }
    });

    it('answers 404 for unknown projects and 400 for malformed ids', async () => {
      assert.equal((await get(`/projects/${randomUUID()}/analytics/summary`)).statusCode, 404);
      assert.equal((await get(`/projects/not-a-uuid/analytics/summary`)).statusCode, 400);
    });

    it('rejects bad ranges, zones, limits, cursors and unknown parameters with 400', async () => {
      const bad = [
        `summary?from=${encodeURIComponent(at(day0 + DAY))}&to=${encodeURIComponent(at(day0))}`,
        `summary?from=${encodeURIComponent(at(day0))}&to=${encodeURIComponent(at(day0))}`,
        `summary?to=${encodeURIComponent(at(day0))}`,
        `summary?range=7d&from=${encodeURIComponent(at(day0))}`,
        `summary?range=forever`,
        `summary?from=yesterday`,
        `summary?from=${encodeURIComponent(at(day0 - 400 * DAY))}&to=${encodeURIComponent(at(day0))}`,
        `summary?tz=Not/AZone`,
        `summary?tz=${'x'.repeat(100)}`,
        `summary?surprise=1`,
        `pages?limit=0`,
        `pages?limit=101`,
        `pages?limit=abc`,
        `acquisition?by=password`,
        `audience?by=anonymous_id`,
        `events?type=nope`,
        `sessions?cursor=garbage`,
        `sessions?cursor=${Buffer.from(JSON.stringify({ t: "x'; DROP TABLE events;--", id: randomUUID() })).toString('base64url')}`,
        `timeseries?interval=week`,
      ];
      for (const path of bad) {
        const res = await get(`${base()}/${path}`);
        assert.equal(res.statusCode, 400, path);
        assert.ok(['BAD_REQUEST', 'VALIDATION_ERROR'].includes(res.json().error.code), path);
      }
      assert.ok((await get(`${base()}/summary?${WINDOW}`)).statusCode === 200, 'the data is still there');
    });

    it('treats injection attempts as plain text', async () => {
      const res = await get(`${base()}/events?${WINDOW}&type=${encodeURIComponent("custom' OR '1'='1")}`);
      assert.equal(res.statusCode, 400);
    });
  });
});
