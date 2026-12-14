import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  text,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { createdAt, timestamptz, updatedAt } from './columns.js';
import { projectPlatform, projectStatus } from './enums.js';
import { users } from './users.js';

/**
 * One row per monitored application. `projects.id` is the "project ID" that
 * SDKs send along with their tracking API key.
 */
export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 100 }).notNull(),
    /** URL-friendly unique handle, e.g. "my-portfolio". */
    slug: varchar('slug', { length: 63 }).notNull().unique('projects_slug_uq'),
    platform: projectPlatform('platform').notNull(),
    status: projectStatus('status').notNull().default('active'),
    /**
     * Browser origins (e.g. "https://example.com") allowed to send events for
     * a website project. Mobile apps send no Origin header, so this is empty.
     */
    allowedOrigins: text('allowed_origins').array().notNull().default(sql`'{}'::text[]`),
    /** Inactivity gap after which a new session starts. */
    sessionTimeoutMinutes: integer('session_timeout_minutes').notNull().default(30),
    /** A visitor counts as "active" if their last event is within this window. */
    activeWindowSeconds: integer('active_window_seconds').notNull().default(300),
    /** Optional audit link. SET NULL so deleting a user never deletes analytics data. */
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: timestamptz('archived_at'),
  },
  (table) => [
    check(
      'projects_slug_format',
      sql`${table.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`,
    ),
    check(
      'projects_session_timeout_range',
      sql`${table.sessionTimeoutMinutes} BETWEEN 1 AND 1440`,
    ),
    check(
      'projects_active_window_range',
      sql`${table.activeWindowSeconds} BETWEEN 10 AND 3600`,
    ),
    index('projects_status_idx').on(table.status),
  ],
);

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
