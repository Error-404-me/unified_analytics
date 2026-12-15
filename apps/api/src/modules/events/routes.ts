import type { FastifyInstance } from 'fastify';
import { parseInput, unauthorized } from '../../utils/errors.js';
import { countryFromHeaders } from './normalize.js';
import { collectEnvelopeSchema } from './schema.js';
import { ingestEvents } from './service.js';

/**
 * Event collection, mounted at /v1. Authenticated ONLY by a project tracking key
 * (`x-api-key`): the key decides which project the data belongs to, so a client
 * can never write into another project, and the key grants no read access.
 */
export async function eventRoutes(app: FastifyInstance): Promise<void> {
  const limit = {
    config: { rateLimit: { max: app.config.COLLECT_RATE_LIMIT_MAX, timeWindow: app.config.RATE_LIMIT_WINDOW } },
  };

  /**
   * POST /v1/collect
   *
   * Body: { anonymousId, context?, events: [ { eventId, type, name, path?, timestamp?, referrer?, utm?, properties? } ] }
   * 202:  { accepted, duplicates, rejected: [ { index, eventId, code, message } ] }
   *
   * 4xx (except 429) means the request itself is wrong: fix it, do not retry.
   * 429 and 5xx are temporary: retry the SAME events (same eventIds); duplicates are ignored.
   */
  app.post('/collect', { ...limit, onRequest: app.authenticateTracking }, async (request, reply) => {
    const tracking = request.tracking;
    if (!tracking) throw unauthorized('Invalid API key.', 'INVALID_API_KEY');

    const body = parseInput(collectEnvelopeSchema, request.body);
    const { stored, ...result } = await ingestEvents(app.db, {
      project: tracking.project,
      anonymousId: body.anonymousId,
      context: body.context,
      userAgent: request.headers['user-agent'],
      country: countryFromHeaders(request.headers, app.config.TRUST_PROXY),
      origin: request.headers.origin,
      events: body.events,
    });

    // The transaction has committed, so what we announce is really stored. A failure to
    // notify watchers must never turn a successful collection into an error.
    try {
      app.realtime.publish(tracking.project.id, stored);
    } catch (error) {
      request.log.warn({ err: error }, 'realtime publish failed');
    }

    reply.header('Cache-Control', 'no-store');
    return reply.code(202).send(result);
  });
}
