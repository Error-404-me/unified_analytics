import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { events, sessions, visitors, type Project } from '../../db/schema/index.js';
import { parseUserAgent } from '../../utils/user-agent.js';
import { checkProperties, hostOf, normalizePath, normalizeReferrer } from './normalize.js';
import { eventSchema, type EventContext } from './schema.js';

/** Events older than this are refused (offline mobile queues rarely need more). */
export const MAX_EVENT_AGE_MS = 7 * 86_400_000;
/** Client clocks may run this far ahead; further-ahead timestamps are clamped to "now". */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

export interface RejectedEvent {
  /** Position of the event in the request's `events` array. */
  index: number;
  eventId: string | null;
  code: string;
  message: string;
}

/** An event that was newly stored, in the shape the live dashboard needs. Never includes properties. */
export interface StoredEvent {
  projectId: string;
  type: string;
  name: string;
  path: string | null;
  occurredAt: string;
  visitorId: string;
  sessionId: string;
}

export interface IngestResult {
  /** Newly stored events. */
  accepted: number;
  /** Events that were already stored (safe retries). Not an error. */
  duplicates: number;
  /** Events refused permanently. Do not retry these. */
  rejected: RejectedEvent[];
  /**
   * The newly stored events, for internal publishing to the live dashboard.
   * The route removes this field: it is not part of the HTTP response.
   */
  stored: StoredEvent[];
}

export interface IngestInput {
  project: Project;
  anonymousId: string;
  context: EventContext | undefined;
  userAgent: string | undefined;
  /** From a trusted CDN/proxy header, or null. The client IP itself is never used or stored. */
  country: string | null;
  origin: string | undefined;
  events: unknown[];
}

interface PreparedEvent {
  index: number;
  eventId: string;
  type: 'page_view' | 'screen_view' | 'click' | 'navigation' | 'app_lifecycle' | 'custom';
  name: string;
  path: string | null;
  occurredAt: Date;
  properties: Record<string, unknown>;
  referrer: string | null;
  referrerDomain: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  isView: boolean;
}

interface SessionState {
  id: string;
  isNew: boolean;
  dirty: boolean;
  startedAt: Date;
  lastActivityAt: Date;
  entryPath: string | null;
  exitPath: string | null;
  referrer: string | null;
  referrerDomain: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  /** Counts of events from THIS request that were actually stored. */
  addedEvents: number;
  addedViews: number;
}

type Prepared = { event: PreparedEvent } | { rejected: RejectedEvent };

function reject(index: number, raw: unknown, code: string, message: string): { rejected: RejectedEvent } {
  const id = typeof raw === 'object' && raw !== null ? (raw as { eventId?: unknown }).eventId : undefined;
  return {
    rejected: {
      index,
      eventId: typeof id === 'string' && id.length <= 64 ? id : null,
      code,
      message,
    },
  };
}

/** Validates and normalizes one raw event. Never throws. */
function prepareEvent(raw: unknown, index: number, project: Project, now: Date, ownHost: string | null): Prepared {
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || '(event)'}: ${issue.message}`)
      .join('; ');
    return reject(index, raw, 'INVALID_EVENT', summary);
  }
  const event = parsed.data;

  let occurred = now.getTime();
  if (event.timestamp !== undefined) {
    const t = Date.parse(event.timestamp);
    if (Number.isNaN(t)) return reject(index, raw, 'INVALID_EVENT', 'timestamp: Not a real date.');
    if (t < now.getTime() - MAX_EVENT_AGE_MS) {
      return reject(index, raw, 'TIMESTAMP_TOO_OLD', 'Events older than 7 days are not accepted.');
    }
    // Small clock drift is kept as-is; a timestamp further in the future is treated as "now".
    occurred = t > now.getTime() + MAX_CLOCK_SKEW_MS ? now.getTime() : t;
  }

  const properties = event.properties ?? {};
  const problem = checkProperties(properties);
  if (problem) return reject(index, raw, problem.code, problem.message);

  const { referrer, domain } = normalizeReferrer(event.referrer, ownHost);
  return {
    event: {
      index,
      eventId: event.eventId,
      type: event.type,
      name: event.name,
      path: event.path?.trim() ? normalizePath(event.path, project.platform) : null,
      occurredAt: new Date(occurred),
      properties,
      referrer,
      referrerDomain: domain,
      utmSource: event.utm?.source?.trim() || null,
      utmMedium: event.utm?.medium?.trim() || null,
      utmCampaign: event.utm?.campaign?.trim() || null,
      isView: event.type === 'page_view' || event.type === 'screen_view',
    },
  };
}

/** Device details: what the SDK says wins; for websites the User-Agent fills the gaps. */
function deviceInfo(project: Project, input: IngestInput) {
  const ua = project.platform === 'website' ? parseUserAgent(input.userAgent) : null;
  const c = input.context;
  return {
    deviceType: c?.deviceType ?? ua?.deviceType ?? null,
    os: c?.os ?? ua?.os ?? null,
    osVersion: c?.osVersion ?? ua?.osVersion ?? null,
    browser: c?.browser ?? ua?.browser ?? null,
    browserVersion: c?.browserVersion ?? ua?.browserVersion ?? null,
    appVersion: c?.appVersion ?? null,
    language: c?.language ?? null,
  };
}

function startSession(ev: PreparedEvent): SessionState {
  return {
    id: randomUUID(),
    isNew: true,
    dirty: true,
    startedAt: ev.occurredAt,
    lastActivityAt: ev.occurredAt,
    entryPath: ev.isView ? ev.path : null,
    exitPath: ev.isView ? ev.path : null,
    referrer: ev.referrer,
    referrerDomain: ev.referrerDomain,
    utmSource: ev.utmSource,
    utmMedium: ev.utmMedium,
    utmCampaign: ev.utmCampaign,
    addedEvents: 0,
    addedViews: 0,
  };
}

function attachToSession(s: SessionState, ev: PreparedEvent): void {
  const t = ev.occurredAt.getTime();
  if (t < s.startedAt.getTime()) {
    // A late-arriving event (e.g. from an offline queue) happened BEFORE this session's
    // first known event, so it becomes the new start of the session.
    s.startedAt = ev.occurredAt;
    if (ev.isView) s.entryPath = ev.path;
    if (ev.referrer || ev.utmSource || ev.utmMedium || ev.utmCampaign) {
      s.referrer = ev.referrer;
      s.referrerDomain = ev.referrerDomain;
      s.utmSource = ev.utmSource;
      s.utmMedium = ev.utmMedium;
      s.utmCampaign = ev.utmCampaign;
    }
  } else if (s.entryPath === null && ev.isView) {
    s.entryPath = ev.path;
  }
  if (t >= s.lastActivityAt.getTime()) {
    s.lastActivityAt = ev.occurredAt;
    if (ev.isView) s.exitPath = ev.path;
  }
  s.dirty = true;
}

/**
 * Stores a batch of events for ONE visitor of ONE project, in a single
 * transaction (all stored, or none if the database fails).
 *
 *  1. Validate and normalize each event; bad ones are rejected individually.
 *  2. Drop duplicates (same event_id inside the batch, or already stored).
 *  3. Find-or-create the visitor.
 *  4. Group events into sessions: an event joins the visitor's session if it
 *     falls within `sessionTimeoutMinutes` of that session's activity; otherwise
 *     it starts a new one.
 *  5. Insert events (idempotently) and update session counters.
 *
 * Concurrency: step 3 is an upsert, which row-locks the visitor until commit. Two
 * simultaneous requests for the same visitor therefore run one after the other, so
 * they cannot both create a session for the same stretch of activity.
 */
export async function ingestEvents(db: Database, input: IngestInput, now = new Date()): Promise<IngestResult> {
  const { project } = input;
  const rejected: RejectedEvent[] = [];
  const prepared: PreparedEvent[] = [];
  const ownHost = hostOf(input.origin);

  input.events.forEach((raw, index) => {
    const result = prepareEvent(raw, index, project, now, ownHost);
    if ('rejected' in result) rejected.push(result.rejected);
    else prepared.push(result.event);
  });

  // Same event_id twice inside one request: keep the first.
  const seen = new Set<string>();
  let duplicates = 0;
  const unique = prepared.filter((ev) => {
    if (seen.has(ev.eventId)) {
      duplicates++;
      return false;
    }
    seen.add(ev.eventId);
    return true;
  });
  if (unique.length === 0) return { accepted: 0, duplicates, rejected, stored: [] };

  unique.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.index - b.index);
  const firstAt = unique[0]!.occurredAt;
  const lastAt = unique[unique.length - 1]!.occurredAt;
  const device = deviceInfo(project, input);
  const gapMs = project.sessionTimeoutMinutes * 60_000;

  const outcome = await db.transaction(async (tx) => {
    const storedAmong = async (candidates: PreparedEvent[]): Promise<Set<string>> => {
      const rows = await tx
        .select({ eventId: events.eventId })
        .from(events)
        .where(and(eq(events.projectId, project.id), inArray(events.eventId, candidates.map((e) => e.eventId))));
      return new Set(rows.map((row) => row.eventId));
    };

    // --- Cheap early exit: a pure retry must not touch visitors at all (no phantom visitors) ---
    const storedBefore = await storedAmong(unique);
    if (storedBefore.size === unique.length) return { accepted: 0, duplicates: storedBefore.size, stored: [] };

    // --- Visitor: find or create, refreshing "last seen" and device details ---
    const [visitor] = await tx
      .insert(visitors)
      .values({
        projectId: project.id,
        anonymousId: input.anonymousId,
        firstSeenAt: firstAt,
        lastSeenAt: lastAt,
        country: input.country,
        ...device,
      })
      .onConflictDoUpdate({
        target: [visitors.projectId, visitors.anonymousId],
        set: {
          firstSeenAt: sql`LEAST(${visitors.firstSeenAt}, excluded.first_seen_at)`,
          lastSeenAt: sql`GREATEST(${visitors.lastSeenAt}, excluded.last_seen_at)`,
          country: sql`COALESCE(excluded.country, ${visitors.country})`,
          deviceType: sql`COALESCE(excluded.device_type, ${visitors.deviceType})`,
          os: sql`COALESCE(excluded.os, ${visitors.os})`,
          osVersion: sql`COALESCE(excluded.os_version, ${visitors.osVersion})`,
          browser: sql`COALESCE(excluded.browser, ${visitors.browser})`,
          browserVersion: sql`COALESCE(excluded.browser_version, ${visitors.browserVersion})`,
          appVersion: sql`COALESCE(excluded.app_version, ${visitors.appVersion})`,
          language: sql`COALESCE(excluded.language, ${visitors.language})`,
        },
      })
      .returning({ id: visitors.id });
    if (!visitor) throw new Error('Failed to upsert visitor');
    const visitorId = visitor.id;

    // --- Events that were already stored (a retry): skip them. Checked again NOW that this
    //     visitor's row is locked, so a concurrent identical request cannot slip through. ---
    const alreadyStored = await storedAmong(unique);
    const fresh = unique.filter((ev) => !alreadyStored.has(ev.eventId));
    if (fresh.length === 0) return { accepted: 0, duplicates: alreadyStored.size, stored: [] };

    // --- Sessions near this batch (the only ones that could match) ---
    const freshFirst = fresh[0]!.occurredAt.getTime();
    const freshLast = fresh[fresh.length - 1]!.occurredAt.getTime();
    const rows = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, project.id),
          eq(sessions.visitorId, visitorId),
          gte(sessions.lastActivityAt, new Date(freshFirst - gapMs)),
          lte(sessions.startedAt, new Date(freshLast + gapMs)),
        ),
      )
      .orderBy(asc(sessions.startedAt));
    const states: SessionState[] = rows.map((row) => ({
      id: row.id,
      isNew: false,
      dirty: false,
      startedAt: row.startedAt,
      lastActivityAt: row.lastActivityAt,
      entryPath: row.entryPath,
      exitPath: row.exitPath,
      referrer: row.referrer,
      referrerDomain: row.referrerDomain,
      utmSource: row.utmSource,
      utmMedium: row.utmMedium,
      utmCampaign: row.utmCampaign,
      addedEvents: 0,
      addedViews: 0,
    }));

    // --- Assign each event (oldest first) to a session, creating sessions as needed ---
    const assignment = new Map<PreparedEvent, SessionState>();
    for (const ev of fresh) {
      const t = ev.occurredAt.getTime();
      let target: SessionState | undefined;
      for (const s of states) {
        const inside = t >= s.startedAt.getTime() - gapMs && t <= s.lastActivityAt.getTime() + gapMs;
        if (inside && (!target || s.startedAt > target.startedAt)) target = s;
      }
      if (target) {
        attachToSession(target, ev);
      } else {
        target = startSession(ev);
        states.push(target);
      }
      assignment.set(ev, target);
    }

    // --- Write: new sessions first (events reference them), then events ---
    const created = states.filter((s) => s.isNew);
    if (created.length > 0) {
      await tx.insert(sessions).values(
        created.map((s) => ({
          id: s.id,
          projectId: project.id,
          visitorId,
          startedAt: s.startedAt,
          lastActivityAt: s.lastActivityAt,
          entryPath: s.entryPath,
          exitPath: s.exitPath,
          referrer: s.referrer,
          referrerDomain: s.referrerDomain,
          utmSource: s.utmSource,
          utmMedium: s.utmMedium,
          utmCampaign: s.utmCampaign,
        })),
      );
    }

    const inserted = await tx
      .insert(events)
      .values(
        fresh.map((ev) => ({
          projectId: project.id,
          sessionId: assignment.get(ev)!.id,
          visitorId,
          eventId: ev.eventId,
          type: ev.type,
          name: ev.name,
          path: ev.path,
          properties: ev.properties,
          occurredAt: ev.occurredAt,
        })),
      )
      // event_id is unique per project. If it already exists (e.g. another visitor reused
      // it), the row is skipped instead of failing the whole batch.
      .onConflictDoNothing({ target: [events.projectId, events.eventId] })
      .returning({ eventId: events.eventId });
    const storedIds = new Set(inserted.map((row) => row.eventId));

    for (const ev of fresh) {
      if (!storedIds.has(ev.eventId)) continue;
      const s = assignment.get(ev)!;
      s.addedEvents++;
      if (ev.isView) s.addedViews++;
    }

    // --- Session bookkeeping ---
    for (const s of states) {
      if (s.isNew && s.addedEvents === 0) {
        // Only possible in a rare race; never leave an empty session behind.
        await tx.delete(sessions).where(eq(sessions.id, s.id));
        continue;
      }
      if (!s.dirty || s.addedEvents === 0) continue;
      await tx
        .update(sessions)
        .set({
          startedAt: s.startedAt,
          lastActivityAt: s.lastActivityAt,
          entryPath: s.entryPath,
          exitPath: s.exitPath,
          referrer: s.referrer,
          referrerDomain: s.referrerDomain,
          utmSource: s.utmSource,
          utmMedium: s.utmMedium,
          utmCampaign: s.utmCampaign,
          eventCount: sql`${sessions.eventCount} + ${s.addedEvents}`,
          pageViewCount: sql`${sessions.pageViewCount} + ${s.addedViews}`,
        })
        .where(eq(sessions.id, s.id));
    }

    const stored: StoredEvent[] = fresh
      .filter((ev) => storedIds.has(ev.eventId))
      .map((ev) => ({
        projectId: project.id,
        type: ev.type,
        name: ev.name,
        path: ev.path ?? null,
        occurredAt: ev.occurredAt.toISOString(),
        visitorId,
        sessionId: assignment.get(ev)!.id,
      }));
    return {
      accepted: storedIds.size,
      duplicates: alreadyStored.size + (fresh.length - storedIds.size),
      stored,
    };
  });

  return { accepted: outcome.accepted, duplicates: duplicates + outcome.duplicates, rejected, stored: outcome.stored };
}
