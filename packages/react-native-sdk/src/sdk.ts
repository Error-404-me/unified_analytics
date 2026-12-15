/**
 * The React Native SDK, without any direct import of `react-native` or AsyncStorage.
 * Everything platform-specific is passed in (see `index.ts`), so this file is tested in plain Node.
 *
 * It reuses the web SDK's core, so batching, retries, deduplication ids, consent and the offline
 * queue behave exactly like the browser SDK. This file only adds what a phone needs: asynchronous
 * storage, device information, screen views and app lifecycle events.
 */
import {
  createClient,
  type Client,
  type Env,
  type FetchInit,
  type FetchResponse,
  type KV,
  type Options,
  type PageExtra,
} from '@unified-analytics/web-sdk/core';

export type { Client, Options, PageExtra };

/** The part of AsyncStorage this SDK uses. */
export interface AsyncKV {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

export interface PlatformInfo {
  os: 'android' | 'ios';
  /** `Platform.Version`: a number on Android (API level), a string on iOS. */
  version: string | number;
  isTablet: boolean;
  language?: string;
}

export interface AppStateLike {
  currentState: string;
  addEventListener(type: 'change', handler: (state: string) => void): { remove(): void };
}

export interface Deps {
  storage: AsyncKV;
  platform: PlatformInfo;
  appState: AppStateLike;
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<FetchResponse>;
}

export interface MobileOptions extends Pick<Options, 'apiKey' | 'endpoint' | 'requireConsent' | 'flushIntervalMs' | 'maxBatchSize' | 'debug'> {
  /** Your app's version, e.g. "2.3.1". React Native cannot read it by itself, so pass it in. */
  appVersion?: string;
  /** Language tag like "en-US". Defaults to the device language when known. */
  language?: string;
  /** Record app_opened / app_foregrounded / app_backgrounded events. Default true. */
  trackLifecycle?: boolean;
}

export interface MobileClient extends Client {
  /** Resolves when everything written to storage so far has been saved (mostly for tests). */
  settled(): Promise<void>;
}

const PREFIX = 'ua:';

/** A synchronous view of AsyncStorage: reads come from memory, writes go to disk in order. */
class WriteThroughKV implements KV {
  private data = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly disk: AsyncKV) {}

  async hydrate(): Promise<void> {
    try {
      const keys = (await this.disk.getAllKeys()).filter((k) => k.startsWith(PREFIX));
      for (const key of keys) {
        const value = await this.disk.getItem(key);
        if (value !== null) this.data.set(key, value);
      }
    } catch {
      /* unreadable storage: start empty, keep working in memory */
    }
  }
  private enqueue(op: () => Promise<void>): void {
    this.chain = this.chain.then(op).catch(() => undefined);
  }
  getItem = (key: string): string | null => this.data.get(key) ?? null;
  setItem = (key: string, value: string): void => {
    this.data.set(key, value);
    this.enqueue(() => this.disk.setItem(key, value));
  };
  removeItem = (key: string): void => {
    this.data.delete(key);
    this.enqueue(() => this.disk.removeItem(key));
  };
  keys = (): string[] => [...this.data.keys()];
  settled = (): Promise<void> => this.chain;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/** 32 characters from [A-Za-z0-9_-]. Not a secret: it only needs to be unique. */
export function randomId(): string {
  const bytes = new Uint8Array(32);
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => ALPHABET[b % 64]).join('');
}

export async function createMobileClient(options: MobileOptions, deps: Deps): Promise<MobileClient> {
  const kv = new WriteThroughKV(deps.storage);
  await kv.hydrate();

  const doFetch = deps.fetch ?? ((url, init) => (globalThis as unknown as { fetch: NonNullable<Deps['fetch']> }).fetch(url, init));
  const language = options.language ?? deps.platform.language;
  const osName = deps.platform.os === 'ios' ? 'iOS' : 'Android';

  const env: Env = {
    // Only the fields a phone needs: no cookies, no CORS, no keepalive.
    fetch: (url: string, init: FetchInit) => doFetch(url, { method: init.method, headers: init.headers, body: init.body }),
    now: () => Date.now(),
    random: () => Math.random(),
    randomId,
    storage: kv,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    ...(language && { language: () => language }),
    context: () => ({
      os: osName,
      osVersion: String(deps.platform.version).slice(0, 32),
      deviceType: deps.platform.isTablet ? 'tablet' : 'mobile',
      ...(options.appVersion && { appVersion: options.appVersion.slice(0, 32) }),
    }),
  };

  const client = createClient(
    {
      apiKey: options.apiKey,
      endpoint: options.endpoint,
      autoPageViews: false,
      respectDoNotTrack: false, // browsers only; on a phone, consent is the app's job (requireConsent)
      ...(options.requireConsent !== undefined && { requireConsent: options.requireConsent }),
      ...(options.flushIntervalMs !== undefined && { flushIntervalMs: options.flushIntervalMs }),
      ...(options.maxBatchSize !== undefined && { maxBatchSize: options.maxBatchSize }),
      ...(options.debug !== undefined && { debug: options.debug }),
    },
    env,
  );

  let subscription: { remove(): void } | null = null;
  if (options.trackLifecycle ?? true) {
    let last = deps.appState.currentState;
    if (last === 'active') client.lifecycle('app_opened');
    subscription = deps.appState.addEventListener('change', (next) => {
      if (next === 'active' && last !== 'active') client.lifecycle('app_foregrounded');
      if (next === 'background' && last !== 'background') {
        client.lifecycle('app_backgrounded');
        client.flushOnExit(); // the OS may freeze the app any moment: send what we have now
      }
      last = next;
    });
  }

  return {
    ...client,
    destroy() {
      subscription?.remove();
      subscription = null;
      client.destroy();
    },
    settled: () => kv.settled(),
  };
}

// ------------------------------------------------------------ React Navigation

interface NavigationRefLike {
  getCurrentRoute(): { name: string } | undefined;
}

/**
 * Screen views for React Navigation:
 *
 *   const tracker = createNavigationTracker(navigationRef, (name) => screen(name));
 *   <NavigationContainer ref={navigationRef} onReady={tracker.onReady} onStateChange={tracker.onStateChange}>
 *
 * Only real changes are reported, so re-renders do not create duplicates.
 */
export function createNavigationTracker(ref: NavigationRefLike, onScreen: (name: string) => void) {
  let current: string | undefined;
  const check = () => {
    const name = ref.getCurrentRoute()?.name;
    if (name && name !== current) {
      current = name;
      onScreen(name);
    }
  };
  return { onReady: check, onStateChange: check };
}
