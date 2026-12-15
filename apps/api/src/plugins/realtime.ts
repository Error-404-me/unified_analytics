import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { getActive } from '../modules/analytics/service.js';
import { RealtimeHub } from '../modules/realtime/hub.js';
import { getProject } from '../modules/projects/service.js';
import { AppError } from '../utils/errors.js';

declare module 'fastify' {
  interface FastifyInstance {
    realtime: RealtimeHub;
  }
}

/** Creates the in-process hub, wires it to the database, and stops it when the app closes. */
export default fp(
  async function realtimePlugin(app: FastifyInstance) {
    const hub = new RealtimeHub(async (projectId) => {
      try {
        const project = await getProject(app.db, projectId);
        return await getActive(app.db, projectId, project.activeWindowSeconds);
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 404) return null;
        throw error;
      }
    });
    hub.start(app.config.REALTIME_ACTIVE_INTERVAL_MS);
    app.decorate('realtime', hub);
    app.addHook('onClose', async () => hub.stop());
  },
  { name: 'realtime', dependencies: ['db'] },
);
