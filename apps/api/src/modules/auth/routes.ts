import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireTrustedOrigin } from '../../middleware/trusted-origin.js';
import { AppError, forbidden, parseInput, unauthorized } from '../../utils/errors.js';
import { sha256Hex } from '../../utils/tokens.js';
import {
  getUserById,
  initializeAdmin,
  login,
  revokeRefreshFamily,
  rotateRefreshToken,
  toPublicUser,
  type IssuedRefreshToken,
} from './service.js';

const REFRESH_COOKIE = 'ua_refresh';
const REFRESH_COOKIE_PATH = '/auth';

const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(320));

const initBodySchema = z.object({
  email: emailSchema,
  // Upper bound matters: hashing very long inputs would be a denial-of-service lever.
  password: z.string().min(12, 'Use at least 12 characters.').max(128),
  displayName: z.string().trim().min(1).max(100).optional(),
});

const loginBodySchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const env = app.config;
  const trustedOrigin = requireTrustedOrigin(env.CORS_ORIGINS);
  const strictLimit = {
    config: { rateLimit: { max: env.AUTH_RATE_LIMIT_MAX, timeWindow: env.RATE_LIMIT_WINDOW } },
  };

  function setRefreshCookie(reply: FastifyReply, refresh: IssuedRefreshToken): void {
    reply.setCookie(REFRESH_COOKIE, refresh.token, {
      httpOnly: true, // JavaScript on the page can never read it
      secure: env.NODE_ENV === 'production', // HTTPS only in production
      sameSite: 'strict', // never sent on cross-site requests
      path: REFRESH_COOKIE_PATH, // only sent to /auth/*
      expires: refresh.expiresAt,
    });
  }

  const clearRefreshCookie = (reply: FastifyReply) =>
    reply.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });

  function tokenResponse(userId: string): { accessToken: string; tokenType: 'Bearer'; expiresIn: number } {
    const accessToken = app.jwt.sign({ sub: userId, typ: 'access' });
    return { accessToken, tokenType: 'Bearer', expiresIn: env.ACCESS_TOKEN_TTL_SECONDS };
  }

  /**
   * POST /auth/init: create the first administrator.
   * Requires the `x-init-token` header to equal ADMIN_INIT_TOKEN, so nobody else
   * can claim a freshly deployed server. Works only while no user exists.
   */
  app.post('/init', strictLimit, async (request, reply) => {
    const provided = request.headers['x-init-token'];
    const expectedHash = Buffer.from(sha256Hex(env.ADMIN_INIT_TOKEN));
    const providedHash = Buffer.from(sha256Hex(typeof provided === 'string' ? provided : ''));
    if (!timingSafeEqual(expectedHash, providedHash)) {
      throw forbidden('Invalid initialization token.', 'INVALID_INIT_TOKEN');
    }
    const body = parseInput(initBodySchema, request.body);
    const user = await initializeAdmin(app.db, body);
    request.log.info({ userId: user.id }, 'Administrator account created');
    return reply.code(201).send({ user: toPublicUser(user) });
  });

  /** POST /auth/login: exchange email + password for an access token and a refresh cookie. */
  app.post('/login', strictLimit, async (request, reply) => {
    const body = parseInput(loginBodySchema, request.body);
    try {
      const { user, refresh } = await login(app.db, env.REFRESH_TOKEN_TTL_DAYS, body);
      setRefreshCookie(reply, refresh);
      reply.header('Cache-Control', 'no-store');
      request.log.info({ userId: user.id }, 'Login succeeded');
      return { ...tokenResponse(user.id), user: toPublicUser(user) };
    } catch (error) {
      if (error instanceof AppError && error.code === 'INVALID_CREDENTIALS') {
        request.log.warn('Login failed'); // deliberately no email/password in logs
      }
      throw error;
    }
  });

  /** POST /auth/refresh: rotate the refresh cookie and issue a new access token. */
  app.post('/refresh', { ...strictLimit, preHandler: trustedOrigin }, async (request, reply) => {
    const presented = request.cookies[REFRESH_COOKIE];
    if (!presented) {
      throw unauthorized('No refresh token.', 'INVALID_REFRESH_TOKEN');
    }
    try {
      const { userId, refresh } = await rotateRefreshToken(app.db, env.REFRESH_TOKEN_TTL_DAYS, presented);
      const user = await getUserById(app.db, userId);
      if (!user) throw unauthorized('Account no longer exists.', 'INVALID_REFRESH_TOKEN');
      setRefreshCookie(reply, refresh);
      reply.header('Cache-Control', 'no-store');
      return { ...tokenResponse(user.id), user: toPublicUser(user) };
    } catch (error) {
      // A concurrent refresh already issued a newer cookie; do not erase it.
      if (!(error instanceof AppError && error.code === 'REFRESH_IN_PROGRESS')) clearRefreshCookie(reply);
      throw error;
    }
  });

  /** POST /auth/logout: revoke this login's refresh tokens and clear the cookie. Always 204. */
  app.post('/logout', { preHandler: trustedOrigin }, async (request, reply) => {
    const presented = request.cookies[REFRESH_COOKIE];
    if (presented) await revokeRefreshFamily(app.db, presented);
    clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  /** GET /auth/me: the currently authenticated administrator. */
  app.get('/me', { preHandler: app.authenticate }, async (request) => {
    const user = await getUserById(app.db, request.user.sub);
    if (!user) throw unauthorized('Account no longer exists.', 'INVALID_TOKEN');
    return { user: toPublicUser(user) };
  });
}
