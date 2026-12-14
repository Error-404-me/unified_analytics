import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../utils/errors.js';
import {
  archiveProject,
  createProject,
  deleteProjectPermanently,
  getProject,
  listProjects,
  updateProject,
} from './service.js';

/** A browser origin: scheme + host (+ port), no path. http is allowed only for localhost. */
function isValidOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.origin !== value) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  } catch {
    return false;
  }
}

const originSchema = z
  .string()
  .trim()
  .max(255)
  .refine(isValidOrigin, 'Must be an origin like https://example.com (no path, no trailing slash; http only for localhost).');

const originsSchema = z
  .array(originSchema)
  .max(20)
  .transform((origins) => [...new Set(origins)]);

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(63)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens (e.g. "my-portfolio").');

const nameSchema = z.string().trim().min(1).max(100);
const timeoutSchema = z.number().int().min(1).max(1440);
const activeWindowSchema = z.number().int().min(10).max(3600);

const createBodySchema = z
  .object({
    name: nameSchema,
    slug: slugSchema.optional(),
    platform: z.enum(['website', 'android', 'ios', 'react_native']),
    allowedOrigins: originsSchema.default([]),
    sessionTimeoutMinutes: timeoutSchema.optional(),
    activeWindowSeconds: activeWindowSchema.optional(),
  })
  .strict()
  .refine((body) => body.platform === 'website' || body.allowedOrigins.length === 0, {
    path: ['allowedOrigins'],
    message: 'Only website projects can have allowed origins.',
  });

const updateBodySchema = z
  .object({
    name: nameSchema,
    status: z.enum(['active', 'paused']),
    allowedOrigins: originsSchema,
    sessionTimeoutMinutes: timeoutSchema,
    activeWindowSeconds: activeWindowSchema,
  })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'Provide at least one field to update.' });

export const projectIdParams = z.object({ projectId: z.uuid() });

const listQuerySchema = z.object({
  status: z.enum(['active', 'paused', 'archived', 'all']).optional(),
});

const deleteQuerySchema = z.object({
  permanent: z.enum(['true', 'false']).default('false'),
  confirmSlug: z.string().max(63).optional(),
});

/** All routes require a dashboard access token. Tracking keys can never reach them. */
export async function projectRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', app.authenticate);

  app.post('/', async (request, reply) => {
    const body = parseInput(createBodySchema, request.body);
    const project = await createProject(app.db, request.user.sub, body);
    return reply.code(201).send({ project });
  });

  app.get('/', async (request) => {
    const query = parseInput(listQuerySchema, request.query);
    return { projects: await listProjects(app.db, query.status) };
  });

  app.get('/:projectId', async (request) => {
    const { projectId } = parseInput(projectIdParams, request.params);
    return { project: await getProject(app.db, projectId) };
  });

  app.patch('/:projectId', async (request) => {
    const { projectId } = parseInput(projectIdParams, request.params);
    const body = parseInput(updateBodySchema, request.body);
    return { project: await updateProject(app.db, projectId, body) };
  });

  /**
   * DELETE /projects/:id               archives (reversible, keeps data)
   * DELETE /projects/:id?permanent=true&confirmSlug=<slug>
   *                                    irreversibly deletes an ARCHIVED project and all its data
   */
  app.delete('/:projectId', async (request, reply) => {
    const { projectId } = parseInput(projectIdParams, request.params);
    const query = parseInput(deleteQuerySchema, request.query);
    if (query.permanent === 'true') {
      await deleteProjectPermanently(app.db, projectId, query.confirmSlug);
      request.log.warn({ projectId }, 'Project permanently deleted');
      return reply.code(204).send();
    }
    return { project: await archiveProject(app.db, projectId) };
  });
}
