import { sql } from 'drizzle-orm';
import {
  char,
  check,
  index,
  pgTable,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { projects } from './projects.js';
import { createdAt, timestamptz } from './columns.js';

/**
 * Anonymous visitor identities, scoped to one project. The same person using
 * two of your apps is two separate visitors by design (no cross-site tracking).
 * No names, emails, or IP addresses are stored here.
 */
export const visitors = pgTable(
  'visitors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Random ID generated and stored by the SDK on the device/browser. */
    anonymousId: varchar('anonymous_id', { length: 64 }).notNull(),
    firstSeenAt: timestamptz('first_seen_at').notNull().defaultNow(),
    lastSeenAt: timestamptz('last_seen_at').notNull().defaultNow(),
    deviceType: varchar('device_type', { length: 32 }),
    os: varchar('os', { length: 64 }),
    osVersion: varchar('os_version', { length: 32 }),
    browser: varchar('browser', { length: 64 }),
    browserVersion: varchar('browser_version', { length: 32 }),
    appVersion: varchar('app_version', { length: 32 }),
    language: varchar('language', { length: 35 }),
    /** ISO 3166-1 alpha-2 country code, e.g. "PH". Approximate, derived server-side. */
    country: char('country', { length: 2 }),
    createdAt: createdAt(),
  },
  (table) => [
    // One visitor row per (project, anonymous id): this makes "find or create" safe.
    unique('visitors_project_anon_uq').on(table.projectId, table.anonymousId),
    // Redundant as a uniqueness rule (id is already unique) but REQUIRED as the
    // target of composite foreign keys from sessions. See sessions.ts.
    unique('visitors_project_id_uq').on(table.projectId, table.id),
    check('visitors_country_format', sql`${table.country} IS NULL OR ${table.country} ~ '^[A-Z]{2}$'`),
    check('visitors_last_seen_after_first', sql`${table.lastSeenAt} >= ${table.firstSeenAt}`),
    index('visitors_project_first_seen_idx').on(table.projectId, table.firstSeenAt),
    index('visitors_project_last_seen_idx').on(table.projectId, table.lastSeenAt),
  ],
);

export type Visitor = typeof visitors.$inferSelect;
export type NewVisitor = typeof visitors.$inferInsert;
