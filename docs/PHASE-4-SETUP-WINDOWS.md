# Phase 4: Web SDK (Windows)

Phase 4 adds `packages/web-sdk`: a small JavaScript library you put on a website. It watches page views and custom events and sends them to `POST /v1/collect`. **No database change.** The only API change is none: Phase 3's endpoint is what the SDK talks to.

## 1. Install and verify

From the project root (`unified-analytics\frontend`):

```powershell
npm install
npm run typecheck
npm test
npm run build:sdk
```

Expected: no type errors; the API suite and the SDK suite both pass (`ℹ fail 0`); the build prints `dist/ua.min.js: … bytes gzipped` (about 4 KB).

> **Note on a fix made this phase:** one older auth test occasionally failed depending on which of two simultaneous requests won a race. The test was made deterministic; no product code changed.

## 2. Try it in a real browser

1. Start the API: `npm run dev`.
2. Make sure you have a **website** project whose allowed origins include `http://localhost:5173` and a tracking key for it (the Phase 3 guide shows how; if the project exists already, add the origin with `PATCH /projects/:id`).
3. Open `packages\web-sdk\examples\index.html` and replace `YOUR_TRACKING_KEY` with your key.
4. In a second terminal: `node packages\web-sdk\examples\serve.mjs`, then open <http://localhost:5173> and press F12 for the console.
5. Nothing is sent yet: the demo requires consent. Click **Grant consent**, then use the links (single-page navigation), **Sign up**, and **Send custom event**.
6. Within about 5 seconds the console shows the SDK's activity. Check the database:

```powershell
& 'C:\Program Files\PostgreSQL\19\bin\psql.exe' -U analytics_app -d unified_analytics -c "SELECT e.type, e.name, e.occurred_at FROM events e ORDER BY e.occurred_at DESC LIMIT 10;"
& 'C:\Program Files\PostgreSQL\19\bin\psql.exe' -U analytics_app -d unified_analytics -c "SELECT entry_path, exit_path, event_count, page_view_count, referrer_domain FROM sessions ORDER BY started_at DESC LIMIT 3;"
```

Things worth trying:
- Stop the API, click around, restart it: the events arrive afterwards (retry with backoff), once each.
- Close the tab with events pending, reopen the page: they are delivered by the next load.
- Set the page's allowed origin to something else: the console says the server refused the origin and the SDK stops.
- Turn on **Do Not Track** (or Global Privacy Control) in your browser: nothing is stored or sent.

## 3. What the SDK sends (and does not)

Sent: event name and type, URL **path**, time, UTM parameters, landing-page referrer, language, and a random anonymous id. The server adds browser/OS/device from the User-Agent (it stores only the parsed result).

Never sent: query strings, fragments, page titles (unless enabled), element text, IP addresses (the server does not store them), cookies.

## 4. Known limitations

- The script and the key are public by design. The key can only submit events, but anyone who copies it can submit fake events from outside a browser. Revoke leaked keys.
- No bot filtering, no cross-subdomain identity, no user identification (`identify`) by design for now.
- A page that closes while a request is in flight may send the same events again on the next load; the server deduplicates them.
- Ad blockers may block a script or endpoint that looks like analytics. Serving the script and API from your own domain helps (Phase 9).
- Not published to npm (the package is `private`); consume it from this repository or host `dist/ua.min.js`.
