import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { AppError, forbidden } from '../../utils/errors.js';
import { getProject } from '../projects/service.js';
import type { Subscriber } from './hub.js';

/**
 * Close codes (4000-4999 are free for applications):
 *   4400 invalid message   4401 not authenticated / timed out   4408 access token expired
 *   1008 too many messages 1003 binary data not supported       1013 server busy
 */
const AUTH_TIMEOUT_MS = 5000;
const HEARTBEAT_MS = 30_000;
const MAX_MESSAGE_BYTES = 4096;
const MAX_SUBSCRIPTIONS = 20;
const MESSAGES_PER_WINDOW = 30;
const MESSAGE_WINDOW_MS = 10_000;
const SOFT_BUFFER_LIMIT = 1_000_000; // above this, live events are skipped for this slow client
const HARD_BUFFER_LIMIT = 5_000_000; // above this, the client is disconnected

const messageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth'), token: z.string().min(1).max(4096) }),
  z.object({ type: z.literal('subscribe'), projectId: z.uuid() }),
  z.object({ type: z.literal('unsubscribe'), projectId: z.uuid() }),
  z.object({ type: z.literal('ping') }),
]);

/**
 * GET /realtime  (WebSocket)
 *
 * Browsers cannot set an Authorization header on a WebSocket, and putting a token in the URL
 * leaks it into logs and history. So the connection is opened anonymously and must send
 * { "type": "auth", "token": "<access token>" } as its FIRST message within 5 seconds.
 * See docs/API.md for the full protocol.
 */
export async function realtimeRoutes(app: FastifyInstance): Promise<void> {
  await app.register(websocket, { options: { maxPayload: MAX_MESSAGE_BYTES } });

  /** Runs before the upgrade: wrong Origin or a full server is refused with a normal HTTP error. */
  const admit = async (request: FastifyRequest) => {
    const origin = request.headers.origin;
    // Non-browser clients send no Origin. A browser always does, and it must be the dashboard.
    if (origin !== undefined && !app.config.CORS_ORIGINS.includes(origin)) {
      throw forbidden('This origin is not allowed.', 'ORIGIN_NOT_ALLOWED');
    }
    if (app.realtime.connectionCount() >= app.config.REALTIME_MAX_CONNECTIONS) {
      throw new AppError(503, 'SERVER_BUSY', 'Too many live connections. Try again shortly.');
    }
  };

  app.get('/realtime', { websocket: true, preValidation: admit }, (socket: WebSocket, request) => {
    const hub = app.realtime;
    hub.connectionOpened();

    const subscriptions = new Set<string>();
    let authenticated = false;
    let subject: string | null = null;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    const recent: number[] = [];

    const send = (message: Record<string, unknown>, droppable = false): void => {
      if (socket.readyState !== socket.OPEN) return;
      if (socket.bufferedAmount > HARD_BUFFER_LIMIT) {
        socket.terminate();
        return;
      }
      if (droppable && socket.bufferedAmount > SOFT_BUFFER_LIMIT) return; // slow client: skip this push
      socket.send(JSON.stringify(message));
    };
    const fail = (code: string, message: string, extra: Record<string, unknown> = {}) =>
      send({ type: 'error', code, message, ...extra });
    const closeWith = (code: number, reason: string) => {
      if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) socket.close(code, reason);
    };

    const subscriber: Subscriber = { send: (message) => send(message, message.type === 'event') };

    const authTimer = setTimeout(() => closeWith(4401, 'Authentication timeout'), AUTH_TIMEOUT_MS);

    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, HEARTBEAT_MS);
    heartbeat.unref();
    socket.on('pong', () => {
      alive = true;
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(authTimer);
      clearInterval(heartbeat);
      if (expiryTimer) clearTimeout(expiryTimer);
      hub.unsubscribeAll(subscriber);
      hub.connectionClosed();
    };
    socket.on('close', cleanup);
    socket.on('error', () => socket.terminate());

    function authenticate(token: string): void {
      let payload: { sub: string; typ: string; exp?: number };
      try {
        payload = app.jwt.verify<{ sub: string; typ: string; exp?: number }>(token);
      } catch {
        closeWith(4401, 'Invalid or expired token');
        return;
      }
      if (payload.typ !== 'access' || typeof payload.exp !== 'number') {
        closeWith(4401, 'Invalid token');
        return;
      }
      if (subject !== null && subject !== payload.sub) {
        closeWith(4401, 'Token belongs to a different user');
        return;
      }
      subject = payload.sub;
      authenticated = true;
      clearTimeout(authTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      const msUntilExpiry = payload.exp * 1000 - Date.now();
      // Sessions must not outlive their access token: the dashboard re-sends a fresh one before this.
      expiryTimer = setTimeout(() => {
        fail('TOKEN_EXPIRED', 'The access token expired. Send a new { "type": "auth" } message and reconnect.');
        closeWith(4408, 'Access token expired');
      }, Math.max(0, msUntilExpiry));
      send({ type: 'auth_ok', expiresAt: new Date(payload.exp * 1000).toISOString() });
    }

    async function subscribe(projectId: string): Promise<void> {
      if (subscriptions.has(projectId)) {
        send({ type: 'subscribed', projectId });
        return;
      }
      if (subscriptions.size >= MAX_SUBSCRIPTIONS) {
        fail('TOO_MANY_SUBSCRIPTIONS', `At most ${MAX_SUBSCRIPTIONS} projects per connection.`, { projectId });
        return;
      }
      // Reserve the slot BEFORE awaiting, so a burst of subscribe messages cannot exceed the limit.
      subscriptions.add(projectId);
      try {
        await getProject(app.db, projectId);
      } catch (error) {
        subscriptions.delete(projectId);
        if (error instanceof AppError && error.statusCode === 404) {
          fail('NOT_FOUND', 'Project not found.', { projectId });
          return;
        }
        request.log.error({ err: error }, 'realtime subscribe failed');
        fail('INTERNAL_ERROR', 'Could not subscribe right now.', { projectId });
        return;
      }
      if (closed || !subscriptions.has(projectId)) return; // closed, or unsubscribed while we awaited
      hub.subscribe(projectId, subscriber);
      send({ type: 'subscribed', projectId });
      await hub.sendSnapshot(projectId, subscriber).catch(() => undefined);
    }

    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        closeWith(1003, 'Binary messages are not supported');
        return;
      }
      const nowMs = Date.now();
      recent.push(nowMs);
      while (recent.length > 0 && recent[0]! < nowMs - MESSAGE_WINDOW_MS) recent.shift();
      if (recent.length > MESSAGES_PER_WINDOW) {
        closeWith(1008, 'Too many messages');
        return;
      }

      let parsed: z.infer<typeof messageSchema>;
      try {
        const result = messageSchema.safeParse(JSON.parse(data.toString('utf8')));
        if (!result.success) {
          fail('INVALID_MESSAGE', 'Unknown or malformed message.');
          if (!authenticated) closeWith(4400, 'Invalid message');
          return;
        }
        parsed = result.data;
      } catch {
        fail('INVALID_MESSAGE', 'Messages must be JSON.');
        if (!authenticated) closeWith(4400, 'Invalid message');
        return;
      }

      if (!authenticated && parsed.type !== 'auth') {
        closeWith(4401, 'Authenticate first');
        return;
      }
      switch (parsed.type) {
        case 'auth':
          authenticate(parsed.token);
          break;
        case 'subscribe':
          void subscribe(parsed.projectId);
          break;
        case 'unsubscribe':
          subscriptions.delete(parsed.projectId);
          hub.unsubscribe(parsed.projectId, subscriber);
          send({ type: 'unsubscribed', projectId: parsed.projectId });
          break;
        case 'ping':
          send({ type: 'pong' });
          break;
      }
    });
  });
}
