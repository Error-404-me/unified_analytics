import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseEnv } from '../src/config/env.js';

const validBase = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/unified_analytics',
  JWT_SECRET: 'a-test-secret-that-is-at-least-32-chars-long',
  ADMIN_INIT_TOKEN: 'init-token-0123456789',
};

describe('parseEnv', () => {
  it('applies defaults when only DATABASE_URL is given', () => {
    const env = parseEnv(validBase);
    assert.equal(env.PORT, 3001);
    assert.equal(env.HOST, '127.0.0.1');
    assert.equal(env.NODE_ENV, 'development');
    assert.equal(env.DB_SSL, false);
    assert.equal(env.TRUST_PROXY, false);
    assert.deepEqual(env.CORS_ORIGINS, ['http://localhost:5173']);
  });

  it('parses comma-separated CORS origins and trims whitespace', () => {
    const env = parseEnv({
      ...validBase,
      CORS_ORIGINS: 'https://a.example.com, https://b.example.com ,',
    });
    assert.deepEqual(env.CORS_ORIGINS, ['https://a.example.com', 'https://b.example.com']);
  });

  it('treats the string "false" as false (not truthy)', () => {
    const env = parseEnv({ ...validBase, DB_SSL: 'false', TRUST_PROXY: 'true' });
    assert.equal(env.DB_SSL, false);
    assert.equal(env.TRUST_PROXY, true);
  });

  it('rejects a missing DATABASE_URL', () => {
    assert.throws(() => parseEnv({}), /Invalid environment configuration/);
  });

  it('rejects a non-PostgreSQL URL without echoing it', () => {
    assert.throws(
      () => parseEnv({ DATABASE_URL: 'mysql://root:supersecret@localhost/db' }),
      (error: unknown) =>
        error instanceof Error &&
        /DATABASE_URL/.test(error.message) &&
        !error.message.includes('supersecret'),
    );
  });

  it('requires strong auth secrets and never echoes them', () => {
    assert.throws(() => parseEnv({ ...validBase, JWT_SECRET: 'too-short' }), (e: unknown) =>
      e instanceof Error && /JWT_SECRET/.test(e.message) && !e.message.includes('too-short'));
    assert.throws(() => parseEnv({ ...validBase, ADMIN_INIT_TOKEN: 'short' }), /ADMIN_INIT_TOKEN/);
    const { JWT_SECRET: _omitted, ...withoutSecret } = validBase;
    assert.throws(() => parseEnv(withoutSecret), /JWT_SECRET/);
  });

  it('applies auth defaults', () => {
    const env = parseEnv(validBase);
    assert.equal(env.ACCESS_TOKEN_TTL_SECONDS, 900);
    assert.equal(env.REFRESH_TOKEN_TTL_DAYS, 14);
    assert.equal(env.AUTH_RATE_LIMIT_MAX, 10);
  });

  it('rejects an out-of-range port', () => {
    assert.throws(() => parseEnv({ ...validBase, PORT: '70000' }), /PORT/);
  });
});
