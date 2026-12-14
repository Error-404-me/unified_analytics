import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, bootstrapAdmin, canRunDbTests, createTestApp, prepareDatabase } from './helpers/app.js';

describe('projects', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;
  let token: string;

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: bearer(token), ...(payload && { payload }) });
  const create = (payload: object) => call('POST', '/projects', payload);

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
    ({ token } = await bootstrapAdmin(app));
  });
  after(async () => app.close());

  it('requires authentication on every route', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    for (const [method, url] of [
      ['POST', '/projects'],
      ['GET', '/projects'],
      ['GET', `/projects/${id}`],
      ['PATCH', `/projects/${id}`],
      ['DELETE', `/projects/${id}`],
    ] as const) {
      const res = await app.inject({ method, url, payload: {} });
      assert.equal(res.statusCode, 401, `${method} ${url}`);
    }
  });

  describe('create', () => {
    it('creates a website project with defaults and a generated slug', async () => {
      const res = await create({ name: 'My Portfolio!', platform: 'website', allowedOrigins: ['https://example.com', 'https://example.com'] });
      assert.equal(res.statusCode, 201);
      const { project } = res.json();
      assert.equal(project.slug, 'my-portfolio');
      assert.equal(project.status, 'active');
      assert.equal(project.platform, 'website');
      assert.deepEqual(project.allowedOrigins, ['https://example.com']); // de-duplicated
      assert.equal(project.sessionTimeoutMinutes, 30);
      assert.equal(project.activeWindowSeconds, 300);
      assert.ok(project.createdBy);
    });

    it('gives a duplicate generated slug a random suffix instead of failing', async () => {
      const a = (await create({ name: 'Twin App', platform: 'android' })).json().project;
      const b = await create({ name: 'Twin App', platform: 'ios' });
      assert.equal(b.statusCode, 201);
      assert.equal(a.slug, 'twin-app');
      assert.match(b.json().project.slug, /^twin-app-[0-9a-f]{4}$/);
    });

    it('returns 409 SLUG_TAKEN for a duplicate explicit slug', async () => {
      await create({ name: 'First', slug: 'taken-slug', platform: 'ios' });
      const res = await create({ name: 'Second', slug: 'taken-slug', platform: 'ios' });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().error.code, 'SLUG_TAKEN');
    });

    const invalid: [string, object][] = [
      ['missing platform', { name: 'X' }],
      ['unknown platform', { name: 'X', platform: 'windows' }],
      ['empty name', { name: '  ', platform: 'ios' }],
      ['bad slug', { name: 'X', slug: 'Bad_Slug', platform: 'ios' }],
      ['origin with a path', { name: 'X', platform: 'website', allowedOrigins: ['https://example.com/path'] }],
      ['trailing slash origin', { name: 'X', platform: 'website', allowedOrigins: ['https://example.com/'] }],
      ['http origin that is not localhost', { name: 'X', platform: 'website', allowedOrigins: ['http://example.com'] }],
      ['origins on a mobile project', { name: 'X', platform: 'android', allowedOrigins: ['https://example.com'] }],
      ['session timeout out of range', { name: 'X', platform: 'ios', sessionTimeoutMinutes: 0 }],
      ['active window out of range', { name: 'X', platform: 'ios', activeWindowSeconds: 5 }],
      ['unknown field', { name: 'X', platform: 'ios', status: 'archived' }],
    ];
    for (const [label, payload] of invalid) {
      it(`rejects: ${label} (400)`, async () => {
        const res = await create(payload);
        assert.equal(res.statusCode, 400);
        assert.equal(res.json().error.code, 'VALIDATION_ERROR');
      });
    }

    it('allows http for localhost origins during development', async () => {
      const res = await create({ name: 'Local Dev', platform: 'website', allowedOrigins: ['http://localhost:5173'] });
      assert.equal(res.statusCode, 201);
    });
  });

  describe('read', () => {
    it('lists, filters, and fetches by id', async () => {
      const p = (await create({ name: 'Readable', platform: 'react_native' })).json().project;
      const list = (await call('GET', '/projects')).json().projects as { id: string }[];
      assert.ok(list.some((x) => x.id === p.id));

      const one = await call('GET', `/projects/${p.id}`);
      assert.equal(one.statusCode, 200);
      assert.equal(one.json().project.id, p.id);

      assert.equal((await call('GET', '/projects?status=bogus')).statusCode, 400);
    });

    it('validates ids (400) and reports unknown projects (404)', async () => {
      assert.equal((await call('GET', '/projects/not-a-uuid')).statusCode, 400);
      assert.equal((await call('GET', '/projects/00000000-0000-4000-8000-000000000000')).statusCode, 404);
    });
  });

  describe('update', () => {
    it('updates fields, pauses and resumes', async () => {
      const p = (await create({ name: 'Editable', platform: 'website' })).json().project;
      const res = await call('PATCH', `/projects/${p.id}`, {
        name: 'Renamed',
        status: 'paused',
        allowedOrigins: ['https://a.example.com'],
        sessionTimeoutMinutes: 45,
        activeWindowSeconds: 120,
      });
      assert.equal(res.statusCode, 200);
      const updated = res.json().project;
      assert.equal(updated.name, 'Renamed');
      assert.equal(updated.status, 'paused');
      assert.equal(updated.sessionTimeoutMinutes, 45);
      assert.equal(updated.slug, p.slug, 'slug is immutable');

      const resumed = await call('PATCH', `/projects/${p.id}`, { status: 'active' });
      assert.equal(resumed.json().project.status, 'active');
    });

    it('rejects empty bodies, immutable fields and invalid values (400)', async () => {
      const p = (await create({ name: 'Strict', platform: 'android' })).json().project;
      assert.equal((await call('PATCH', `/projects/${p.id}`, {})).statusCode, 400);
      assert.equal((await call('PATCH', `/projects/${p.id}`, { platform: 'ios' })).statusCode, 400);
      assert.equal((await call('PATCH', `/projects/${p.id}`, { slug: 'new-slug' })).statusCode, 400);
      assert.equal((await call('PATCH', `/projects/${p.id}`, { status: 'archived' })).statusCode, 400);
      assert.equal((await call('PATCH', `/projects/${p.id}`, { allowedOrigins: ['https://x.example.com'] })).statusCode, 400);
    });
  });

  describe('archive, restore and permanent delete', () => {
    it('archives (keeps data), blocks edits, then restores', async () => {
      const p = (await create({ name: 'Archivable', platform: 'ios' })).json().project;

      const archived = await call('DELETE', `/projects/${p.id}`);
      assert.equal(archived.statusCode, 200);
      assert.equal(archived.json().project.status, 'archived');
      assert.ok(archived.json().project.archivedAt);

      const hidden = (await call('GET', '/projects')).json().projects as { id: string }[];
      assert.ok(!hidden.some((x) => x.id === p.id));
      const shown = (await call('GET', '/projects?status=archived')).json().projects as { id: string }[];
      assert.ok(shown.some((x) => x.id === p.id));

      const blocked = await call('PATCH', `/projects/${p.id}`, { name: 'Nope' });
      assert.equal(blocked.statusCode, 409);
      assert.equal(blocked.json().error.code, 'PROJECT_ARCHIVED');

      const restored = await call('PATCH', `/projects/${p.id}`, { status: 'active' });
      assert.equal(restored.statusCode, 200);
      assert.equal(restored.json().project.status, 'active');
      assert.equal(restored.json().project.archivedAt, null);
    });

    it('permanently deletes only archived projects, with the slug retyped, cascading all data', async () => {
      const p = (await create({ name: 'Doomed', slug: 'doomed', platform: 'website' })).json().project;

      const early = await call('DELETE', `/projects/${p.id}?permanent=true&confirmSlug=doomed`);
      assert.equal(early.statusCode, 409);
      assert.equal(early.json().error.code, 'NOT_ARCHIVED');

      await call('DELETE', `/projects/${p.id}`);
      const wrong = await call('DELETE', `/projects/${p.id}?permanent=true&confirmSlug=oops`);
      assert.equal(wrong.statusCode, 400);

      // Give the project some analytics data and an API key to prove the cascade.
      await app.pgPool.query(
        `WITH v AS (INSERT INTO visitors (project_id, anonymous_id) VALUES ($1, 'anon') RETURNING id),
              s AS (INSERT INTO sessions (project_id, visitor_id, started_at, last_activity_at)
                    SELECT $1, id, now(), now() FROM v RETURNING id, visitor_id)
         INSERT INTO events (project_id, session_id, visitor_id, event_id, type, name, occurred_at)
         SELECT $1, id, visitor_id, 'e1', 'page_view', 'page_view', now() FROM s`,
        [p.id],
      );
      await app.pgPool.query(
        `INSERT INTO project_api_keys (project_id, name, key_prefix, key_hash) VALUES ($1, 'k', 'ua_x', repeat('a', 64))`,
        [p.id],
      );

      const done = await call('DELETE', `/projects/${p.id}?permanent=true&confirmSlug=doomed`);
      assert.equal(done.statusCode, 204);
      assert.equal((await call('GET', `/projects/${p.id}`)).statusCode, 404);

      const { rows } = await app.pgPool.query(
        `SELECT (SELECT count(*) FROM events WHERE project_id = $1)
              + (SELECT count(*) FROM sessions WHERE project_id = $1)
              + (SELECT count(*) FROM visitors WHERE project_id = $1)
              + (SELECT count(*) FROM project_api_keys WHERE project_id = $1) AS n`,
        [p.id],
      );
      assert.equal(rows[0].n, '0');
    });
  });
});
