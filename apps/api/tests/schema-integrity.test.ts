import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config({ quiet: true });
const databaseUrl = process.env.DATABASE_URL;

/**
 * These tests prove the database itself rejects bad data. Everything runs
 * inside one transaction that is rolled back, so no test data is left behind.
 */
describe('database integrity rules', { skip: !databaseUrl }, () => {
  let pool: pg.Pool;
  let client: pg.PoolClient;
  const ids: Record<string, string> = {};

  /** Runs a statement that must fail, and returns the PostgreSQL error code. */
  async function pgErrorCode(text: string, params: unknown[] = []): Promise<string | undefined> {
    await client.query('SAVEPOINT attempt');
    try {
      await client.query(text, params);
      await client.query('RELEASE SAVEPOINT attempt');
      return undefined;
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT attempt');
      return (error as { code?: string }).code;
    }
  }

  async function insertOne(text: string, params: unknown[]): Promise<string> {
    const res = await client.query<{ id: string }>(text, params);
    const id = res.rows[0]?.id;
    assert.ok(id);
    return id;
  }

  before(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    client = await pool.connect();
    await client.query('BEGIN');

    const proj = (slug: string) =>
      insertOne(
        `INSERT INTO projects (name, slug, platform) VALUES ($1, $2, 'website') RETURNING id`,
        [slug, slug],
      );
    ids.projectA = await proj('test-project-a');
    ids.projectB = await proj('test-project-b');

    const visitor = (projectId: string, anon: string) =>
      insertOne(
        `INSERT INTO visitors (project_id, anonymous_id) VALUES ($1, $2) RETURNING id`,
        [projectId, anon],
      );
    ids.visitorA = await visitor(ids.projectA!, 'anon-1');
    ids.visitorA2 = await visitor(ids.projectA!, 'anon-2');
    ids.visitorB = await visitor(ids.projectB!, 'anon-1'); // same anonymous id, other project: allowed

    ids.sessionA = await insertOne(
      `INSERT INTO sessions (project_id, visitor_id, started_at, last_activity_at)
       VALUES ($1, $2, now(), now()) RETURNING id`,
      [ids.projectA, ids.visitorA],
    );
  });

  after(async () => {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  });

  const insertEvent = (projectId: string, visitorId: string, sessionId: string, eventId: string) =>
    pgErrorCode(
      `INSERT INTO events (project_id, session_id, visitor_id, event_id, type, name, occurred_at)
       VALUES ($1, $2, $3, $4, 'page_view', 'page_view', now())`,
      [projectId, sessionId, visitorId, eventId],
    );

  it('accepts a valid event', async () => {
    assert.equal(await insertEvent(ids.projectA!, ids.visitorA!, ids.sessionA!, 'evt-ok'), undefined);
  });

  it('rejects a session that points at a visitor from another project (23503)', async () => {
    const code = await pgErrorCode(
      `INSERT INTO sessions (project_id, visitor_id, started_at, last_activity_at)
       VALUES ($1, $2, now(), now())`,
      [ids.projectA, ids.visitorB],
    );
    assert.equal(code, '23503');
  });

  it('rejects an event whose session belongs to another project (23503)', async () => {
    assert.equal(
      await insertEvent(ids.projectB!, ids.visitorB!, ids.sessionA!, 'evt-cross-project'),
      '23503',
    );
  });

  it('rejects an event whose visitor does not own the session (23503)', async () => {
    assert.equal(
      await insertEvent(ids.projectA!, ids.visitorA2!, ids.sessionA!, 'evt-wrong-visitor'),
      '23503',
    );
  });

  it('deduplicates events by (project, event_id) (23505)', async () => {
    assert.equal(
      await insertEvent(ids.projectA!, ids.visitorA!, ids.sessionA!, 'evt-ok'),
      '23505',
    );
  });

  it('rejects a duplicate anonymous id inside the same project (23505)', async () => {
    const code = await pgErrorCode(
      `INSERT INTO visitors (project_id, anonymous_id) VALUES ($1, 'anon-1')`,
      [ids.projectA],
    );
    assert.equal(code, '23505');
  });

  it('rejects non-object event properties (23514)', async () => {
    const code = await pgErrorCode(
      `INSERT INTO events (project_id, session_id, visitor_id, event_id, type, name, properties, occurred_at)
       VALUES ($1, $2, $3, 'evt-array', 'custom', 'x', '[1,2,3]'::jsonb, now())`,
      [ids.projectA, ids.sessionA, ids.visitorA],
    );
    assert.equal(code, '23514');
  });

  it('rejects oversized event properties (23514)', async () => {
    const code = await pgErrorCode(
      `INSERT INTO events (project_id, session_id, visitor_id, event_id, type, name, properties, occurred_at)
       VALUES ($1, $2, $3, 'evt-big', 'custom', 'x', $4::jsonb, now())`,
      [ids.projectA, ids.sessionA, ids.visitorA, JSON.stringify({ blob: 'x'.repeat(20_000) })],
    );
    assert.equal(code, '23514');
  });

  it('rejects malformed API key hashes (23514) and duplicate hashes (23505)', async () => {
    const hash = 'a'.repeat(64);
    assert.equal(
      await pgErrorCode(
        `INSERT INTO project_api_keys (project_id, name, key_prefix, key_hash) VALUES ($1, 'k', 'ua_pk_ab', 'not-a-hash')`,
        [ids.projectA],
      ),
      '23514',
    );
    assert.equal(
      await pgErrorCode(
        `INSERT INTO project_api_keys (project_id, name, key_prefix, key_hash) VALUES ($1, 'k', 'ua_pk_ab', $2)`,
        [ids.projectA, hash],
      ),
      undefined,
    );
    assert.equal(
      await pgErrorCode(
        `INSERT INTO project_api_keys (project_id, name, key_prefix, key_hash) VALUES ($1, 'k2', 'ua_pk_cd', $2)`,
        [ids.projectB, hash],
      ),
      '23505',
    );
  });

  it('enforces case-insensitive unique user emails (23505)', async () => {
    assert.equal(
      await pgErrorCode(`INSERT INTO users (email, password_hash) VALUES ('Me@Example.com', 'x')`),
      undefined,
    );
    assert.equal(
      await pgErrorCode(`INSERT INTO users (email, password_hash) VALUES ('me@example.com', 'x')`),
      '23505',
    );
  });

  it('deleting a project cascades to all of its data', async () => {
    await client.query('DELETE FROM projects WHERE id = $1', [ids.projectA]);
    const res = await client.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM events WHERE project_id = $1)
            + (SELECT count(*) FROM sessions WHERE project_id = $1)
            + (SELECT count(*) FROM visitors WHERE project_id = $1) AS n`,
      [ids.projectA],
    );
    assert.equal(res.rows[0]?.n, '0');
  });
});
