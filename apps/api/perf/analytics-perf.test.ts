/**
 * Manual load check, NOT part of `npm test`:  npm run test:perf -w @unified-analytics/api
 * Seeds ~20k visitors, 60k sessions and 300k events into the *_test database,
 * then times every analytics endpoint over a 30-day range.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, prepareDatabase, testDatabaseUrl } from '../tests/helpers/app.js';

const LIMIT_MS = 2000;

describe('analytics performance (300k events)', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let token: string;
  let projectId: string;
  let seeder: pg.Pool;
  const timings: Array<[string, number]> = [];

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
    ({ token } = await bootstrapAdmin(app));
    const created = await app.inject({ method: 'POST', url: '/projects', headers: bearer(token), payload: { name: 'Perf', platform: 'website', allowedOrigins: [] } });
    projectId = created.json().project.id;

    // A separate connection: the app's pool has a statement timeout that bulk seeding would exceed.
    seeder = new pg.Pool({ connectionString: testDatabaseUrl(), max: 1, statement_timeout: 0 });
    const q = (text: string) => seeder.query(text, [projectId]);
    await q(`INSERT INTO visitors (project_id, anonymous_id, first_seen_at, last_seen_at, device_type, browser, country)
             SELECT $1, 'visitor-' || g, now() - interval '30 days' + (g % 29) * interval '1 day', now() - (g % 1000) * interval '1 minute',
                    (ARRAY['desktop','mobile','tablet'])[1 + g % 3], (ARRAY['Chrome','Safari','Firefox','Edge'])[1 + g % 4],
                    (ARRAY['PH','US','JP','DE'])[1 + g % 4]
             FROM generate_series(1, 20000) g`);
    await q(`INSERT INTO sessions (project_id, visitor_id, started_at, last_activity_at, entry_path, exit_path, referrer_domain, page_view_count, event_count)
             SELECT $1, v.id, ts, ts + interval '3 minutes', '/p' || (n + v.rn) % 50, '/p' || (n + v.rn + 1) % 50,
                    CASE WHEN (n + v.rn) % 3 = 0 THEN 'google.example' END, 4, 5
             FROM (SELECT id, row_number() OVER () AS rn FROM visitors WHERE project_id = $1) v
             CROSS JOIN generate_series(0, 2) n
             CROSS JOIN LATERAL (SELECT now() - (((v.rn * 7 + n * 13) % 43200) + 10) * interval '1 minute' AS ts) t`);
    await q(`INSERT INTO events (project_id, session_id, visitor_id, event_id, type, name, path, occurred_at)
             SELECT $1, s.id, s.visitor_id, 'e' || s.id || '-' || k, (CASE WHEN k < 4 THEN 'page_view' ELSE 'click' END)::event_type,
                    CASE WHEN k < 4 THEN 'page_view' ELSE 'cta_clicked' END, CASE WHEN k < 4 THEN s.entry_path END,
                    s.started_at + k * interval '30 seconds'
             FROM sessions s CROSS JOIN generate_series(0, 4) k WHERE s.project_id = $1`);
    await seeder.query('ANALYZE'); // refresh planner statistics, as autovacuum would
  });
  after(async () => {
    await seeder?.end();
    console.table(timings.map(([name, ms]) => ({ endpoint: name, ms })));
    await app.close();
  });

  const paths = [
    'summary?range=30d',
    'timeseries?range=30d&interval=day',
    'timeseries?range=7d&interval=hour&tz=Asia/Manila',
    'pages?range=30d',
    'acquisition?range=30d',
    'audience?range=30d&by=browser',
    'events?range=30d',
    'sessions?range=30d&limit=100',
    'visitors?range=30d&limit=100',
    'active',
  ];
  for (const path of paths) {
    it(`${path} answers within ${LIMIT_MS} ms`, async () => {
      const started = performance.now();
      const res = await app.inject({ method: 'GET', url: `/projects/${projectId}/analytics/${path}`, headers: bearer(token) });
      const ms = Math.round(performance.now() - started);
      timings.push([path, ms]);
      assert.equal(res.statusCode, 200, res.body);
      assert.ok(ms < LIMIT_MS, `${path} took ${ms} ms`);
    });
  }

  it('overview answers within the limit', async () => {
    const started = performance.now();
    const res = await app.inject({ method: 'GET', url: '/analytics/overview?range=30d', headers: bearer(token) });
    const ms = Math.round(performance.now() - started);
    timings.push(['overview', ms]);
    assert.equal(res.statusCode, 200);
    assert.ok(ms < LIMIT_MS, `overview took ${ms} ms`);
  });
});
