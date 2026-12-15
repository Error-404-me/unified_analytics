import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseInput } from '../../utils/errors.js';
import { getProject } from '../projects/service.js';
import { projectIdParams } from '../projects/routes.js';
import { assertPgTimeZone, rangeQuerySchema, resolveRange } from './range.js';
import {
  decodeCursor,
  getActive,
  getAcquisition,
  getAudience,
  getOverview,
  getSession,
  getSummary,
  getTimeseries,
  getTopEvents,
  getTopPages,
  listSessions,
  listVisitors,
} from './service.js';

const limitSchema = (max: number, fallback: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);

const summaryQuery = rangeQuerySchema.strict();
const timeseriesQuery = rangeQuerySchema.extend({ interval: z.enum(['hour', 'day']).optional() }).strict();
const topQuery = rangeQuerySchema.extend({ limit: limitSchema(100, 10) }).strict();
const acquisitionQuery = rangeQuerySchema
  .extend({ by: z.enum(['referrer', 'utm_source', 'utm_medium', 'utm_campaign']).default('referrer'), limit: limitSchema(100, 10) })
  .strict();
const audienceQuery = rangeQuerySchema
  .extend({
    by: z.enum(['device_type', 'os', 'browser', 'country', 'language', 'app_version']).default('device_type'),
    limit: limitSchema(100, 10),
  })
  .strict();
const eventsQuery = rangeQuerySchema
  .extend({
    limit: limitSchema(100, 10),
    type: z.enum(['page_view', 'screen_view', 'click', 'navigation', 'app_lifecycle', 'custom']).optional(),
  })
  .strict();
const listQuery = rangeQuerySchema.extend({ limit: limitSchema(100, 25), cursor: z.string().max(200).optional() }).strict();
const sessionParams = projectIdParams.extend({ sessionId: z.uuid() });

/**
 * Read-only reporting. Every route requires a dashboard access token (tracking
 * keys can never read data) and works for any non-deleted project, archived included.
 */
export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', app.authenticate);

  /** Resolve project + range once per request; reject unknown projects and time zones. */
  async function prepare(request: { params: unknown; query: unknown }, schema: z.ZodType<z.infer<typeof summaryQuery>>) {
    const { projectId } = parseInput(projectIdParams, request.params);
    const query = parseInput(schema, request.query);
    const project = await getProject(app.db, projectId);
    await assertPgTimeZone(app.db, query.tz);
    return { project, query, range: resolveRange(query) };
  }

  app.get('/analytics/overview', async (request) => {
    const query = parseInput(summaryQuery, request.query);
    await assertPgTimeZone(app.db, query.tz);
    return getOverview(app.db, resolveRange(query));
  });

  app.get('/projects/:projectId/analytics/summary', async (request) => {
    const { project, range } = await prepare(request, summaryQuery);
    return getSummary(app.db, project.id, range);
  });

  app.get('/projects/:projectId/analytics/timeseries', async (request) => {
    const { project, range, query } = await prepare(request, timeseriesQuery);
    const q = query as z.infer<typeof timeseriesQuery>;
    const span = range.to.getTime() - range.from.getTime();
    const interval = q.interval ?? (span <= 2 * 86_400_000 ? 'hour' : 'day');
    return getTimeseries(app.db, project.id, range, interval);
  });

  app.get('/projects/:projectId/analytics/pages', async (request) => {
    const { project, range, query } = await prepare(request, topQuery);
    return getTopPages(app.db, project.id, range, (query as z.infer<typeof topQuery>).limit);
  });

  app.get('/projects/:projectId/analytics/acquisition', async (request) => {
    const { project, range, query } = await prepare(request, acquisitionQuery);
    const q = query as z.infer<typeof acquisitionQuery>;
    return getAcquisition(app.db, project.id, range, q.by, q.limit);
  });

  app.get('/projects/:projectId/analytics/audience', async (request) => {
    const { project, range, query } = await prepare(request, audienceQuery);
    const q = query as z.infer<typeof audienceQuery>;
    return getAudience(app.db, project.id, range, q.by, q.limit);
  });

  app.get('/projects/:projectId/analytics/events', async (request) => {
    const { project, range, query } = await prepare(request, eventsQuery);
    const q = query as z.infer<typeof eventsQuery>;
    return getTopEvents(app.db, project.id, range, q.limit, q.type);
  });

  app.get('/projects/:projectId/analytics/sessions', async (request) => {
    const { project, range, query } = await prepare(request, listQuery);
    const q = query as z.infer<typeof listQuery>;
    return listSessions(app.db, project.id, range, q.limit, q.cursor ? decodeCursor(q.cursor) : undefined);
  });

  app.get('/projects/:projectId/analytics/sessions/:sessionId', async (request) => {
    const { projectId, sessionId } = parseInput(sessionParams, request.params);
    await getProject(app.db, projectId);
    return getSession(app.db, projectId, sessionId);
  });

  app.get('/projects/:projectId/analytics/visitors', async (request) => {
    const { project, range, query } = await prepare(request, listQuery);
    const q = query as z.infer<typeof listQuery>;
    return listVisitors(app.db, project.id, range, q.limit, q.cursor ? decodeCursor(q.cursor) : undefined);
  });

  app.get('/projects/:projectId/analytics/active', async (request) => {
    const { projectId } = parseInput(projectIdParams, request.params);
    const project = await getProject(app.db, projectId);
    return getActive(app.db, project.id, project.activeWindowSeconds);
  });
}
