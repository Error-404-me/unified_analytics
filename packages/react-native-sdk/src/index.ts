import { createMobileClient, createNavigationTracker, type AsyncKV, type MobileClient, type MobileOptions } from './sdk.js';

export { createNavigationTracker };
export type { MobileClient, MobileOptions };

// `react-native` and AsyncStorage are loaded inside init(), so importing this file never fails outside an app.

interface ReactNativeLike {
  Platform: { OS: string; Version: string | number; isPad?: boolean; isTV?: boolean; constants?: { uiMode?: string } };
  AppState: Parameters<typeof createMobileClient>[1]['appState'];
  Dimensions: { get(name: 'window'): { width: number; height: number } };
  NativeModules: { SettingsManager?: { settings?: { AppleLocale?: string; AppleLanguages?: string[] } }; I18nManager?: { localeIdentifier?: string } };
}

let instance: MobileClient | null = null;
let starting: Promise<MobileClient> | null = null;
const waiting: Array<(client: MobileClient) => void> = [];
const MAX_WAITING = 100;

function deviceLanguage(rn: ReactNativeLike): string | undefined {
  const raw =
    rn.NativeModules.SettingsManager?.settings?.AppleLocale ??
    rn.NativeModules.SettingsManager?.settings?.AppleLanguages?.[0] ??
    rn.NativeModules.I18nManager?.localeIdentifier ??
    undefined;
  return raw ? raw.replace('_', '-') : undefined;
}

/**
 * Start tracking. Call once, as early as possible (for example in `App.tsx` before rendering).
 * Returns a promise because stored data is read from the phone first. You do not have to wait for it:
 * `track()` and `screen()` called in the meantime are held and sent as soon as the SDK is ready.
 * Rejects only for a malformed `apiKey` or `endpoint` (a programmer error).
 */
export function init(options: MobileOptions): Promise<MobileClient> {
  if (instance) return Promise.resolve(instance);
  if (starting) return starting;
  const rn = require('react-native') as ReactNativeLike;
  const asyncStorageModule = require('@react-native-async-storage/async-storage') as { default?: AsyncKV } & AsyncKV;
  const storage = asyncStorageModule.default ?? asyncStorageModule;
  const { width, height } = rn.Dimensions.get('window');
  const language = deviceLanguage(rn);

  starting = createMobileClient(options, {
    storage,
    appState: rn.AppState,
    platform: {
      os: rn.Platform.OS === 'ios' ? 'ios' : 'android',
      version: rn.Platform.Version,
      isTablet: rn.Platform.OS === 'ios' ? rn.Platform.isPad === true : Math.min(width, height) >= 600,
      ...(language && { language }),
    },
  }).then(
    (client) => {
      instance = client;
      for (const task of waiting.splice(0)) task(client);
      return client;
    },
    (error: unknown) => {
      starting = null; // allow a corrected init() call
      throw error;
    },
  );
  return starting;
}

function whenReady(task: (client: MobileClient) => void): void {
  if (instance) task(instance);
  else if (starting && waiting.length < MAX_WAITING) waiting.push(task);
  else if (!starting && typeof console !== 'undefined') console.warn('[unified-analytics] call init() before tracking.');
}

/** Record a custom event. */
export const track = (name: string, properties?: Record<string, unknown>): void => whenReady((c) => c.track(name, properties));
/** Record that a screen was shown. */
export const screen = (name: string, properties?: Record<string, unknown>): void => whenReady((c) => c.screen(name, properties));
/** Send queued events now. */
export const flush = (): Promise<void> => (instance ? instance.flush() : Promise.resolve());
/** Start collecting after the user agrees (needed when `requireConsent` is true). */
export const grantConsent = (): void => whenReady((c) => c.grantConsent());
/** Stop collecting and forget this device's anonymous id. */
export const revokeConsent = (): void => whenReady((c) => c.revokeConsent());
/** Forget this device's anonymous id (for example on logout). */
export const reset = (): void => whenReady((c) => c.reset());
/** The active client, or null before `init()` has finished. */
export const getClient = (): MobileClient | null => instance;
