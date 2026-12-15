# @unified-analytics/web-sdk

Browser SDK for the Unified Analytics Platform. No runtime dependencies, about 4 KB gzipped.

## Install

**Script tag** (build first with `npm run build:sdk`; host `dist/ua.min.js` yourself):

```html
<script defer src="/ua.min.js"
        data-api-key="ua_xxxxxxxx_…"
        data-endpoint="https://analytics.example.com"></script>
```

Optional attributes: `data-auto-page-views="false"`, `data-auto-clicks="true"`, `data-capture-page-title="true"`, `data-require-consent="true"`, `data-respect-do-not-track="false"`, `data-debug="true"`.

**Module** (React, Vue, Vite, …):

```ts
import { init, track } from '@unified-analytics/web-sdk';

init({ apiKey: 'ua_xxxxxxxx_…', endpoint: 'https://analytics.example.com' });
track('signup_clicked', { plan: 'pro' });
```

## API

| Function | What it does |
|---|---|
| `init(options)` | Start tracking. Call once. Sends a page view for the current page and for every route change (`pushState`, `replaceState`, back/forward). |
| `track(name, properties?)` | Custom event. `properties` must be plain JSON data. |
| `page(path?, extra?)` | Manual page view (needed only if `autoPageViews` is `false`). |
| `flush()` | Send queued events now. |
| `grantConsent()` / `revokeConsent()` | Consent control (see Privacy). Revoking deletes the local visitor id and queue. |
| `reset()` | Forget the anonymous id, for example on logout. |

Options: `apiKey`, `endpoint`, `autoPageViews` (true), `autoClicks` (false), `capturePageTitle` (false), `respectDoNotTrack` (true), `requireConsent` (false), `flushIntervalMs` (5000), `maxBatchSize` (20, max 50), `debug` (false).

Click tracking is opt-in per element: `<button data-ua-event="signup_clicked" data-ua-prop-plan="pro">`. Only the attributes are recorded, never the element's text.

## How it behaves

- **Batching**: events wait up to 5 s (or until 20 are queued), then go out in one request.
- **Retries**: network errors, `408`, `429` and `5xx` are retried with exponential backoff (1 s up to 60 s, with jitter, honouring `Retry-After`). Retries reuse the same `eventId`, and the server ignores duplicates, so nothing is counted twice.
- **No lost events on navigation**: when the tab is hidden or closed, the queue is saved to `localStorage` and sent with `fetch(..., { keepalive: true })`. Anything still unsent is delivered by the next page load. (`sendBeacon` is not used because it cannot send the `x-api-key` header.)
- **Bounded memory**: at most 1000 queued events; the oldest are dropped first. Events older than 6.5 days are discarded (the server refuses anything over 7 days).
- **Misconfiguration**: if the server answers `401`/`403` (wrong key, revoked key, origin not allowed) the SDK switches itself off for that page load and discards its queue. It never throws into your page after `init()`.
- **Storage blocked** (private mode): works in memory for the page's lifetime.

## Privacy

- The visitor id is a random UUID in `localStorage`. No cookies. No fingerprinting.
- Only the URL **path** is sent: never the query string or fragment. UTM parameters are sent separately and only the three standard ones. Only the landing page sends a referrer.
- Page titles are **not** sent unless `capturePageTitle` is on (titles often contain names).
- Respects Do Not Track and Global Privacy Control by default: nothing is stored or sent.
- `requireConsent: true` collects nothing, and creates no id, until `grantConsent()`.
- The API key in the page can only submit events for its own project, and only from the origins you listed for that project.

## Develop

```powershell
npm run build:sdk      # dist/index.js (ES module), dist/ua.min.js (script tag), dist/*.d.ts
npm test -w @unified-analytics/web-sdk
node packages/web-sdk/examples/serve.mjs   # demo site on http://localhost:5173
```
