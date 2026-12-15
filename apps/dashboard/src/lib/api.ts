/**
 * Typed client for the Unified Analytics API.
 *
 * Authentication model (see docs/API.md):
 *  - the 15-minute ACCESS token lives only in memory (never localStorage), and is sent as a Bearer header;
 *  - the long-lived REFRESH token is an HttpOnly cookie the browser sends to /auth/refresh by itself.
 * So a page reload starts signed out in memory and silently signs back in through the cookie.
 */

// ---------------------------------------------------------------- data types

export type Platform = 'website' | 'android' | 'ios' | 'react_native';
export type ProjectStatus = 'active' | 'paused' | 'archived';

export interface Project {
  id: string;
  name: string;
  slug: string;
  platform: Platform;
  status: ProjectStatus;
  allowedOrigins: string[];
  sessionTimeoutMinutes: number;
  activeWindowSeconds: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface ApiKey {
  id: string;
  projectId: string;
  name: string;
  prefix: string;
  status: 'active' | 'revoked' | 'expired';
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface User {
  id: string;
  email: string;
  displayName: string | null;
}

export interface PeriodMetrics {
  visitors: number;
  newVisitors: number;
  sessions: number;
  pageViews: number;
  events: number;
  avgSessionSeconds: number;
  bounceRate: number | null;
}
export interface Summary {
  range: { from: string; to: string; tz: string };
  previousRange: { from: string; to: string };
  current: PeriodMetrics;
  previous: PeriodMetrics;
}
export interface TimeseriesPoint {
  start: string;
  local: string;
  visitors: number;
  sessions: number;
  pageViews: number;
  events: number;
}
export interface Timeseries {
  interval: 'hour' | 'day';
  points: TimeseriesPoint[];
}
export interface PageRow { path: string; views: number; visitors: number; entries: number; exits: number }
export interface CountRow { value: string | null; sessions?: number; visitors: number }
export interface EventRow { name: string; type: string; count: number; visitors: number }
export interface SessionRow {
  id: string;
  visitorId: string;
  startedAt: string;
  lastActivityAt: string;
  durationSeconds: number;
  entryPath: string | null;
  exitPath: string | null;
  referrerDomain: string | null;
  utmSource: string | null;
  pageViewCount: number;
  eventCount: number;
  deviceType: string | null;
  os: string | null;
  browser: string | null;
  country: string | null;
}
export interface SessionDetail {
  session: {
    id: string; visitorId: string; startedAt: string; lastActivityAt: string; entryPath: string | null;
    exitPath: string | null; referrer: string | null; utmSource: string | null; utmMedium: string | null;
    utmCampaign: string | null; pageViewCount: number; eventCount: number;
  };
  events: Array<{ id: string; type: string; name: string; path: string | null; properties: Record<string, unknown>; occurredAt: string }>;
  truncated: boolean;
}
export interface OverviewRow {
  id: string; name: string; slug: string; platform: Platform; status: ProjectStatus;
  visitors: number; sessions: number; pageViews: number; events: number; activeVisitors: number;
}
export interface ActiveSnapshot {
  windowSeconds: number;
  activeVisitors: number;
  pages: Array<{ path: string; visitors: number }>;
}

export interface TimeWindow {
  from: string;
  to: string;
  tz: string;
}

// -------------------------------------------------------------------- errors

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// -------------------------------------------------------------------- client

export type AuthStatus = 'loading' | 'signedIn' | 'signedOut';
export interface AuthState {
  status: AuthStatus;
  user: User | null;
}

export interface ClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | undefined>;
}

/** Refresh when the token has less than this long to live. */
const REFRESH_MARGIN_MS = 30_000;

export function decodeJwtExpiry(token: string): number | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export function createApiClient(options: ClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const doFetch: typeof fetch = options.fetch ?? ((...args) => fetch(...args));
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let accessToken: string | null = null;
  let expiresAt = 0;
  let state: AuthState = { status: 'loading', user: null };
  let refreshing: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();

  const setState = (next: AuthState) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const setToken = (token: string, user?: User | null) => {
    accessToken = token;
    expiresAt = decodeJwtExpiry(token) ?? now() + 14 * 60_000;
    setState({ status: 'signedIn', user: user === undefined ? state.user : user });
  };
  const clearSession = () => {
    accessToken = null;
    expiresAt = 0;
    setState({ status: 'signedOut', user: null });
  };

  async function raw(path: string, init: RequestInit & { query?: RequestOptions['query'] } = {}): Promise<Response> {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    try {
      return await doFetch(url.toString(), { ...init, credentials: 'include' });
    } catch {
      throw new ApiError(0, 'NETWORK', 'Cannot reach the analytics API. Is it running?');
    }
  }

  async function toError(response: Response): Promise<ApiError> {
    try {
      const body = (await response.json()) as { error?: { code?: string; message?: string; details?: unknown } };
      return new ApiError(response.status, body.error?.code ?? 'ERROR', body.error?.message ?? `Request failed (${response.status}).`, body.error?.details);
    } catch {
      return new ApiError(response.status, 'ERROR', `Request failed (${response.status}).`);
    }
  }

  /** Asks the server for a new access token using the refresh cookie. Concurrent callers share one request. */
  function refresh(): Promise<boolean> {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        for (let attempt = 0; ; attempt++) {
          const response = await raw('/auth/refresh', { method: 'POST' });
          if (response.ok) {
            const body = (await response.json()) as { accessToken: string; user?: User };
            setToken(body.accessToken, body.user ?? undefined);
            return true;
          }
          const failure = await toError(response);
          // Another tab rotated the cookie a moment ago: wait, then use the cookie it set.
          if (failure.code === 'REFRESH_IN_PROGRESS' && attempt < 2) {
            await sleep(1200);
            continue;
          }
          // Only a real refusal ends the session. Rate limits and server errors are temporary.
          if (response.status === 401 || response.status === 403) clearSession();
          else if (state.status === 'loading') clearSession();
          return false;
        }
      } catch {
        // Network trouble is not a sign-out: keep the session and let the caller's request fail visibly.
        if (state.status === 'loading') clearSession();
        return false;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  /** A valid access token, refreshing first when it is missing or about to expire. */
  async function getToken(forceFresh = false): Promise<string | null> {
    if (forceFresh || !accessToken || expiresAt - now() < REFRESH_MARGIN_MS) {
      const ok = await refresh();
      if (!ok && (forceFresh || !accessToken || expiresAt <= now())) return null;
    }
    return accessToken;
  }

  async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const send = async (token: string | null) => {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      return raw(path, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        query: opts.query,
      });
    };

    let response = await send(await getToken());
    if (response.status === 401 && (await refresh())) response = await send(accessToken);
    if (!response.ok) {
      if (response.status === 401) clearSession();
      throw await toError(response);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  return {
    get state() {
      return state;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getToken,
    request,

    /** Called once at start-up: signs back in through the refresh cookie, if there is one. */
    async restore(): Promise<void> {
      await refresh();
    },
    async login(email: string, password: string): Promise<void> {
      const response = await raw('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      if (!response.ok) throw await toError(response);
      const body = (await response.json()) as { accessToken: string; user: User };
      setToken(body.accessToken, body.user);
    },
    async logout(): Promise<void> {
      try {
        await raw('/auth/logout', { method: 'POST' });
      } finally {
        clearSession();
      }
    },

    // ---- typed endpoints ----
    projects: {
      list: (status: ProjectStatus | 'all' = 'all') =>
        request<{ projects: Project[] }>('/projects', { query: { status } }).then((r) => r.projects),
      get: (id: string) => request<{ project: Project }>(`/projects/${id}`).then((r) => r.project),
      create: (body: { name: string; platform: Platform; allowedOrigins: string[] }) =>
        request<{ project: Project }>('/projects', { method: 'POST', body }).then((r) => r.project),
      update: (
        id: string,
        body: Partial<{ name: string; status: 'active' | 'paused'; allowedOrigins: string[]; sessionTimeoutMinutes: number; activeWindowSeconds: number }>,
      ) => request<{ project: Project }>(`/projects/${id}`, { method: 'PATCH', body }).then((r) => r.project),
      archive: (id: string) => request<{ project: Project }>(`/projects/${id}`, { method: 'DELETE' }).then((r) => r.project),
      remove: (id: string, confirmSlug: string) =>
        request<void>(`/projects/${id}`, { method: 'DELETE', query: { permanent: 'true', confirmSlug } }),
    },
    keys: {
      list: (projectId: string) => request<{ keys: ApiKey[] }>(`/projects/${projectId}/api-keys`).then((r) => r.keys),
      create: (projectId: string, name: string) =>
        request<{ key: ApiKey; secret: string }>(`/projects/${projectId}/api-keys`, { method: 'POST', body: { name } }),
      revoke: (projectId: string, keyId: string) =>
        request<{ key: ApiKey }>(`/projects/${projectId}/api-keys/${keyId}`, { method: 'DELETE' }),
    },
    analytics: {
      overview: (w: TimeWindow) => request<{ projects: OverviewRow[] }>('/analytics/overview', { query: w as unknown as Record<string, string> }).then((r) => r.projects),
      summary: (id: string, w: TimeWindow) => request<Summary>(`/projects/${id}/analytics/summary`, { query: { ...w } }),
      timeseries: (id: string, w: TimeWindow, interval: 'hour' | 'day') =>
        request<Timeseries>(`/projects/${id}/analytics/timeseries`, { query: { ...w, interval } }),
      pages: (id: string, w: TimeWindow, limit = 8) =>
        request<{ pages: PageRow[] }>(`/projects/${id}/analytics/pages`, { query: { ...w, limit } }).then((r) => r.pages),
      acquisition: (id: string, w: TimeWindow, by: string, limit = 8) =>
        request<{ items: CountRow[] }>(`/projects/${id}/analytics/acquisition`, { query: { ...w, by, limit } }).then((r) => r.items),
      audience: (id: string, w: TimeWindow, by: string, limit = 8) =>
        request<{ items: CountRow[] }>(`/projects/${id}/analytics/audience`, { query: { ...w, by, limit } }).then((r) => r.items),
      events: (id: string, w: TimeWindow, limit = 8) =>
        request<{ events: EventRow[] }>(`/projects/${id}/analytics/events`, { query: { ...w, limit } }).then((r) => r.events),
      sessions: (id: string, w: TimeWindow, cursor?: string) =>
        request<{ sessions: SessionRow[]; nextCursor: string | null }>(`/projects/${id}/analytics/sessions`, { query: { ...w, limit: 25, cursor } }),
      session: (id: string, sessionId: string) => request<SessionDetail>(`/projects/${id}/analytics/sessions/${sessionId}`),
      active: (id: string) => request<ActiveSnapshot>(`/projects/${id}/analytics/active`),
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export const API_URL: string = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3001';
export const api: ApiClient = createApiClient({ baseUrl: API_URL });
