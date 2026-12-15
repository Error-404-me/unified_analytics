import type { StoredEvent } from '../events/service.js';

/** Someone watching a project. `send` must never throw and must not block. */
export interface Subscriber {
  send(message: Record<string, unknown>): void;
}

export interface ActiveSnapshot {
  windowSeconds: number;
  activeVisitors: number;
  pages: Array<{ path: string; visitors: number }>;
}

/** Events older than this are late arrivals (offline queues), not "live", so they are not pushed. */
export const LIVE_EVENT_MAX_AGE_MS = 10 * 60_000;
const DEBOUNCE_MS = 300;

/**
 * In-process publish/subscribe for the live dashboard.
 *
 * The hub lives in the API process, so it only reaches dashboards connected to
 * THIS process. That is correct for a single API instance (this project's
 * target); running several instances would need a shared channel such as
 * PostgreSQL LISTEN/NOTIFY or Redis, noted for Phase 9.
 */
export class RealtimeHub {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly lastSent = new Map<string, string>();
  private readonly pendingRefresh = new Map<string, ReturnType<typeof setTimeout>>();
  private ticker: ReturnType<typeof setInterval> | null = null;
  private connections = 0;

  constructor(
    /** Looks up the current active-visitors snapshot; null when the project no longer exists. */
    private readonly loadActive: (projectId: string) => Promise<ActiveSnapshot | null>,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- connections -------------------------------------------------------
  connectionCount(): number {
    return this.connections;
  }
  connectionOpened(): void {
    this.connections++;
  }
  connectionClosed(): void {
    this.connections = Math.max(0, this.connections - 1);
  }

  // ---- subscriptions -----------------------------------------------------
  subscribe(projectId: string, subscriber: Subscriber): void {
    let set = this.subscribers.get(projectId);
    if (!set) this.subscribers.set(projectId, (set = new Set()));
    set.add(subscriber);
  }

  unsubscribe(projectId: string, subscriber: Subscriber): void {
    const set = this.subscribers.get(projectId);
    if (!set) return;
    set.delete(subscriber);
    if (set.size === 0) this.forgetProject(projectId);
  }

  unsubscribeAll(subscriber: Subscriber): void {
    for (const projectId of [...this.subscribers.keys()]) this.unsubscribe(projectId, subscriber);
  }

  watchers(projectId: string): number {
    return this.subscribers.get(projectId)?.size ?? 0;
  }

  private forgetProject(projectId: string): void {
    this.subscribers.delete(projectId);
    this.lastSent.delete(projectId);
    const timer = this.pendingRefresh.get(projectId);
    if (timer) clearTimeout(timer);
    this.pendingRefresh.delete(projectId);
  }

  // ---- publishing --------------------------------------------------------
  /** Called after events were committed. Cheap when nobody is watching. */
  publish(projectId: string, stored: StoredEvent[]): void {
    const set = this.subscribers.get(projectId);
    if (!set || set.size === 0 || stored.length === 0) return;
    const cutoff = this.now() - LIVE_EVENT_MAX_AGE_MS;
    let any = false;
    for (const event of stored) {
      if (Date.parse(event.occurredAt) < cutoff) continue;
      any = true;
      const { projectId: _omit, ...rest } = event;
      for (const subscriber of set) subscriber.send({ type: 'event', projectId, event: rest });
    }
    if (any) this.scheduleRefresh(projectId);
  }

  /** Sends the current active snapshot to one subscriber (used right after subscribing). */
  async sendSnapshot(projectId: string, subscriber: Subscriber): Promise<void> {
    const snapshot = await this.loadActive(projectId);
    if (!snapshot) return;
    const message = { type: 'active', projectId, ...snapshot };
    const fingerprint = JSON.stringify(snapshot);
    if (this.lastSent.get(projectId) === fingerprint) {
      subscriber.send(message); // others already have exactly this
      return;
    }
    // New information: everyone watching gets it, and the periodic refresh will not repeat it.
    this.lastSent.set(projectId, fingerprint);
    for (const watcher of this.subscribers.get(projectId) ?? [subscriber]) watcher.send(message);
  }

  /** Recompute soon (debounced), so the count follows a burst of events without a query per event. */
  private scheduleRefresh(projectId: string): void {
    if (this.pendingRefresh.has(projectId)) return;
    this.pendingRefresh.set(
      projectId,
      setTimeout(() => {
        this.pendingRefresh.delete(projectId);
        void this.refresh(projectId);
      }, DEBOUNCE_MS),
    );
  }

  /** Recomputes one project and pushes the result if it changed. */
  async refresh(projectId: string): Promise<void> {
    const set = this.subscribers.get(projectId);
    if (!set || set.size === 0) return;
    let snapshot: ActiveSnapshot | null;
    try {
      snapshot = await this.loadActive(projectId);
    } catch {
      return; // transient database problem: the next tick retries
    }
    if (!snapshot) return;
    const fingerprint = JSON.stringify(snapshot);
    if (this.lastSent.get(projectId) === fingerprint) return;
    this.lastSent.set(projectId, fingerprint);
    for (const subscriber of this.subscribers.get(projectId) ?? []) {
      subscriber.send({ type: 'active', projectId, ...snapshot });
    }
  }

  /** Periodic refresh: counts also go DOWN when visitors go quiet, with no event to trigger it. */
  start(intervalMs: number): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => {
      for (const projectId of this.subscribers.keys()) void this.refresh(projectId);
    }, intervalMs);
    this.ticker.unref();
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    for (const timer of this.pendingRefresh.values()) clearTimeout(timer);
    this.pendingRefresh.clear();
  }
}
