import fastifyCookie from '@fastify/cookie';
import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { Env } from '../config/env.js';
import { unauthorized } from '../utils/errors.js';

export const JWT_ISSUER = 'unified-analytics-api';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; typ: 'access' };
    user: { sub: string; typ: 'access'; iat?: number; exp?: number };
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Route hook: requires a valid `Authorization: Bearer <access token>` header. */
    authenticate: (request: FastifyRequest) => Promise<void>;
  }
}

/**
 * Registers cookie parsing and JWT support, and exposes `app.authenticate`.
 *
 * Access tokens are short-lived JWTs (default 15 minutes) kept in the
 * dashboard's memory. Long-lived sessions use the refresh cookie (see
 * modules/auth). Dashboard endpoints require `app.authenticate`; tracking
 * API keys can never satisfy it.
 */
export default fp(
  async function authPlugin(app: FastifyInstance, opts: { env: Env }) {
    await app.register(fastifyCookie);
    await app.register(fastifyJwt, {
      secret: opts.env.JWT_SECRET,
      sign: { iss: JWT_ISSUER, expiresIn: `${opts.env.ACCESS_TOKEN_TTL_SECONDS}s` },
      verify: { allowedIss: JWT_ISSUER },
    });

    app.decorate('authenticate', async (request: FastifyRequest) => {
      try {
        await request.jwtVerify();
      } catch {
        // Expired, malformed, wrong signature, or missing: all look the same to the caller.
        throw unauthorized('A valid access token is required.', 'INVALID_TOKEN');
      }
      if (request.user.typ !== 'access') {
        throw unauthorized('A valid access token is required.', 'INVALID_TOKEN');
      }
    });
  },
  { name: 'auth', dependencies: ['db'] },
);
