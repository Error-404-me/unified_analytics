import { sql } from 'drizzle-orm';
import { char, check, index, pgTable, uuid, varchar } from 'drizzle-orm/pg-core';
import { createdAt, timestamptz } from './columns.js';
import { projects } from './projects.js';

/**
 * Tracking keys used by SDKs. The full key is shown to the owner exactly once
 * at creation; only its SHA-256 hash is stored. SHA-256 (rather than Argon2id)
 * is appropriate here because keys are long random values, not human
 * passwords, and every tracking request must verify one quickly.
 *
 * A key authorizes event submission for its own project only.
 */
export const projectApiKeys = pgTable(
  'project_api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Human label, e.g. "production website". */
    name: varchar('name', { length: 100 }).notNull(),
    /** Non-secret leading characters, shown in the dashboard to identify a key. */
    keyPrefix: varchar('key_prefix', { length: 16 }).notNull(),
    /** Lowercase hex SHA-256 of the full key. */
    keyHash: char('key_hash', { length: 64 }).notNull().unique('project_api_keys_hash_uq'),
    createdAt: createdAt(),
    lastUsedAt: timestamptz('last_used_at'),
    expiresAt: timestamptz('expires_at'),
    /** Non-null means revoked. Revoked rows are kept for audit purposes. */
    revokedAt: timestamptz('revoked_at'),
  },
  (table) => [
    check('project_api_keys_hash_format', sql`${table.keyHash} ~ '^[0-9a-f]{64}$'`),
    index('project_api_keys_project_idx').on(table.projectId),
  ],
);

export type ProjectApiKey = typeof projectApiKeys.$inferSelect;
export type NewProjectApiKey = typeof projectApiKeys.$inferInsert;
