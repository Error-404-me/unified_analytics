import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type pg from 'pg';
import type { Env } from '../config/env.js';
import { createDatabase, type Database } from '../db/client.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: Env;
    db: Database;
    pgPool: pg.Pool;
  }
}

/**
 * Decorates the Fastify instance with `app.db` (Drizzle) and `app.pgPool`,
 * and closes the pool when the server shuts down.
 *
 * `fastify-plugin` makes the decorators visible to every other plugin/route.
 */
export default fp(
  async function dbPlugin(app: FastifyInstance, opts: { env: Env }) {
    const { db, pool } = createDatabase(opts.env, (error) => {
      app.log.error({ err: error }, 'PostgreSQL pool error on an idle connection');
    });

    app.decorate('config', opts.env);
    app.decorate('db', db);
    app.decorate('pgPool', pool);

    app.addHook('onClose', async () => {
      await pool.end();
    });
  },
  { name: 'db' },
);
