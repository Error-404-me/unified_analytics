import { char, index, pgTable, uuid } from 'drizzle-orm/pg-core';
import { createdAt, timestamptz } from './columns.js';
import { users } from './users.js';

/**
 * Refresh tokens for dashboard logins. The browser holds a random token in an
 * HttpOnly cookie; only its SHA-256 hash is stored here.
 *
 * Every refresh ROTATES the token: the old row is marked revoked and a new row
 * is created in the same `family_id`. If a revoked token is presented again
 * (a sign it may have been stolen), the whole family is revoked.
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** One family per login. Rotation keeps the family; theft detection kills it. */
    familyId: uuid('family_id').notNull(),
    /** Lowercase hex SHA-256 of the token. The token itself is never stored. */
    tokenHash: char('token_hash', { length: 64 }).notNull().unique('refresh_tokens_hash_uq'),
    createdAt: createdAt(),
    expiresAt: timestamptz('expires_at').notNull(),
    revokedAt: timestamptz('revoked_at'),
  },
  (table) => [
    index('refresh_tokens_user_idx').on(table.userId),
    index('refresh_tokens_family_idx').on(table.familyId),
    index('refresh_tokens_expires_idx').on(table.expiresAt),
  ],
);

export type RefreshToken = typeof refreshTokens.$inferSelect;
