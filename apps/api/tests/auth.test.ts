import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { users } from '../src/db/schema/index.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  INIT_TOKEN,
  TEST_ORIGIN,
  bearer,
  canRunDbTests,
  createTestApp,
  forgeJwt,
  prepareDatabase,
} from './helpers/app.js';

type CookieLike = { name: string; value: string; httpOnly?: boolean; sameSite?: string; path?: string };
const refreshCookieOf = (res: { cookies: CookieLike[] }) => res.cookies.find((c) => c.name === 'ua_refresh');

describe('authentication', { skip: !canRunDbTests }, () => {
  let app: FastifyInstance;

  // `null` means "send no init token" (undefined would silently fall back to the default).
  const init = (payload: object, token: string | null = INIT_TOKEN) =>
    app.inject({
      method: 'POST',
      url: '/auth/init',
      headers: token === null ? {} : { 'x-init-token': token },
      payload,
    });
  const login = (email: string, password: string) =>
    app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
  const refresh = (cookie: string | undefined, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/auth/refresh',
      headers,
      ...(cookie !== undefined && { cookies: { ua_refresh: cookie } }),
    });

  before(async () => {
    await prepareDatabase();
    app = await createTestApp();
  });
  after(async () => app.close());

  describe('POST /auth/init', () => {
    const valid = { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, displayName: 'Admin' };

    it('refuses a missing or wrong init token (403)', async () => {
      const missing = await init(valid, null);
      assert.equal(missing.statusCode, 403);
      assert.equal(missing.json().error.code, 'INVALID_INIT_TOKEN');
      const wrong = await init(valid, 'wrong-token-wrong-token');
      assert.equal(wrong.statusCode, 403);
      assert.equal(wrong.json().error.code, 'INVALID_INIT_TOKEN');
    });

    it('validates input without echoing values (400)', async () => {
      const weak = await init({ ...valid, password: 'short' });
      assert.equal(weak.statusCode, 400);
      assert.equal(weak.json().error.code, 'VALIDATION_ERROR');
      assert.ok(weak.json().error.details.some((d: { path: string }) => d.path === 'password'));
      assert.ok(!weak.body.includes('short'));
      assert.equal((await init({ ...valid, email: 'not-an-email' })).statusCode, 400);
    });

    it('lets only ONE of two simultaneous requests create the admin', async () => {
      // Same payload twice: whichever wins, the admin that exists is the one later tests log in as.
      const results = await Promise.all([init(valid), init(valid)]);
      const codes = results.map((r) => r.statusCode).sort();
      assert.deepEqual(codes, [201, 409]);
    });

    it('stores an Argon2id hash, never the password, and returns no secrets', async () => {
      const rows = await app.db.select().from(users);
      assert.equal(rows.length, 1);
      assert.match(rows[0]!.passwordHash, /^\$argon2id\$/);
      assert.ok(!rows[0]!.passwordHash.includes(ADMIN_PASSWORD));
    });

    it('rejects a later init with 409 ALREADY_INITIALIZED', async () => {
      const res = await init({ ...valid, email: 'third@example.com' });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().error.code, 'ALREADY_INITIALIZED');
    });
  });

  describe('POST /auth/login', () => {
    it('rejects wrong password and unknown email identically (401)', async () => {
      const wrongPassword = await login(ADMIN_EMAIL, 'definitely-wrong-password');
      const unknownEmail = await login('nobody@example.com', 'definitely-wrong-password');
      assert.equal(wrongPassword.statusCode, 401);
      assert.equal(unknownEmail.statusCode, 401);
      assert.deepEqual(wrongPassword.json(), unknownEmail.json());
      assert.equal(wrongPassword.json().error.code, 'INVALID_CREDENTIALS');
    });

    it('issues a short-lived access token and a locked-down refresh cookie', async () => {
      const res = await login(ADMIN_EMAIL.toUpperCase(), ADMIN_PASSWORD); // email is case-insensitive
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.tokenType, 'Bearer');
      assert.equal(body.expiresIn, 900);
      assert.equal(body.user.email, ADMIN_EMAIL);
      assert.ok(!('passwordHash' in body.user));
      assert.equal(res.headers['cache-control'], 'no-store');

      const payload = JSON.parse(Buffer.from(body.accessToken.split('.')[1], 'base64url').toString());
      assert.equal(payload.exp - payload.iat, 900);
      assert.equal(payload.typ, 'access');

      const cookie = refreshCookieOf(res);
      assert.ok(cookie, 'refresh cookie is set');
      assert.equal(cookie.httpOnly, true);
      assert.equal(cookie.sameSite, 'Strict');
      assert.equal(cookie.path, '/auth');
      assert.ok(cookie.value.length >= 40);
    });

    it('stores only the SHA-256 hash of the refresh token', async () => {
      const res = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const token = refreshCookieOf(res)!.value;
      const { rows } = await app.pgPool.query('SELECT token_hash FROM refresh_tokens');
      assert.ok(rows.length > 0);
      assert.ok(rows.every((r: { token_hash: string }) => r.token_hash !== token && r.token_hash.length === 64));
    });
  });

  describe('GET /auth/me', () => {
    it('requires a valid access token', async () => {
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me' })).statusCode, 401);
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: bearer('garbage') })).statusCode, 401);
    });

    it('returns the current user for a valid token', async () => {
      const token = (await login(ADMIN_EMAIL, ADMIN_PASSWORD)).json().accessToken as string;
      const res = await app.inject({ method: 'GET', url: '/auth/me', headers: bearer(token) });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().user.email, ADMIN_EMAIL);
    });

    it('rejects tampered, expired and wrong-type tokens', async () => {
      const token = (await login(ADMIN_EMAIL, ADMIN_PASSWORD)).json().accessToken as string;
      const [h, p, s] = token.split('.');
      const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), sub: 'someone-else' })).toString('base64url');
      const tampered = `${h}.${forgedPayload}.${s}`;
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: bearer(tampered) })).statusCode, 401);

      const sub = JSON.parse(Buffer.from(p!, 'base64url').toString()).sub as string;
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub, typ: 'access', iss: 'unified-analytics-api', iat: now - 7200, exp: now + 900 };

      // Control: a correctly signed token with these exact claims is accepted...
      const valid = forgeJwt(claims);
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: bearer(valid) })).statusCode, 200);
      // ...so each rejection below is caused only by the one claim we change.
      const expired = forgeJwt({ ...claims, exp: now - 60 });
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: bearer(expired) })).statusCode, 401);

      const wrongType = forgeJwt({ ...claims, typ: 'refresh' });
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: bearer(wrongType) })).statusCode, 401);

      const wrongIssuer = forgeJwt({ ...claims, iss: 'someone-else' });
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: bearer(wrongIssuer) })).statusCode, 401);

      const wrongSecret = forgeJwt(claims, 'a-different-secret-that-is-also-32-chars-long');
      assert.equal((await app.inject({ method: 'GET', url: '/auth/me', headers: bearer(wrongSecret) })).statusCode, 401);
    });
  });

  describe('POST /auth/refresh (rotation and reuse detection)', () => {
    it('401s without a cookie', async () => {
      const res = await refresh(undefined);
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error.code, 'INVALID_REFRESH_TOKEN');
    });

    it('rotates the token, and detects reuse of an old one', async () => {
      const first = refreshCookieOf(await login(ADMIN_EMAIL, ADMIN_PASSWORD))!.value;

      const second = await refresh(first);
      assert.equal(second.statusCode, 200);
      const rotated = refreshCookieOf(second)!.value;
      assert.notEqual(rotated, first);
      assert.ok(second.json().accessToken);

      // Same old token again, immediately: treated as a harmless race. Newest token still works.
      const race = await refresh(first);
      assert.equal(race.statusCode, 401);
      assert.equal(race.json().error.code, 'REFRESH_IN_PROGRESS');
      assert.equal(race.cookies.find((c) => c.name === 'ua_refresh'), undefined, 'does not clear the newer cookie');

      // Pretend the rotation happened a minute ago, then replay the old token (theft scenario).
      await app.pgPool.query(`UPDATE refresh_tokens SET revoked_at = now() - interval '1 minute' WHERE revoked_at IS NOT NULL`);
      const replay = await refresh(first);
      assert.equal(replay.statusCode, 401);
      assert.equal(replay.json().error.code, 'REFRESH_TOKEN_REUSED');

      // The whole login is now dead, including the newest token.
      assert.equal((await refresh(rotated)).statusCode, 401);
    });

    it('rejects expired refresh tokens', async () => {
      const token = refreshCookieOf(await login(ADMIN_EMAIL, ADMIN_PASSWORD))!.value;
      await app.pgPool.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 minute'`);
      const res = await refresh(token);
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error.code, 'INVALID_REFRESH_TOKEN');
    });

    it('blocks browser requests from untrusted origins (CSRF) but allows the dashboard origin', async () => {
      const token = refreshCookieOf(await login(ADMIN_EMAIL, ADMIN_PASSWORD))!.value;
      const evil = await refresh(token, { origin: 'https://evil.example' });
      assert.equal(evil.statusCode, 403);
      assert.equal(evil.json().error.code, 'ORIGIN_NOT_ALLOWED');
      const ok = await refresh(token, { origin: TEST_ORIGIN });
      assert.equal(ok.statusCode, 200);
    });
  });

  describe('POST /auth/logout', () => {
    it('revokes the login and clears the cookie', async () => {
      const token = refreshCookieOf(await login(ADMIN_EMAIL, ADMIN_PASSWORD))!.value;
      const out = await app.inject({ method: 'POST', url: '/auth/logout', cookies: { ua_refresh: token } });
      assert.equal(out.statusCode, 204);
      const cleared = refreshCookieOf(out);
      assert.ok(cleared && cleared.value === '', 'cookie is cleared');
      assert.equal((await refresh(token)).statusCode, 401);
    });

    it('is harmless without a cookie', async () => {
      assert.equal((await app.inject({ method: 'POST', url: '/auth/logout' })).statusCode, 204);
    });
  });
});

describe('login rate limiting', { skip: !canRunDbTests }, () => {
  it('returns 429 after too many attempts from one address', async () => {
    const limited = await createTestApp({ AUTH_RATE_LIMIT_MAX: '3' });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await limited.inject({
          method: 'POST',
          url: '/auth/login',
          payload: { email: ADMIN_EMAIL, password: 'wrong-password-1' },
        });
        statuses.push(res.statusCode);
      }
      assert.deepEqual(statuses.slice(0, 3), [401, 401, 401]);
      assert.deepEqual(statuses.slice(3), [429, 429]);
    } finally {
      await limited.close();
    }
  });
});
