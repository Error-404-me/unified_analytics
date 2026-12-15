import { createBrowserClient, type BrowserClient } from './browser.js';
import type { Options, PageExtra } from './client.js';

export type { Options, PageExtra, Client } from './client.js';
export type { BrowserClient } from './browser.js';
export { createBrowserClient } from './browser.js';

let instance: BrowserClient | null = null;

/**
 * Start tracking. Call once, as early as possible. Calling it again returns the
 * existing client. Throws if `apiKey` or `endpoint` is malformed (a programmer error).
 */
export function init(options: Options): BrowserClient {
  if (instance) {
    if (options.debug) console.warn('[unified-analytics] init() was already called; ignoring the second call.');
    return instance;
  }
  instance = createBrowserClient(options);
  return instance;
}

const unready = (name: string) => {
  if (typeof console !== 'undefined') console.warn(`[unified-analytics] ${name}() called before init().`);
};

/** Record a custom event. */
export function track(name: string, properties?: Record<string, unknown>): void {
  if (instance) instance.track(name, properties);
  else unready('track');
}
/** Record a page view manually (only needed when `autoPageViews` is off). */
export function page(path?: string, extra?: PageExtra): void {
  if (instance) instance.page(path, extra);
  else unready('page');
}
/** Send queued events now. */
export function flush(): Promise<void> {
  return instance ? instance.flush() : Promise.resolve();
}
/** Start collecting after the visitor agrees (needed when `requireConsent` is true). */
export function grantConsent(): void {
  if (instance) instance.grantConsent();
  else unready('grantConsent');
}
/** Stop collecting and forget the visitor. */
export function revokeConsent(): void {
  if (instance) instance.revokeConsent();
  else unready('revokeConsent');
}
/** Forget this visitor's anonymous id (for example on logout). */
export function reset(): void {
  if (instance) instance.reset();
  else unready('reset');
}
/** The active client, or null before `init()`. */
export function getClient(): BrowserClient | null {
  return instance;
}
