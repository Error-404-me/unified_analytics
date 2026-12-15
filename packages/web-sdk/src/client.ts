/**
 * Environment-independent core of the web SDK.
 *
 * Everything that touches the browser (fetch, storage, timers, randomness) is
 * passed in through `Env`, so this file can be tested in Node with fakes and
 * reused by other JavaScript SDKs (React Native in Phase 8).
 */

export type EventType = 'page_view' | 'screen_view' | 'click' | 'navigation' | 'app_lifecycle' | 'custom';

export interface WireEvent {
  eventId: string;
  type: EventType;
  name: string;
  path?: string;
  timestamp: string;
  referrer?: string;
  utm?: { source?: string; medium?: string; campaign?: string };
  properties?: Record<string, unknown>;
}

export interface WireContext {
  deviceType?: 'desktop' | 'mobile' | 'tablet' | 'tv' | 'other';
  os?: string;
  osVersion?: string;
  browser?: string;
  browserVersion?: string;
  appVersion?: string;
  language?: string;
}

export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): string[];
}

export interface FetchInit {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  keepalive: boolean;
  credentials: 'omit';
  mode: 'cors';
  cache: 'no-store';
}
export interface FetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export interface Env {
  fetch(url: string, init: FetchInit): Promise<FetchResponse>;
  now(): number;
  random(): number;
  /** Must return 8-64 characters from [A-Za-z0-9_-]. */
  randomId(): string;
  storage: KV;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  language?(): string | undefined;
  /** Device details for mobile SDKs (os, osVersion, deviceType, appVersion). Sent with every batch. */
  context?(): Omit<WireContext, 'language'>;
  /** True when the browser asks not to be tracked (Do Not Track / Global Privacy Control). */
  doNotTrack?(): boolean;
}

export interface Options {
  /** Tracking key from the dashboard (`ua_…`). Safe to ship in client code: it can only submit events. */
  apiKey: string;
  /** Base URL of your analytics API, e.g. `https://analytics.example.com`. */
  endpoint: string;
  /** Send a page view on load and on every SPA route change. Default true (browser only). */
  autoPageViews?: boolean;
  /** Record clicks on elements with a `data-ua-event` attribute. Default false (browser only). */
  autoClicks?: boolean;
  /** Include `document.title` in page views. Default false: titles often contain personal data. */
  capturePageTitle?: boolean;
  /** Do nothing when the browser sends Do Not Track / Global Privacy Control. Default true. */
  respectDoNotTrack?: boolean;
  /** Collect nothing until `grantConsent()` is called. Default false. */
  requireConsent?: boolean;
  /** Max milliseconds an event waits before being sent. Default 5000. */
  flushIntervalMs?: number;
  /** Events per request, 1-50. Default 20. */
  maxBatchSize?: number;
  /** Log what the SDK does to the console. Default false. */
  debug?: boolean;
}

export interface Client {
  track(name: string, properties?: Record<string, unknown>): void;
  page(path: string, extra?: PageExtra): void;
  /** Mobile: a screen was shown. The screen name is the path; it is kept as written. */
  screen(name: string, properties?: Record<string, unknown>): void;
  /** Mobile: an app lifecycle event such as `app_opened` or `app_backgrounded`. */
  lifecycle(name: string, properties?: Record<string, unknown>): void;
  flush(opts?: { keepalive?: boolean }): Promise<void>;
  /** Save unsent events and try to send them while the page is closing. */
  flushOnExit(): void;
  grantConsent(): void;
  /** Stop collecting, forget the visitor id and discard queued events. */
  revokeConsent(): void;
  /** Forget this visitor and start a new anonymous identity. */
  reset(): void;
  isEnabled(): boolean;
  /** Number of events waiting to be sent. */
  pending(): number;
  destroy(): void;
}

export interface PageExtra {
  referrer?: string;
  utm?: { source?: string; medium?: string; campaign?: string };
  properties?: Record<string, unknown>;
}

export const MAX_QUEUE = 1000;
const MAX_BODY_BYTES = 60_000; // keepalive requests are limited to 64 KiB in total
const MAX_EVENT_BYTES = 30_000;
const MAX_LOCAL_AGE_MS = 6.5 * 86_400_000; // the server refuses events older than 7 days
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/;
const API_KEY_PATTERN = /^ua_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$/;

type SendResult =
  | { kind: 'ok' }
  | { kind: 'drop' }
  | { kind: 'fatal' }
  | { kind: 'retry'; retryAfterMs?: number };

export function createClient(options: Options, env: Env): Client {
  if (!API_KEY_PATTERN.test(options.apiKey ?? '')) {
    throw new Error('Unified Analytics: apiKey must be a tracking key that starts with "ua_".');
  }
  let base: URL;
  try {
    base = new URL(options.endpoint);
  } catch {
    throw new Error('Unified Analytics: endpoint must be a full URL such as "https://analytics.example.com".');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('Unified Analytics: endpoint must use http or https.');
  }
  const url = `${base.origin}/v1/collect`;
  const apiKey = options.apiKey;
  const flushIntervalMs = Math.max(250, options.flushIntervalMs ?? 5000);
  const maxBatchSize = Math.min(50, Math.max(1, Math.floor(options.maxBatchSize ?? 20)));
  const respectDnt = options.respectDoNotTrack ?? true;
  const requireConsent = options.requireConsent ?? false;
  const debug = options.debug ?? false;
  const log = (...args: unknown[]) => {
    if (debug) console.log('[unified-analytics]', ...args);
  };

  const ns = `ua:${apiKey.slice(0, 11)}`;
  const aidKey = `${ns}:aid`;
  const consentKey = `${ns}:consent`;
  const queuePrefix = `${ns}:q:`;
  const ownQueueKey = `${queuePrefix}${env.randomId()}`;

  let queue: WireEvent[] = [];
  let anonymousId: string | null = null;
  let timer: unknown = null;
  let inFlight: Promise<void> | null = null;
  let attempts = 0;
  let disabled = false; // set by 401/403: the key or origin is wrong, so stop for this page load
  let destroyed = false;

  const read = (key: string): string | null => {
    try {
      return env.storage.getItem(key);
    } catch {
      return null;
    }
  };
  const write = (key: string, value: string): void => {
    try {
      env.storage.setItem(key, value);
    } catch {
      /* storage full or blocked: keep working in memory */
    }
  };
  const remove = (key: string): void => {
    try {
      env.storage.removeItem(key);
    } catch {
      /* ignore */
    }
  };

  const consent = (): 'granted' | 'denied' | null => {
    const value = read(consentKey);
    return value === 'granted' || value === 'denied' ? value : null;
  };
  const isEnabled = (): boolean => {
    if (disabled || destroyed) return false;
    if (respectDnt && env.doNotTrack?.()) return false;
    const c = consent();
    if (c === 'denied') return false;
    if (requireConsent && c !== 'granted') return false;
    return true;
  };

  const getAnonymousId = (): string => {
    if (anonymousId) return anonymousId;
    const stored = read(aidKey);
    if (stored && ID_PATTERN.test(stored)) {
      anonymousId = stored;
    } else {
      anonymousId = env.randomId();
      write(aidKey, anonymousId);
    }
    return anonymousId;
  };

  // Events left behind by tabs that closed before they could send them.
  const adoptOrphans = (): void => {
    let keys: string[] = [];
    try {
      keys = env.storage.keys();
    } catch {
      return;
    }
    for (const key of keys) {
      if (!key.startsWith(queuePrefix) || key === ownQueueKey) continue;
      const raw = read(key);
      remove(key);
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) continue;
        for (const item of parsed) {
          if (isWireEvent(item) && env.now() - Date.parse(item.timestamp) < MAX_LOCAL_AGE_MS) queue.push(item);
        }
      } catch {
        /* corrupt data: ignore */
      }
    }
    if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
  };

  const persist = (): void => {
    if (queue.length === 0) remove(ownQueueKey);
    else write(ownQueueKey, JSON.stringify(queue));
  };

  const clearTimerIfAny = (): void => {
    if (timer !== null) {
      env.clearTimer(timer);
      timer = null;
    }
  };
  const schedule = (ms: number): void => {
    if (destroyed || disabled) return;
    clearTimerIfAny();
    timer = env.setTimer(() => {
      timer = null;
      void flush();
    }, ms);
  };

  const enqueue = (event: WireEvent): void => {
    if (!isEnabled()) return;
    let size = 0;
    try {
      size = JSON.stringify(event).length;
    } catch {
      log('dropped an event that could not be serialized');
      return;
    }
    if (size > MAX_EVENT_BYTES) {
      log('dropped an oversized event', event.name);
      return;
    }
    getAnonymousId(); // make sure the id exists before the first send
    queue.push(event);
    if (queue.length > MAX_QUEUE) queue.shift();
    if (queue.length >= maxBatchSize && attempts === 0) {
      void flush();
    } else if (timer === null && attempts === 0) {
      schedule(flushIntervalMs);
    }
  };

  const cleanProperties = (properties: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    if (properties === undefined) return undefined;
    try {
      const copy: unknown = JSON.parse(JSON.stringify(properties));
      if (copy && typeof copy === 'object' && !Array.isArray(copy)) return copy as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    log('ignored properties that are not plain JSON data');
    return undefined;
  };

  const build = (type: EventType, name: string, extra: Partial<WireEvent>): WireEvent => {
    const event: WireEvent = {
      eventId: env.randomId(),
      type,
      name,
      timestamp: new Date(env.now()).toISOString(),
    };
    if (extra.path !== undefined) event.path = extra.path;
    if (extra.referrer) event.referrer = extra.referrer;
    if (extra.utm && Object.values(extra.utm).some(Boolean)) event.utm = extra.utm;
    const properties = cleanProperties(extra.properties);
    if (properties && Object.keys(properties).length > 0) event.properties = properties;
    return event;
  };

  const takeBatch = (): WireEvent[] => {
    const batch: WireEvent[] = [];
    let bytes = 0;
    for (const event of queue) {
      const size = JSON.stringify(event).length + 1;
      if (batch.length >= maxBatchSize) break;
      if (batch.length > 0 && bytes + size > MAX_BODY_BYTES) break;
      batch.push(event);
      bytes += size;
    }
    return batch;
  };

  const send = async (batch: WireEvent[], keepalive: boolean): Promise<SendResult> => {
    const language = env.language?.();
    const device = env.context?.() ?? {};
    const merged: WireContext = { ...device, ...(language && LANGUAGE_PATTERN.test(language) && { language }) };
    const context = Object.keys(merged).length > 0 ? merged : undefined;
    let response: FetchResponse;
    try {
      response = await env.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ anonymousId: getAnonymousId(), ...(context && { context }), events: batch }),
        keepalive,
        credentials: 'omit',
        mode: 'cors',
        cache: 'no-store',
      });
    } catch (error) {
      log('network error, will retry', error);
      return { kind: 'retry' };
    }
    const { status } = response;
    if (status >= 200 && status < 300) {
      try {
        const body = (await response.json()) as { rejected?: unknown[] };
        if (body.rejected?.length) log('server rejected some events', body.rejected);
      } catch {
        /* the body is only informational */
      }
      return { kind: 'ok' };
    }
    if (status === 401 || status === 403) {
      log(`the server refused the key or origin (HTTP ${status}); tracking is switched off for this page`);
      return { kind: 'fatal' };
    }
    if (status === 429 || status === 408 || status >= 500) {
      const seconds = Number(response.headers.get('retry-after'));
      return { kind: 'retry', ...(Number.isFinite(seconds) && seconds > 0 && { retryAfterMs: seconds * 1000 }) };
    }
    log(`the server rejected a batch (HTTP ${status}); dropping it`);
    return { kind: 'drop' };
  };

  const retryDelay = (retryAfterMs?: number): number => {
    const exponential = Math.min(60_000, 1000 * 2 ** (attempts - 1));
    const jittered = exponential * (0.75 + env.random() * 0.5);
    return Math.min(300_000, Math.max(jittered, retryAfterMs ?? 0));
  };

  const run = async (keepalive: boolean): Promise<void> => {
    clearTimerIfAny();
    while (queue.length > 0 && isEnabled()) {
      const batch = takeBatch();
      const result = await send(batch, keepalive);
      if (result.kind === 'fatal') {
        disabled = true;
        queue = [];
        remove(ownQueueKey);
        return;
      }
      if (result.kind === 'retry') {
        attempts += 1;
        persist();
        schedule(retryDelay(result.retryAfterMs));
        return;
      }
      attempts = 0;
      const sent = new Set(batch.map((e) => e.eventId));
      queue = queue.filter((e) => !sent.has(e.eventId));
    }
    persist();
    if (queue.length > 0 && isEnabled()) schedule(flushIntervalMs);
  };

  const flush = (opts: { keepalive?: boolean } = {}): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = run(opts.keepalive ?? false).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  adoptOrphans();
  if (queue.length > 0 && isEnabled()) schedule(flushIntervalMs);

  return {
    track(name, properties) {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) {
        log('track() needs an event name');
        return;
      }
      enqueue(build('custom', trimmed.slice(0, 100), { properties }));
    },
    page(path, extra = {}) {
      const clean = (path.split(/[?#]/)[0] ?? '').trim() || '/';
      enqueue(build('page_view', 'page_view', { ...extra, path: clean.slice(0, 2048) }));
    },
    screen(name, properties) {
      const trimmed = typeof name === 'string' ? name.trim().slice(0, 100) : '';
      if (!trimmed) {
        log('screen() needs a screen name');
        return;
      }
      enqueue(build('screen_view', 'screen_view', { path: trimmed, properties }));
    },
    lifecycle(name, properties) {
      const trimmed = typeof name === 'string' ? name.trim().slice(0, 100) : '';
      if (!trimmed) {
        log('lifecycle() needs an event name');
        return;
      }
      enqueue(build('app_lifecycle', trimmed, { properties }));
    },
    flush,
    flushOnExit() {
      if (!isEnabled() || queue.length === 0) return;
      persist(); // in case the request below is cut off; duplicates are harmless (same eventIds)
      void flush({ keepalive: true });
    },
    grantConsent() {
      write(consentKey, 'granted');
      if (queue.length > 0) schedule(flushIntervalMs);
    },
    revokeConsent() {
      write(consentKey, 'denied');
      queue = [];
      remove(ownQueueKey);
      remove(aidKey);
      anonymousId = null;
      clearTimerIfAny();
    },
    reset() {
      queue = [];
      remove(ownQueueKey);
      remove(aidKey);
      anonymousId = null;
    },
    isEnabled,
    pending: () => queue.length,
    destroy() {
      destroyed = true;
      clearTimerIfAny();
    },
  };
}

function isWireEvent(value: unknown): value is WireEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.eventId === 'string' &&
    ID_PATTERN.test(e.eventId) &&
    typeof e.type === 'string' &&
    typeof e.name === 'string' &&
    typeof e.timestamp === 'string' &&
    Number.isFinite(Date.parse(e.timestamp))
  );
}
