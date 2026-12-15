import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { badRequest, notFound } from '../../utils/errors.js';
import type { ResolvedRange } from './range.js';

/**
 * Read-only analytics queries. Every query is scoped by project_id and a
 * half-open time range [from, to), and uses the indexes defined on
 * events/sessions/visitors. Values reach SQL only as bound parameters; the few
 * column or interval names that are interpolated come from fixed lookup tables.
 *
 * Which table answers which question:
 *   - events   : page views, event counts, top pages, top events (by occurred_at)
 *   - sessions : sessions, visitors, duration, bounce, acquisition (by started_at)
 *   - visitors : new visitors, device/country mix, who is active now
 */

const iso = (date: Date) => date.toISOString();
const VIEW_TYPES = sql`('page_view', 'screen_view')`;

async function rows<T>(db: Database, query: SQL): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

// ---------------------------------------------------------------- summary

export interface PeriodMetrics {
  visitors: number;
  newVisitors: number;
  sessions: number;
  pageViews: number;
  events: number;
  avgSessionSeconds: number;
  /** Share of sessions with at most one event, 0-1; null when there are no sessions. */
  bounceRate: number | null;
}

async function periodMetrics(db: Database, projectId: string, from: Date, to: Date): Promise<PeriodMetrics> {
  const [row] = await rows<{
    visitors: number; new_visitors: number; sessions: number; bounced: number; avg_seconds: number;
    page_views: number; events: number;
  }>(
    db,
    sql`
    WITH s AS (
      SELECT visitor_id, event_count, extract(epoch FROM (last_activity_at - started_at)) AS seconds
      FROM sessions
      WHERE project_id = ${projectId} AND started_at >= ${iso(from)}::timestamptz AND started_at < ${iso(to)}::timestamptz
    ), e AS (
      SELECT count(*)::int AS events,
             (count(*) FILTER (WHERE type IN ${VIEW_TYPES}))::int AS page_views
      FROM events
      WHERE project_id = ${projectId} AND occurred_at >= ${iso(from)}::timestamptz AND occurred_at < ${iso(to)}::timestamptz
    )
    SELECT
      (SELECT count(DISTINCT visitor_id) FROM s)::int AS visitors,
      (SELECT count(*) FROM s)::int AS sessions,
      (SELECT count(*) FROM s WHERE event_count <= 1)::int AS bounced,
      COALESCE((SELECT avg(seconds) FROM s), 0)::float8 AS avg_seconds,
      (SELECT count(*) FROM visitors WHERE project_id = ${projectId}
         AND first_seen_at >= ${iso(from)}::timestamptz AND first_seen_at < ${iso(to)}::timestamptz)::int AS new_visitors,
      (SELECT events FROM e) AS events,
      (SELECT page_views FROM e) AS page_views`,
  );
  const r = row!;
  return {
    visitors: r.visitors,
    newVisitors: r.new_visitors,
    sessions: r.sessions,
    pageViews: r.page_views,
    events: r.events,
    avgSessionSeconds: Math.round(r.avg_seconds * 10) / 10,
    bounceRate: r.sessions === 0 ? null : Math.round((r.bounced / r.sessions) * 10_000) / 10_000,
  };
}

export async function getSummary(db: Database, projectId: string, range: ResolvedRange) {
  const [current, previous] = await Promise.all([
    periodMetrics(db, projectId, range.from, range.to),
    periodMetrics(db, projectId, range.previous.from, range.previous.to),
  ]);
  return {
    range: { from: iso(range.from), to: iso(range.to), tz: range.tz },
    previousRange: { from: iso(range.previous.from), to: iso(range.previous.to) },
    current,
    previous,
  };
}

// ------------------------------------------------------------- time series

export type Interval = 'hour' | 'day';
const MAX_BUCKETS = 1000;

export async function getTimeseries(db: Database, projectId: string, range: ResolvedRange, interval: Interval) {
  const span = range.to.getTime() - range.from.getTime();
  const bucketMs = interval === 'hour' ? 3_600_000 : 86_400_000;
  if (Math.ceil(span / bucketMs) + 1 > MAX_BUCKETS) {
    throw badRequest(`That range has more than ${MAX_BUCKETS} ${interval} buckets. Use a shorter range or interval=day.`);
  }
  const step = interval === 'hour' ? '1 hour' : '1 day';
  const f = iso(range.from);
  const t = iso(range.to);
  const data = await rows<{
    local: string; start: string; visitors: number; sessions: number; page_views: number; events: number;
  }>(
    db,
    sql`
    WITH b AS (
      SELECT generate_series(
        date_trunc(${interval}::text, ${f}::timestamptz AT TIME ZONE ${range.tz}::text),
        date_trunc(${interval}::text, (${t}::timestamptz - interval '1 microsecond') AT TIME ZONE ${range.tz}::text),
        ${step}::interval) AS local_start
    ), ev AS (
      SELECT date_trunc(${interval}::text, occurred_at AT TIME ZONE ${range.tz}::text) AS lb,
             count(*)::int AS events,
             (count(*) FILTER (WHERE type IN ${VIEW_TYPES}))::int AS page_views
      FROM events
      WHERE project_id = ${projectId} AND occurred_at >= ${f}::timestamptz AND occurred_at < ${t}::timestamptz
      GROUP BY 1
    ), se AS (
      SELECT date_trunc(${interval}::text, started_at AT TIME ZONE ${range.tz}::text) AS lb,
             count(*)::int AS sessions, count(DISTINCT visitor_id)::int AS visitors
      FROM sessions
      WHERE project_id = ${projectId} AND started_at >= ${f}::timestamptz AND started_at < ${t}::timestamptz
      GROUP BY 1
    )
    SELECT to_char(b.local_start, 'YYYY-MM-DD"T"HH24:MI:SS') AS local,
           to_char((b.local_start AT TIME ZONE ${range.tz}::text) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS start,
           COALESCE(se.visitors, 0) AS visitors, COALESCE(se.sessions, 0) AS sessions,
           COALESCE(ev.page_views, 0) AS page_views, COALESCE(ev.events, 0) AS events
    FROM b LEFT JOIN ev ON ev.lb = b.local_start LEFT JOIN se ON se.lb = b.local_start
    ORDER BY b.local_start`,
  );
  return {
    range: { from: f, to: t, tz: range.tz },
    interval,
    /** `visitors` is distinct per bucket, so buckets must not be added together to get the total. */
    points: data.map((r) => ({
      start: r.start,
      local: r.local,
      visitors: r.visitors,
      sessions: r.sessions,
      pageViews: r.page_views,
      events: r.events,
    })),
  };
}

// -------------------------------------------------------------------- pages

export async function getTopPages(db: Database, projectId: string, range: ResolvedRange, limit: number) {
  const f = iso(range.from);
  const t = iso(range.to);
  const data = await rows<{ path: string; views: number; visitors: number; entries: number; exits: number }>(
    db,
    sql`
    WITH v AS (
      SELECT path, count(*)::int AS views, count(DISTINCT visitor_id)::int AS visitors
      FROM events
      WHERE project_id = ${projectId} AND type IN ${VIEW_TYPES} AND path IS NOT NULL
        AND occurred_at >= ${f}::timestamptz AND occurred_at < ${t}::timestamptz
      GROUP BY path
    ), en AS (
      SELECT entry_path AS path, count(*)::int AS entries FROM sessions
      WHERE project_id = ${projectId} AND entry_path IS NOT NULL
        AND started_at >= ${f}::timestamptz AND started_at < ${t}::timestamptz
      GROUP BY entry_path
    ), ex AS (
      SELECT exit_path AS path, count(*)::int AS exits FROM sessions
      WHERE project_id = ${projectId} AND exit_path IS NOT NULL
        AND started_at >= ${f}::timestamptz AND started_at < ${t}::timestamptz
      GROUP BY exit_path
    )
    SELECT v.path, v.views, v.visitors, COALESCE(en.entries, 0)::int AS entries, COALESCE(ex.exits, 0)::int AS exits
    FROM v LEFT JOIN en ON en.path = v.path LEFT JOIN ex ON ex.path = v.path
    ORDER BY v.views DESC, v.path ASC
    LIMIT ${limit}`,
  );
  return { range: { from: f, to: t }, pages: data };
}

// ------------------------------------------------- acquisition and audience

const ACQUISITION_COLUMNS = {
  referrer: 'referrer_domain',
  utm_source: 'utm_source',
  utm_medium: 'utm_medium',
  utm_campaign: 'utm_campaign',
} as const;
export type AcquisitionBy = keyof typeof ACQUISITION_COLUMNS;

/** Where sessions came from. `value: null` means direct / not set. */
export async function getAcquisition(db: Database, projectId: string, range: ResolvedRange, by: AcquisitionBy, limit: number) {
  const column = sql.raw(ACQUISITION_COLUMNS[by]);
  const f = iso(range.from);
  const t = iso(range.to);
  const data = await rows<{ value: string | null; sessions: number; visitors: number }>(
    db,
    sql`
    SELECT ${column} AS value, count(*)::int AS sessions, count(DISTINCT visitor_id)::int AS visitors
    FROM sessions
    WHERE project_id = ${projectId} AND started_at >= ${f}::timestamptz AND started_at < ${t}::timestamptz
    GROUP BY ${column}
    ORDER BY sessions DESC, value ASC NULLS LAST
    LIMIT ${limit}`,
  );
  return { range: { from: f, to: t }, by, items: data };
}

const AUDIENCE_COLUMNS = {
  device_type: 'device_type',
  os: 'os',
  browser: 'browser',
  country: 'country',
  language: 'language',
  app_version: 'app_version',
} as const;
export type AudienceBy = keyof typeof AUDIENCE_COLUMNS;

/**
 * Visitors active in the range, grouped by a device or location attribute.
 * Attributes are stored per visitor, so they show the visitor's latest known value.
 */
export async function getAudience(db: Database, projectId: string, range: ResolvedRange, by: AudienceBy, limit: number) {
  const column = sql.raw(`v.${AUDIENCE_COLUMNS[by]}`);
  const f = iso(range.from);
  const t = iso(range.to);
  const data = await rows<{ value: string | null; visitors: number }>(
    db,
    sql`
    SELECT ${column}::text AS value, count(DISTINCT s.visitor_id)::int AS visitors
    FROM sessions s
    JOIN visitors v ON v.project_id = s.project_id AND v.id = s.visitor_id
    WHERE s.project_id = ${projectId} AND s.started_at >= ${f}::timestamptz AND s.started_at < ${t}::timestamptz
    GROUP BY ${column}
    ORDER BY visitors DESC, value ASC NULLS LAST
    LIMIT ${limit}`,
  );
  return { range: { from: f, to: t }, by, items: data };
}

// ------------------------------------------------------------------- events

export async function getTopEvents(
  db: Database, projectId: string, range: ResolvedRange, limit: number, type?: string,
) {
  const f = iso(range.from);
  const t = iso(range.to);
  const typeFilter = type ? sql`AND type::text = ${type}` : sql``;
  const data = await rows<{ name: string; type: string; count: number; visitors: number }>(
    db,
    sql`
    SELECT name, type::text AS type, count(*)::int AS count, count(DISTINCT visitor_id)::int AS visitors
    FROM events
    WHERE project_id = ${projectId} AND occurred_at >= ${f}::timestamptz AND occurred_at < ${t}::timestamptz ${typeFilter}
    GROUP BY name, type
    ORDER BY count DESC, name ASC
    LIMIT ${limit}`,
  );
  return { range: { from: f, to: t }, events: data };
}

// ----------------------------------------------------- lists with cursors

export interface Cursor { t: string; id: string }
export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
export function decodeCursor(value: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (
      typeof parsed.t === 'string' && typeof parsed.id === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/.test(parsed.t) &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.id)
    ) return { t: parsed.t, id: parsed.id };
  } catch {
    /* fall through */
  }
  throw badRequest('Invalid cursor.');
}

const MICRO_ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

export async function listSessions(
  db: Database, projectId: string, range: ResolvedRange, limit: number, cursor?: Cursor,
) {
  const f = iso(range.from);
  const t = iso(range.to);
  const after = cursor ? sql`AND (s.started_at, s.id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)` : sql``;
  const data = await rows<{
    id: string; visitor_id: string; started_at: string; cursor_ts: string; last_activity_at: string;
    duration_seconds: number; entry_path: string | null; exit_path: string | null; referrer_domain: string | null;
    utm_source: string | null; page_view_count: number; event_count: number;
    device_type: string | null; os: string | null; browser: string | null; country: string | null;
  }>(
    db,
    sql`
    SELECT s.id, s.visitor_id,
           to_char(s.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
           to_char(s.started_at AT TIME ZONE 'UTC', ${sql.raw(MICRO_ISO)}) AS cursor_ts,
           to_char(s.last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_activity_at,
           extract(epoch FROM (s.last_activity_at - s.started_at))::float8 AS duration_seconds,
           s.entry_path, s.exit_path, s.referrer_domain, s.utm_source, s.page_view_count, s.event_count,
           v.device_type, v.os, v.browser, v.country
    FROM sessions s
    JOIN visitors v ON v.project_id = s.project_id AND v.id = s.visitor_id
    WHERE s.project_id = ${projectId} AND s.started_at >= ${f}::timestamptz AND s.started_at < ${t}::timestamptz ${after}
    ORDER BY s.started_at DESC, s.id DESC
    LIMIT ${limit + 1}`,
  );
  const page = data.slice(0, limit);
  const last = page[page.length - 1];
  return {
    sessions: page.map((r) => ({
      id: r.id,
      visitorId: r.visitor_id,
      startedAt: r.started_at,
      lastActivityAt: r.last_activity_at,
      durationSeconds: r.duration_seconds,
      entryPath: r.entry_path,
      exitPath: r.exit_path,
      referrerDomain: r.referrer_domain,
      utmSource: r.utm_source,
      pageViewCount: r.page_view_count,
      eventCount: r.event_count,
      deviceType: r.device_type,
      os: r.os,
      browser: r.browser,
      country: r.country,
    })),
    nextCursor: data.length > limit && last ? encodeCursor({ t: last.cursor_ts, id: last.id }) : null,
  };
}

const MAX_SESSION_EVENTS = 1000;

export async function getSession(db: Database, projectId: string, sessionId: string) {
  const [session] = await rows<{
    id: string; visitor_id: string; started_at: string; last_activity_at: string; entry_path: string | null;
    exit_path: string | null; referrer: string | null; utm_source: string | null; utm_medium: string | null;
    utm_campaign: string | null; page_view_count: number; event_count: number;
  }>(
    db,
    sql`
    SELECT id, visitor_id,
           to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
           to_char(last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_activity_at,
           entry_path, exit_path, referrer, utm_source, utm_medium, utm_campaign, page_view_count, event_count
    FROM sessions WHERE project_id = ${projectId} AND id = ${sessionId}`,
  );
  if (!session) throw notFound('Session not found.');
  const events = await rows<{ id: string; type: string; name: string; path: string | null; properties: unknown; occurred_at: string }>(
    db,
    sql`
    SELECT id, type::text AS type, name, path, properties,
           to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at
    FROM events WHERE project_id = ${projectId} AND session_id = ${sessionId}
    ORDER BY events.occurred_at ASC, id ASC
    LIMIT ${MAX_SESSION_EVENTS}`,
  );
  return {
    session: {
      id: session.id,
      visitorId: session.visitor_id,
      startedAt: session.started_at,
      lastActivityAt: session.last_activity_at,
      entryPath: session.entry_path,
      exitPath: session.exit_path,
      referrer: session.referrer,
      utmSource: session.utm_source,
      utmMedium: session.utm_medium,
      utmCampaign: session.utm_campaign,
      pageViewCount: session.page_view_count,
      eventCount: session.event_count,
    },
    events: events.map((e) => ({ id: e.id, type: e.type, name: e.name, path: e.path, properties: e.properties, occurredAt: e.occurred_at })),
    truncated: session.event_count > MAX_SESSION_EVENTS,
  };
}

export async function listVisitors(
  db: Database, projectId: string, range: ResolvedRange, limit: number, cursor?: Cursor,
) {
  const f = iso(range.from);
  const t = iso(range.to);
  const after = cursor ? sql`AND (v.last_seen_at, v.id) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)` : sql``;
  const data = await rows<{
    id: string; first_seen_at: string; last_seen_at: string; cursor_ts: string; device_type: string | null;
    os: string | null; browser: string | null; country: string | null; language: string | null;
    app_version: string | null; sessions: number; events: number;
  }>(
    db,
    sql`
    WITH page AS (
      SELECT v.* FROM visitors v
      WHERE v.project_id = ${projectId} AND v.last_seen_at >= ${f}::timestamptz AND v.last_seen_at < ${t}::timestamptz ${after}
      ORDER BY v.last_seen_at DESC, v.id DESC
      LIMIT ${limit + 1}
    )
    SELECT v.id,
           to_char(v.first_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_seen_at,
           to_char(v.last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen_at,
           to_char(v.last_seen_at AT TIME ZONE 'UTC', ${sql.raw(MICRO_ISO)}) AS cursor_ts,
           v.device_type, v.os, v.browser, v.country, v.language, v.app_version,
           c.sessions, c.events
    FROM page v
    -- Totals are computed only for the rows of this page, using the denormalized session counters.
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS sessions, COALESCE(sum(s.event_count), 0)::int AS events
      FROM sessions s WHERE s.project_id = v.project_id AND s.visitor_id = v.id
    ) c
    ORDER BY v.last_seen_at DESC, v.id DESC`,
  );
  const page = data.slice(0, limit);
  const last = page[page.length - 1];
  return {
    visitors: page.map((r) => ({
      id: r.id,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
      deviceType: r.device_type,
      os: r.os,
      browser: r.browser,
      country: r.country,
      language: r.language,
      appVersion: r.app_version,
      sessionCount: r.sessions,
      eventCount: r.events,
    })),
    nextCursor: data.length > limit && last ? encodeCursor({ t: last.cursor_ts, id: last.id }) : null,
  };
}

// ------------------------------------------------------------ active / all

/** Visitors seen within the project's active window, plus what they are looking at. */
export async function getActive(db: Database, projectId: string, windowSeconds: number) {
  const [count] = await rows<{ active: number }>(
    db,
    sql`SELECT count(*)::int AS active FROM visitors
        WHERE project_id = ${projectId} AND last_seen_at >= now() - make_interval(secs => ${windowSeconds})`,
  );
  const pages = await rows<{ path: string; visitors: number }>(
    db,
    sql`SELECT path, count(DISTINCT visitor_id)::int AS visitors FROM events
        WHERE project_id = ${projectId} AND type IN ${VIEW_TYPES} AND path IS NOT NULL
          AND occurred_at >= now() - make_interval(secs => ${windowSeconds})
        GROUP BY path ORDER BY visitors DESC, path ASC LIMIT 10`,
  );
  return { windowSeconds, activeVisitors: count!.active, pages };
}

/** One row per non-archived project, for the dashboard home page. */
export async function getOverview(db: Database, range: ResolvedRange) {
  const f = iso(range.from);
  const t = iso(range.to);
  const data = await rows<{
    id: string; name: string; slug: string; platform: string; status: string;
    visitors: number; sessions: number; page_views: number; events: number; active: number;
  }>(
    db,
    sql`
    SELECT p.id, p.name, p.slug, p.platform::text AS platform, p.status::text AS status,
           COALESCE(s.visitors, 0) AS visitors, COALESCE(s.sessions, 0) AS sessions,
           COALESCE(e.page_views, 0) AS page_views, COALESCE(e.events, 0) AS events,
           COALESCE(a.active, 0) AS active
    FROM projects p
    LEFT JOIN (
      SELECT project_id, count(*)::int AS sessions, count(DISTINCT visitor_id)::int AS visitors
      FROM sessions WHERE started_at >= ${f}::timestamptz AND started_at < ${t}::timestamptz GROUP BY project_id
    ) s ON s.project_id = p.id
    LEFT JOIN (
      SELECT project_id, count(*)::int AS events, (count(*) FILTER (WHERE type IN ${VIEW_TYPES}))::int AS page_views
      FROM events WHERE occurred_at >= ${f}::timestamptz AND occurred_at < ${t}::timestamptz GROUP BY project_id
    ) e ON e.project_id = p.id
    LEFT JOIN (
      SELECT v.project_id, count(*)::int AS active
      FROM visitors v JOIN projects pp ON pp.id = v.project_id
      WHERE v.last_seen_at >= now() - make_interval(secs => pp.active_window_seconds)
      GROUP BY v.project_id
    ) a ON a.project_id = p.id
    WHERE p.status <> 'archived'
    ORDER BY p.name ASC`,
  );
  return {
    range: { from: f, to: t },
    projects: data.map((r) => ({
      id: r.id, name: r.name, slug: r.slug, platform: r.platform, status: r.status,
      visitors: r.visitors, sessions: r.sessions, pageViews: r.page_views, events: r.events, activeVisitors: r.active,
    })),
  };
}
