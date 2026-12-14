import { timestamp } from 'drizzle-orm/pg-core';

/**
 * All timestamps are `timestamptz` (timestamp WITH time zone). PostgreSQL stores
 * these internally as UTC instants; the API also forces every connection to
 * `timezone=UTC`, so values are read and written consistently in UTC.
 */
export const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true, mode: 'date' });

export const createdAt = () => timestamptz('created_at').notNull().defaultNow();
export const updatedAt = () => timestamptz('updated_at').notNull().defaultNow();
