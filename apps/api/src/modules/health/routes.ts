import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { EXPECTED_TABLES } from '../../db/schema/index.js';

const SERVICE_NAME = 'unified-analytics-api';

interface DbInfoRow extends Record<string, unknown> {
  version: string;
  server_time_utc: string;
  timezone: string;
  database: string;
  current_user: string;
}

interface TablesRow extends Record<string, unknown> {
  table_name: string;
}

interface MigrationsRow extends Record<string, unknown> {
  applied: number;
}

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  /**
   * GET /health: liveness. Answers "is the API process running?".
   * Does NOT touch the database, so it stays fast and never fails because of it.
   */
  app.get('/health', async () => ({
    status: 'ok',
    service: SERVICE_NAME,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  }));

  /**
   * GET /health/db: readiness. Answers "can the API reach PostgreSQL, and has
   * the schema been migrated?".
   *
   *  - 200 status "ok":       connected and all expected tables exist
   *  - 200 status "degraded": connected, but migrations have not been applied
   *  - 503 status "error":    cannot reach / query the database
   *
   * Error details are logged, never returned to the caller.
   */
  app.get('/health/db', async (request, reply) => {
    const startedAt = performance.now();
    try {
      const info = await app.db.execute<DbInfoRow>(sql`
        SELECT
          version() AS version,
          to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS server_time_utc,
          current_setting('TimeZone') AS timezone,
          current_database() AS database,
          current_user AS current_user
      `);
      const latencyMs = Math.round((performance.now() - startedAt) * 100) / 100;

      const tables = await app.db.execute<TablesRow>(sql`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      `);
      const present = new Set(tables.rows.map((row) => row.table_name));
      const missingTables = EXPECTED_TABLES.filter((name) => !present.has(name));

      // Drizzle records applied migrations in drizzle.__drizzle_migrations.
      let migrationsApplied = 0;
      const tracking = await app.db.execute<{ exists: boolean } & Record<string, unknown>>(
        sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists`,
      );
      if (tracking.rows[0]?.exists) {
        const applied = await app.db.execute<MigrationsRow>(
          sql`SELECT count(*)::int AS applied FROM drizzle."__drizzle_migrations"`,
        );
        migrationsApplied = applied.rows[0]?.applied ?? 0;
      }

      const row = info.rows[0];
      return {
        status: missingTables.length === 0 ? 'ok' : 'degraded',
        database: {
          connected: true,
          name: row?.database,
          user: row?.current_user,
          serverVersion: row?.version,
          serverTimeUtc: row?.server_time_utc,
          sessionTimeZone: row?.timezone,
          latencyMs,
        },
        schema: {
          migrationsApplied,
          expectedTables: EXPECTED_TABLES.length,
          missingTables,
        },
        pool: {
          total: app.pgPool.totalCount,
          idle: app.pgPool.idleCount,
          waiting: app.pgPool.waitingCount,
        },
      };
    } catch (error) {
      request.log.error({ err: error }, 'Database health check failed');
      return reply.code(503).send({
        status: 'error',
        database: { connected: false },
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'The database is not reachable. Check the API logs for details.',
        },
      });
    }
  });
}
