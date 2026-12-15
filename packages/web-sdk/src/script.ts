/**
 * Entry point of the <script> build (dist/ua.min.js). Besides exposing the
 * `UnifiedAnalytics` global, it starts tracking by itself when the tag has a
 * `data-api-key` attribute:
 *
 *   <script defer src="/ua.min.js" data-api-key="ua_…" data-endpoint="https://analytics.example.com"></script>
 */
import { init } from './index.js';

export * from './index.js';

(function autoInit() {
  if (typeof document === 'undefined') return;
  const script = document.currentScript as HTMLScriptElement | null;
  const key = script?.dataset.apiKey;
  if (!script || !key) return;
  const flag = (name: string): boolean | undefined => {
    const value = script.dataset[name];
    return value === undefined ? undefined : value !== 'false';
  };
  try {
    let endpoint = script.dataset.endpoint;
    if (!endpoint && script.src) endpoint = new URL(script.src).origin;
    init({
      apiKey: key,
      endpoint: endpoint ?? '',
      autoPageViews: flag('autoPageViews') ?? true,
      autoClicks: flag('autoClicks') ?? false,
      capturePageTitle: flag('capturePageTitle') ?? false,
      requireConsent: flag('requireConsent') ?? false,
      respectDoNotTrack: flag('respectDoNotTrack') ?? true,
      debug: flag('debug') ?? false,
    });
  } catch (error) {
    // Analytics must never break the host page.
    console.error('[unified-analytics]', error);
  }
})();
