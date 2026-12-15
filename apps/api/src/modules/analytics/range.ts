import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import { badRequest } from '../../utils/errors.js';

const DAY = 86_400_000;
export const RANGE_PRESETS = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY, '365d': 365 * DAY } as const;
export const MAX_RANGE_MS = 366 * DAY;

function isIanaZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Query parameters shared by every analytics endpoint. */
export const rangeQuerySchema = z.object({
  /** A preset ending now. Ignored if `from` is given. Default 7d. */
  range: z.enum(['24h', '7d', '30d', '90d', '365d']).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  /** IANA time zone used to cut days and hours, e.g. "Asia/Manila". Default UTC. */
  tz: z.string().max(64).refine(isIanaZone, 'Must be an IANA time zone such as "Asia/Manila".').default('UTC'),
});
export type RangeQuery = z.infer<typeof rangeQuerySchema>;

export interface ResolvedRange {
  from: Date;
  to: Date;
  /** The equally long period immediately before `from`, for comparisons. */
  previous: { from: Date; to: Date };
  tz: string;
}

/** Turns query parameters into a validated half-open range [from, to). */
export function resolveRange(query: RangeQuery, now: Date = new Date()): ResolvedRange {
  let from: Date;
  let to: Date;
  if (query.from || query.to) {
    if (query.range) throw badRequest('Use either "range" or "from"/"to", not both.');
    if (!query.from) throw badRequest('"to" needs a matching "from".');
    from = new Date(query.from);
    to = query.to ? new Date(query.to) : now;
  } else {
    to = now;
    from = new Date(now.getTime() - RANGE_PRESETS[query.range ?? '7d']);
  }
  const span = to.getTime() - from.getTime();
  if (!(span > 0)) throw badRequest('"from" must be earlier than "to".');
  if (span > MAX_RANGE_MS) throw badRequest('The time range can be at most 366 days.');
  return { from, to, previous: { from: new Date(from.getTime() - span), to: from }, tz: query.tz };
}

const knownZones = new Set<string>(['UTC']);

/** Zones Node accepts but PostgreSQL does not must be a 400, not a 500. */
export async function assertPgTimeZone(db: Database, tz: string): Promise<void> {
  if (knownZones.has(tz)) return;
  const result = await db.execute(sql`SELECT 1 AS ok FROM pg_timezone_names WHERE name = ${tz}`);
  if (result.rows.length === 0) throw badRequest(`Unsupported time zone "${tz}".`);
  knownZones.add(tz);
}
