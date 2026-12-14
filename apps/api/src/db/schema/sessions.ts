import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { createdAt, timestamptz } from './columns.js';
import { projects } from './projects.js';
import { visitors } from './visitors.js';

/**
 * A burst of activity by one visitor, ended by inactivity (project setting
 * `session_timeout_minutes`). Duration = last_activity_at - started_at.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    visitorId: uuid('visitor_id').notNull(),
    startedAt: timestamptz('started_at').notNull(),
    lastActivityAt: timestamptz('last_activity_at').notNull(),
    /** Set when the session is explicitly closed (e.g. app backgrounded). Usually NULL. */
    endedAt: timestamptz('ended_at'),
    entryPath: text('entry_path'),
    exitPath: text('exit_path'),
    referrer: text('referrer'),
    referrerDomain: varchar('referrer_domain', { length: 255 }),
    utmSource: varchar('utm_source', { length: 255 }),
    utmMedium: varchar('utm_medium', { length: 255 }),
    utmCampaign: varchar('utm_campaign', { length: 255 }),
    /** Denormalized counters so dashboards avoid counting millions of events. */
    pageViewCount: integer('page_view_count').notNull().default(0),
    eventCount: integer('event_count').notNull().default(0),
    createdAt: createdAt(),
  },
  (table) => [
    // Composite FK: a session's visitor MUST belong to the same project.
    // (project_id, visitor_id) must match an existing (project_id, id) in visitors.
    foreignKey({
      name: 'sessions_visitor_same_project_fk',
      columns: [table.projectId, table.visitorId],
      foreignColumns: [visitors.projectId, visitors.id],
    }).onDelete('cascade'),
    // Target of the composite FK from events (project + visitor + session agree).
    unique('sessions_project_visitor_id_uq').on(table.projectId, table.visitorId, table.id),
    check('sessions_activity_after_start', sql`${table.lastActivityAt} >= ${table.startedAt}`),
    check('sessions_counts_non_negative', sql`${table.pageViewCount} >= 0 AND ${table.eventCount} >= 0`),
    index('sessions_project_started_idx').on(table.projectId, table.startedAt),
    index('sessions_project_last_activity_idx').on(table.projectId, table.lastActivityAt),
    // Finds a visitor's most recent session quickly when deciding "continue or start new".
    index('sessions_visitor_recent_idx').on(table.projectId, table.visitorId, table.lastActivityAt.desc()),
  ],
);

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
