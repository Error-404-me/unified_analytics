import { sql } from 'drizzle-orm';
import { pgTable, text, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { createdAt, timestamptz, updatedAt } from './columns.js';

/**
 * Dashboard accounts. Phase 2 adds login; for now the table only exists so the
 * schema (and later foreign keys) are stable.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: varchar('email', { length: 320 }).notNull(),
    /** Argon2id hash (includes its own salt and parameters). Never a raw password. */
    passwordHash: text('password_hash').notNull(),
    displayName: varchar('display_name', { length: 100 }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    lastLoginAt: timestamptz('last_login_at'),
  },
  (table) => [
    // Case-insensitive uniqueness: "Me@x.com" and "me@x.com" are the same account.
    uniqueIndex('users_email_lower_uq').on(sql`lower(${table.email})`),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
