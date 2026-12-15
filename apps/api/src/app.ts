import cors, { type FastifyCorsOptionsDelegate } from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import type { Env } from './config/env.js';
import { apiKeyRoutes, trackingKeyRoutes } from './modules/api-keys/routes.js';
import { analyticsRoutes } from './modules/analytics/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { eventRoutes } from './modules/events/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { projectRoutes } from './modules/projects/routes.js';
import authPlugin from './plugins/auth.js';
import dbPlugin from './plugins/db.js';
import { realtimeRoutes } from './modules/realtime/routes.js';
import realtimePlugin from './plugins/realtime.js';
import trackingPlugin from './plugins/tracking.js';
import { AppError } from './utils/errors.js';

/**
 * Builds the Fastify application without starting it. Keeping "build" separate
 * from "listen" lets tests call app.inject() without opening a network port.
 */
export async function buildApp(env: Env): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      // Never write credentials to logs.
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]', 'req.headers["x-init-token"]'],
      ...(env.NODE_ENV === 'development'
        ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } } }
        : {}),
    },
    bodyLimit: env.BODY_LIMIT_BYTES,
    trustProxy: env.TRUST_PROXY,
  });

  // --- Consistent error format ---------------------------------------------
  // IMPORTANT: these handlers must be registered BEFORE any plugin or route.
  // Fastify gives each plugin the handler that exists at the moment the plugin
  // is registered; handlers set afterwards are NOT inherited by it.
  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  });

  app.setErrorHandler((error: FastifyError | AppError, request, reply) => {
    // Errors we raise on purpose are safe to show.
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined && { details: error.details }),
        },
      });
    }

    const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, 'Unhandled error');
      return reply.code(500).send({
        error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' },
      });
    }
    return reply.code(statusCode).send({
      error: { code: error.code ?? 'REQUEST_ERROR', message: error.message },
    });
  });

  // --- Security -------------------------------------------------------------
  await app.register(helmet); // secure HTTP response headers
  // Two CORS policies:
  //  - Dashboard API (everything except /v1): only the configured dashboard origins, with cookies.
  //  - Tracking API (/v1/*): called from ANY website that embeds the SDK, so the browser
  //    preflight must succeed for any origin. Preflight requests cannot carry the API key,
  //    so the real protection is enforced on the actual request: it must present a valid key
  //    and an Origin the project allows (see plugins/tracking.ts). No cookies are involved.
  const dashboardCors = {
    origin: env.CORS_ORIGINS,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Api-Key', 'X-Init-Token'],
    credentials: true,
  };
  const trackingCors = {
    origin: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Api-Key'],
    credentials: false,
    maxAge: 86_400, // browsers may cache the preflight for a day
  };
  const chooseCors: FastifyCorsOptionsDelegate = (request, callback) => {
    callback(null, request.url.startsWith('/v1/') ? trackingCors : dashboardCors);
  };
  await app.register(cors, () => chooseCors);
  await app.register(rateLimit, {
    global: true,
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,
  });

  // --- Infrastructure -------------------------------------------------------
  await app.register(dbPlugin, { env });
  await app.register(authPlugin, { env });
  await app.register(trackingPlugin);
  await app.register(realtimePlugin);

  // --- Feature modules ------------------------------------------------------
  await app.register(healthRoutes);
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(projectRoutes, { prefix: '/projects' });
  await app.register(apiKeyRoutes, { prefix: '/projects/:projectId/api-keys' });
  await app.register(trackingKeyRoutes, { prefix: '/v1' });
  await app.register(eventRoutes, { prefix: '/v1' });
  await app.register(analyticsRoutes);
  await app.register(realtimeRoutes);
  // Phase 5: analytics. Phase 6: realtime.

  return app;
}
