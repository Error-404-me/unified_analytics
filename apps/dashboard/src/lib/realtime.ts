import type { ActiveSnapshot } from './api';

export interface LiveEvent {
  type: string;
  name: string;
  path: string | null;
  occurredAt: string;
  visitorId: string;
  sessionId: string;
}

export type LiveMessage =
  | { type: 'event'; projectId: string; event: LiveEvent }
  | ({ type: 'active'; projectId: string } & ActiveSnapshot)
  | { type: 'error'; code: string; message: string; projectId?: string };

export type LiveStatus = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface RealtimeOptions {
  /** ws:// or wss:// URL of GET /realtime. */
  url: string;
  /** Returns a valid access token; `forceFresh` asks for a newly issued one. Null means signed out. */
  getToken: (forceFresh?: boolean) => Promise<string | null>;
  WebSocketImpl?: typeof WebSocket;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  random?: () => number;
}

const RENEW_BEFORE_EXPIRY_MS = 60_000;
const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

/**
 * The dashboard's live connection: authenticates with the first message, resubscribes after
 * every reconnect, renews the access token before it expires, and backs off when the server
 * is unreachable. Delivery is best effort (the server does not replay), so consumers should
 * reload totals after `status` returns to "live".
 */
export class RealtimeClient {
  private ws: WebSocket | null = null;
  private wanted = new Set<string>();
  private messageListeners = new Set<(message: LiveMessage) => void>();
  private statusListeners = new Set<(status: LiveStatus) => void>();
  private renewTimer: unknown = null;
  private retryTimer: unknown = null;
  private attempts = 0;
  private stopped = true;
  private _status: LiveStatus = 'closed';
  private readonly impl: typeof WebSocket;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly random: () => number;

  constructor(private readonly options: RealtimeOptions) {
    this.impl = options.WebSocketImpl ?? WebSocket;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.random = options.random ?? Math.random;
  }

  get status(): LiveStatus {
    return this._status;
  }

  onMessage(listener: (message: LiveMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }
  onStatus(listener: (status: LiveStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempts = 0;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000, 'client closed');
    }
    this.setStatus('closed');
  }

  subscribe(projectId: string): void {
    if (this.wanted.has(projectId)) return;
    this.wanted.add(projectId);
    if (this._status === 'live') this.send({ type: 'subscribe', projectId });
  }

  unsubscribe(projectId: string): void {
    if (!this.wanted.delete(projectId)) return;
    if (this._status === 'live') this.send({ type: 'unsubscribe', projectId });
  }

  // ------------------------------------------------------------------ internals

  private setStatus(status: LiveStatus): void {
    if (this._status === status) return;
    this._status = status;
    for (const listener of [...this.statusListeners]) listener(status);
  }

  private send(message: object): void {
    if (this.ws && this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(message));
  }

  private clearTimers(): void {
    if (this.renewTimer !== null) this.clearTimer(this.renewTimer);
    if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
    this.renewTimer = this.retryTimer = null;
  }

  private connect(): void {
    if (this.stopped) return;
    this.setStatus(this.attempts === 0 ? 'connecting' : 'reconnecting');
    const ws = new this.impl(this.options.url);
    this.ws = ws;

    ws.onopen = () => {
      // The token travels in the first message, never in the URL.
      void this.options.getToken().then((token) => {
        if (this.stopped || this.ws !== ws) return;
        if (!token) {
          this.stop(); // signed out: nothing to connect with
          return;
        }
        this.send({ type: 'auth', token });
      });
    };

    ws.onmessage = (event) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.type === 'auth_ok') {
        this.attempts = 0;
        this.setStatus('live');
        for (const projectId of this.wanted) this.send({ type: 'subscribe', projectId });
        this.scheduleRenewal(typeof message.expiresAt === 'string' ? Date.parse(message.expiresAt) : NaN);
        return;
      }
      if (message.type === 'subscribed' || message.type === 'unsubscribed' || message.type === 'pong') return;
      for (const listener of [...this.messageListeners]) listener(message as unknown as LiveMessage);
    };

    ws.onerror = () => undefined; // a close event always follows and does the work
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      if (this.stopped) return;
      this.attempts += 1;
      this.setStatus('reconnecting');
      const base = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** (this.attempts - 1));
      const delay = base * (0.75 + this.random() * 0.5);
      this.retryTimer = this.setTimer(() => {
        this.retryTimer = null;
        this.connect();
      }, delay);
    };
  }

  /** Sends a freshly issued token shortly before the current one expires, so the connection never lapses. */
  private scheduleRenewal(expiresAtMs: number): void {
    if (this.renewTimer !== null) this.clearTimer(this.renewTimer);
    if (!Number.isFinite(expiresAtMs)) return;
    const wait = Math.max(5_000, expiresAtMs - Date.now() - RENEW_BEFORE_EXPIRY_MS);
    this.renewTimer = this.setTimer(() => {
      this.renewTimer = null;
      void this.options.getToken(true).then((token) => {
        if (this.stopped || !this.ws) return;
        if (token) this.send({ type: 'auth', token });
      });
    }, wait);
  }
}
