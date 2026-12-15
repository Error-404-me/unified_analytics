# Phase 7: the dashboard

The dashboard is a React + Vite + TypeScript app in `apps/dashboard`. It talks to the API you already built; it has no database of its own.

## What it does

| Screen | What you see |
|---|---|
| Sign in | Email and password. Wrong password, rate limit and "API is down" each get a plain message. |
| All projects | One row per project: active now, visitors, sessions, page views, events for the chosen range. |
| Project | A dark **live band** (people active right now, their pages, the latest events as they happen), KPI strip, chart, top pages, sources, devices, countries, events. |
| Sessions | Newest first, "Load more" for older ones; click a row to see that session's events in order. |
| Settings | Rename, allowed website addresses, session timeout, pause collection, **tracking keys** (the secret is shown once) with a copy-ready install snippet, archive, delete. |

Details worth knowing:

- The KPI cards for Visitors, Sessions, Page views and Events also choose what the chart plots. A dashed line is the previous period of the same length. "View as table" shows exact numbers.
- Bounce rate going **down** is shown as good.
- The range (24 hours, 7, 30, 90 days) is kept in the address (`?range=30d`), so you can bookmark a view.
- Times use your browser's time zone. Visitor counts per day follow that zone.
- Dark mode follows your system; the "Theme" link in the sidebar cycles system, dark, light.

## How sign-in works here

The 15-minute access token is kept **in memory only** (never `localStorage`). The long-lived refresh token is an HttpOnly cookie the page cannot read. When you reload, the app asks `/auth/refresh` (the browser sends the cookie) and you are back in without typing anything. The live WebSocket sends its token in its first message and renews it before it expires.

## Run it

You need the API running (Phase 1 to 6 setup) and at least one admin user. If you have not created one yet, use `POST /auth/init` as shown in `docs/PHASE-2-SETUP-WINDOWS.md`.

Terminal 1 (API, port 3001):

```powershell
cd "C:\Users\Argem Pasuquin\React-Proj\unified-analytics\frontend"
npm run dev
```

Terminal 2 (dashboard, port 5173):

```powershell
cd "C:\Users\Argem Pasuquin\React-Proj\unified-analytics\frontend"
npm run dev:dashboard
```

Open <http://localhost:5173>. Nothing to configure: the dashboard assumes the API is at `http://localhost:3001`, and the API's default `CORS_ORIGINS` already allows `http://localhost:5173`. To point at another API, copy `apps/dashboard/.env.example` to `apps/dashboard/.env` and change `VITE_API_URL`.

## Tour (10 minutes)

1. Sign in. With no projects you see "Create your first project".
2. **New project**: name it, type Website, allowed address `http://localhost:5174` (the demo page's origin; check the URL printed by `packages/web-sdk/examples`, it may differ). Create.
3. On the settings page, create a key. **Copy it now**; it is never shown again. Use the snippet it shows.
4. Start the demo page (`packages/web-sdk/examples`, see the Phase 4 guide) with that key, click around.
5. Open the project. The live band should show you as 1 active and list your page views within a second or two.
6. Change the range, click "Visitors" then "Page views" in the KPI strip, hover the chart, try "View as table".
7. Open Sessions, click your session, and read its events.
8. Resize the window below 900 px wide: the sidebar becomes a Menu button.

## Checks I ran, and what I could not

Run by me on your machine: `npm run typecheck` (API, SDK and dashboard), the dashboard's 30 tests (API client including token refresh, retry and single-flight; the WebSocket client with a fake socket: auth-first, resubscribe, backoff, token renewal; chart math; KPI, chart, login components), and `npm run build:dashboard` (about 105 KB gzipped JavaScript).

**Not done: looking at the pages in a browser.** I cannot open a browser on your computer, so layout, colors and spacing have not been seen by me. Please eyeball these: the live band (dark in both themes), the chart in light and dark, the KPI strip at phone width, the sidebar menu on a narrow window, and the tooltip position when hovering the chart. Tell me what looks wrong and I will fix it.

## Limits to know about

- Date ranges are the four presets; there is no custom date picker yet.
- There is no "create the first admin" screen. Use `POST /auth/init` (Phase 2 guide).
- Live updates are best effort. The server does not replay events missed while the connection was down; the dashboard reloads totals when it reconnects.
- Live updates work with a single API process (Phase 6 limitation).
- **Deployment (Phase 9):** the refresh cookie is `SameSite=Strict`. It is only sent if the dashboard and the API are the same *site*, for example `app.example.com` and `api.example.com`. A dashboard on `something.vercel.app` talking to an API on another domain would sign you out on every reload. Phase 9 will use one parent domain, or relax the cookie deliberately.
- The refresh/logout endpoints check the `Origin` header against `CORS_ORIGINS`; add your production dashboard address there.

## Where things are

```
apps/dashboard/src
  lib/api.ts        typed API client, token handling
  lib/realtime.ts   WebSocket client (framework independent)
  lib/live.tsx      connects it to React; throttled refresh of charts
  lib/range.ts      the date windows, format.ts display helpers
  components/       Layout, KpiStrip, TimeseriesChart (SVG), BarList, LivePanel
  pages/            Login, Overview, Project, Sessions, SessionDetail, Settings
```
