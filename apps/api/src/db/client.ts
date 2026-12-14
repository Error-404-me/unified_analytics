import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Env } from '../config/env.js';
import * as schema from './schema/index.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseHandle {
  /** Drizzle query builder bound to the schema. */
  db: Database;
  /** The underlying connection pool (used for health stats and shutdown). */
  pool: pg.Pool;
}

/**
 * Creates the PostgreSQL connection pool and the Drizzle client.
 *
 * A pool keeps a handful of open connections and lends them to queries, which
 * is far faster than opening a new connection per request.
 */
export function createDatabase(
  env: Pick<Env, 'DATABASE_URL' | 'DB_POOL_MAX' | 'DB_SSL'>,
  onPoolError?: (error: Error) => void,
): DatabaseHandle {
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: env.DB_POOL_MAX,
    // Verify the server certificate when talking to managed/cloud PostgreSQL.
    ssl: env.DB_SSL ? { rejectUnauthorized: true } : undefined,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // Cancel runaway queries instead of letting them hold a connection forever.
    statement_timeout: 15_000,
    // Force every session to UTC so timestamps behave identically everywhere.
    options: '-c timezone=UTC',
    application_name: 'unified-analytics-api',
  });

  // Without this listener, an error on an idle connection (for example the
  // database restarting) would crash the whole process.
  pool.on('error', (error) => onPoolError?.(error));

  const db = drizzle({ client: pool, schema });
  return { db, pool };
}
