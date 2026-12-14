import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput, unauthorized } from '../../utils/errors.js';
import { projectIdParams } from '../projects/routes.js';
import { createApiKey, listApiKeys, revokeApiKey } from './service.js';

const createBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    expiresAt: z.iso
      .datetime({ offset: true })
      .transform((value) => new Date(value))
      .refine((date) => date.getTime() > Date.now(), 'Must be in the future.')
      .optional(),
  })
  .strict();

const keyParams = z.object({ projectId: z.uuid(), keyId: z.uuid() });

/**
 * Admin routes, mounted at /projects/:projectId/api-keys.
 * Dashboard access token required.
 */
export async function apiKeyRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', app.authenticate);

  /** POST: create a key. The response contains the full key ONCE; store it now. */
  app.post('/', async (request, reply) => {
    const { projectId } = parseInput(projectIdParams, request.params);
    const body = parseInput(createBodySchema, request.body);
    const { key, secret } = await createApiKey(app.db, projectId, body);
    reply.header('Cache-Control', 'no-store');
    request.log.info({ projectId, keyId: key.id }, 'API key created');
    return reply.code(201).send({
      key,
      secret,
      warning: 'Copy this key now. It cannot be shown again.',
    });
  });

  app.get('/', async (request) => {
    const { projectId } = parseInput(projectIdParams, request.params);
    return { keys: await listApiKeys(app.db, projectId) };
  });

  /** DELETE: revoke a key (it stops working immediately; the record is kept). */
  app.delete('/:keyId', async (request) => {
    const { projectId, keyId } = parseInput(keyParams, request.params);
    const key = await revokeApiKey(app.db, projectId, keyId);
    request.log.info({ projectId, keyId }, 'API key revoked');
    return { key };
  });
}

/**
 * Tracking-key routes, mounted at /v1. These accept ONLY an `x-api-key`
 * header. A tracking key is write-only credential material for one project:
 * it can never satisfy `app.authenticate`, so it cannot reach any dashboard,
 * report, or project-management route.
 */
export async function trackingKeyRoutes(app: FastifyInstance): Promise<void> {
  const strictLimit = {
    config: { rateLimit: { max: app.config.AUTH_RATE_LIMIT_MAX * 6, timeWindow: app.config.RATE_LIMIT_WINDOW } },
  };

  /** GET /v1/verify: lets an SDK or you confirm that a key is valid (and its origin allowed). */
  app.get('/verify', { ...strictLimit, onRequest: app.authenticateTracking }, async (request) => {
    const context = request.tracking;
    if (!context) throw unauthorized('Invalid API key.', 'INVALID_API_KEY');
    return {
      valid: true,
      project: { id: context.project.id, name: context.project.name, platform: context.project.platform },
    };
  });
}
