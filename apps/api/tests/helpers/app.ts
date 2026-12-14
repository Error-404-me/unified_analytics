import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';

dotenv.config({ quiet: true });

export const TEST_JWT_SECRET = 'test-jwt-secret-that-is-at-least-32-characters-long';
export const INIT_TOKEN = 'test-init-token-0123456789';

/**
 * Builds a correctly signed access-token-shaped JWT with exactly the claims
 * given, independent of the signing library's defaults. Used to test how the
 * API treats expired or wrongly-typed tokens.
 */
export function forgeJwt(claims: Record<string, unknown>, secret = TEST_JWT_SECRET): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signingInput = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}
export const ADMIN_EMAIL = 'admin@example.com';
export const ADMIN_PASSWORD = 'correct horse battery staple';
export const TEST_ORIGIN = 'http://localhost:5173';

/**
 * Integration tests that CREATE and DELETE data run against a separate
 * database whose name ends in "_test" (default: <your database>_test), so
 * your real data is never touched.
 */
export function testDatabaseUrl(): string | undefined {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const base = process.env.DATABASE_URL;
  if (!base) return undefined;
  const url = new URL(base);
  url.pathname = `${url.pathname}_test`;
  return url.toString();
}

export const canRunDbTests = testDatabaseUrl() !== undefined;

function assertSafeTestDatabase(url: string): void {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to run destructive tests on database "${name}": its name must end with "_test".`);
  }
}

/** Applies migrations to the test database and empties every table. */
export async function prepareDatabase(): Promise<void> {
  const url = testDatabaseUrl();
  if (!url) throw new Error('DATABASE_URL is not set.');
  assertSafeTestDatabase(url);

  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    try {
      await migrate(drizzle({ client: pool }), {
        migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
      });
    } catch (error) {
      const code = (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code === '3D000') {
        const name = new URL(url).pathname.replace(/^\//, '');
        throw new Error(
          `The test database "${name}" does not exist yet. Create it once with:\n` +
            `  & "C:\\Program Files\\PostgreSQL\\19\\bin\\psql.exe" -U postgres -c "CREATE DATABASE ${name} OWNER analytics_app;"`,
        );
      }
      throw error;
    }
    await pool.query('TRUNCATE users, projects RESTART IDENTITY CASCADE');
  } finally {
    await pool.end();
  }
}

export function testEnv(overrides: Record<string, string> = {}) {
  const url = testDatabaseUrl();
  if (!url) throw new Error('DATABASE_URL is not set.');
  assertSafeTestDatabase(url);
  return parseEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: url,
    JWT_SECRET: TEST_JWT_SECRET,
    ADMIN_INIT_TOKEN: INIT_TOKEN,
    CORS_ORIGINS: TEST_ORIGIN,
    RATE_LIMIT_MAX: '100000',
    AUTH_RATE_LIMIT_MAX: '100000',
    ...overrides,
  });
}

export async function createTestApp(overrides: Record<string, string> = {}): Promise<FastifyInstance> {
  return buildApp(testEnv(overrides));
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Creates the administrator and logs in. Returns the access token and refresh cookie value. */
export async function bootstrapAdmin(app: FastifyInstance): Promise<{ token: string; refreshCookie: string }> {
  const init = await app.inject({
    method: 'POST',
    url: '/auth/init',
    headers: { 'x-init-token': INIT_TOKEN },
    payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, displayName: 'Admin' },
  });
  if (init.statusCode !== 201) throw new Error(`init failed: ${init.statusCode} ${init.body}`);
  const login = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  if (login.statusCode !== 200) throw new Error(`login failed: ${login.statusCode} ${login.body}`);
  const cookie = login.cookies.find((c) => c.name === 'ua_refresh');
  return { token: login.json().accessToken as string, refreshCookie: cookie?.value ?? '' };
}
