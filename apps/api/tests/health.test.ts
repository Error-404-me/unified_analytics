import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import dotenv from 'dotenv';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';

dotenv.config({ quiet: true });
const databaseUrl = process.env.DATABASE_URL;

describe('GET /health', () => {
  let app: FastifyInstance;

  before(async () => {
    // Liveness must work even when the database is completely unreachable.
    app = await buildApp(
      parseEnv({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none',
        JWT_SECRET: 'test-jwt-secret-that-is-at-least-32-characters-long',
        ADMIN_INIT_TOKEN: 'test-init-token-0123456789',
      }),
    );
  });
  after(async () => app.close());

  it('returns 200 without touching the database', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'unified-analytics-api');
  });

  it('sends security headers', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(res.headers['content-security-policy']);
  });

  it('returns a JSON 404 for unknown routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error.code, 'NOT_FOUND');
  });

  it('GET /health/db returns 503 and hides details when the database is down', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/db' });
    assert.equal(res.statusCode, 503);
    const body = res.json();
    assert.equal(body.status, 'error');
    assert.equal(body.database.connected, false);
    assert.ok(!JSON.stringify(body).includes('127.0.0.1'));
  });

  it('rejects oversized request bodies with 413', async () => {
    const big = JSON.stringify({ data: 'x'.repeat(200_000) });
    const res = await app.inject({
      method: 'POST',
      url: '/health',
      headers: { 'content-type': 'application/json' },
      payload: big,
    });
    assert.equal(res.statusCode, 413);
  });
});

describe('GET /health/db (real database)', { skip: !databaseUrl }, () => {
  let app: FastifyInstance;

  before(async () => {
    app = await buildApp(
      parseEnv({
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: databaseUrl,
        JWT_SECRET: 'test-jwt-secret-that-is-at-least-32-characters-long',
        ADMIN_INIT_TOKEN: 'test-init-token-0123456789',
      }),
    );
  });
  after(async () => app.close());

  it('connects, reports UTC, and sees all migrated tables', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/db' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.status, 'ok', JSON.stringify(body.schema));
    assert.equal(body.database.connected, true);
    assert.equal(body.database.sessionTimeZone, 'UTC');
    assert.deepEqual(body.schema.missingTables, []);
    assert.ok(body.schema.migrationsApplied >= 1);
  });
});
