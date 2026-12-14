import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { Project } from '../db/schema/index.js';
import { verifyTrackingKey, type TrackingContext } from '../modules/api-keys/service.js';
import { forbidden, unauthorized } from '../utils/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `authenticateTracking`: the project the presented tracking key belongs to. */
    tracking: TrackingContext | null;
  }
  interface FastifyInstance {
    /**
     * `onRequest` hook for tracking routes. Requires a valid `x-api-key` AND, for
     * browser requests, an `Origin` that the project allows. Runs before the
     * request body is parsed, so unauthenticated callers cannot make us parse payloads.
     */
    authenticateTracking: (request: FastifyRequest) => Promise<void>;
  }
}

/**
 * Browser origin check for tracking requests.
 *
 *  - No Origin header: not a browser (mobile SDK, server, curl). Allowed, because
 *    the API key is the credential. NOTE: anyone can also omit or forge this header
 *    outside a browser, so this check protects visitors' browsers and keeps other
 *    websites from piggy-backing on your key in a browser, but it is NOT a secret.
 *  - Origin present: the project must be a website project that lists that exact origin.
 */
export function assertOriginAllowed(
  project: Pick<Project, 'platform' | 'allowedOrigins'>,
  origin: string | undefined,
): void {
  if (origin === undefined) return;
  if (project.platform === 'website' && project.allowedOrigins.includes(origin)) return;
  throw forbidden('This origin is not allowed for this project.', 'ORIGIN_NOT_ALLOWED');
}

export default fp(
  async function trackingPlugin(app: FastifyInstance) {
    app.decorateRequest('tracking', null);

    app.decorate('authenticateTracking', async (request: FastifyRequest) => {
      const header = request.headers['x-api-key'];
      const context = typeof header === 'string' ? await verifyTrackingKey(request.server.db, header) : null;
      // One generic error for every failure: callers learn nothing about why.
      if (!context) throw unauthorized('Invalid API key.', 'INVALID_API_KEY');
      assertOriginAllowed(context.project, request.headers.origin);
      request.tracking = context;
    });
  },
  { name: 'tracking', dependencies: ['db'] },
);
