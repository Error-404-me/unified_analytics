import { createClient, type Client, type Env, type KV, type Options, type PageExtra } from './client.js';

export interface BrowserClient extends Client {
  /** Record a page view now. Defaults to the current location. */
  page(path?: string, extra?: PageExtra): void;
}

/** localStorage that never throws (private mode, blocked cookies) and falls back to memory. */
function safeStorage(): KV {
  const memory = new Map<string, string>();
  let ls: Storage | null = null;
  try {
    ls = window.localStorage;
    const probe = '__ua_probe__';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
  } catch {
    ls = null;
  }
  return {
    getItem: (k) => (ls ? ls.getItem(k) : (memory.get(k) ?? null)),
    setItem: (k, v) => {
      if (ls) ls.setItem(k, v);
      else memory.set(k, v);
    },
    removeItem: (k) => {
      if (ls) ls.removeItem(k);
      else memory.delete(k);
    },
    keys: () => (ls ? Array.from({ length: ls.length }, (_, i) => ls.key(i)).filter((k): k is string => k !== null) : [...memory.keys()]),
  };
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/** 36-char UUID where available, otherwise 32 random URL-safe characters. */
function randomId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(32);
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => ALPHABET[b % 64]).join('');
}

const doNotTrack = (): boolean => {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean; msDoNotTrack?: string };
  return nav.doNotTrack === '1' || nav.msDoNotTrack === '1' || nav.globalPrivacyControl === true;
};

function utmFromLocation(): PageExtra['utm'] {
  try {
    const params = new URLSearchParams(location.search);
    const pick = (name: string) => params.get(name)?.trim().slice(0, 255) || undefined;
    const utm = { source: pick('utm_source'), medium: pick('utm_medium'), campaign: pick('utm_campaign') };
    return utm.source || utm.medium || utm.campaign ? utm : undefined;
  } catch {
    return undefined;
  }
}

export function createBrowserClient(options: Options): BrowserClient {
  const env: Env = {
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    random: () => Math.random(),
    randomId,
    storage: safeStorage(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    language: () => navigator.language,
    doNotTrack,
  };
  const core = createClient(options, env);

  let lastPath: string | null = null;
  let firstPage = true;

  const trackLocation = (): void => {
    const path = location.pathname;
    if (path === lastPath) return; // replaceState with the same path, double router calls, etc.
    lastPath = path;
    const extra: PageExtra = {};
    // Only the landing page has an external referrer; for SPA navigations the "previous page" is our own site.
    if (firstPage && /^https?:\/\//i.test(document.referrer)) extra.referrer = document.referrer;
    firstPage = false;
    const utm = utmFromLocation();
    if (utm) extra.utm = utm;
    if (options.capturePageTitle && document.title) extra.properties = { title: document.title.slice(0, 200) };
    core.page(path, extra);
  };

  const cleanups: Array<() => void> = [];
  const listen = <K extends keyof WindowEventMap>(target: Window, type: K, fn: (e: WindowEventMap[K]) => void) => {
    target.addEventListener(type, fn);
    cleanups.push(() => target.removeEventListener(type, fn));
  };

  // Leaving the page: persist and send what is left.
  const onHide = (): void => core.flushOnExit();
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') onHide();
  };
  document.addEventListener('visibilitychange', onVisibility);
  cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));
  listen(window, 'pagehide', onHide);
  listen(window, 'online', () => void core.flush());

  if (options.autoPageViews ?? true) {
    const { pushState, replaceState } = history;
    const after = () => void Promise.resolve().then(trackLocation);
    history.pushState = function (this: History, ...args: Parameters<History['pushState']>) {
      const result = pushState.apply(this, args);
      after();
      return result;
    };
    history.replaceState = function (this: History, ...args: Parameters<History['replaceState']>) {
      const result = replaceState.apply(this, args);
      after();
      return result;
    };
    cleanups.push(() => {
      history.pushState = pushState;
      history.replaceState = replaceState;
    });
    listen(window, 'popstate', after);
    trackLocation();
  }

  if (options.autoClicks) {
    const onClick = (event: MouseEvent): void => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-ua-event]') : null;
      const name = target?.dataset.uaEvent?.trim();
      if (!target || !name) return;
      const properties: Record<string, unknown> = { path: location.pathname };
      for (const [key, value] of Object.entries(target.dataset)) {
        if (key.startsWith('uaProp') && key.length > 6 && value !== undefined) {
          properties[key.charAt(6).toLowerCase() + key.slice(7)] = value;
        }
      }
      core.track(name, properties);
    };
    document.addEventListener('click', onClick, true);
    cleanups.push(() => document.removeEventListener('click', onClick, true));
  }

  return {
    ...core,
    page: (path, extra) => core.page(path ?? location.pathname, extra),
    destroy() {
      cleanups.forEach((fn) => fn());
      core.destroy();
    },
  };
}
