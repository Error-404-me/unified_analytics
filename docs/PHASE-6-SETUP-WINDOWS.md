# Phase 6: Realtime (Windows)

Phase 6 adds a WebSocket at `GET /realtime`. A dashboard connects once and receives, as they happen, **new events** and the number of **active visitors** for the projects it watches. **No migration.** Protocol reference: [API.md](API.md#realtime-phase-6-get-realtime-websocket).

## 1. Install and verify

```powershell
npm install
npm run typecheck
npm test
```

Expected: no type errors; both suites end with `ℹ fail 0` (216 API tests and 25 SDK tests at the time of writing). `npm install` adds `@fastify/websocket`.

Two new optional settings in `apps/api/.env` (defaults shown in `.env.example`):

```
REALTIME_MAX_CONNECTIONS=50
REALTIME_ACTIVE_INTERVAL_MS=5000
```

## 2. Watch live from the terminal

1. Start the API: `npm run dev`.
2. In a second terminal, set your login for this window only (this keeps the password out of the command and your history), find a project id, and start watching:

```powershell
$env:UA_EMAIL = 'you@example.com'
$env:UA_PASSWORD = 'YOUR-PASSWORD'
$api = 'http://localhost:3001'
$login = Invoke-RestMethod -Method Post "$api/auth/login" -ContentType 'application/json' -Body (@{ email = $env:UA_EMAIL; password = $env:UA_PASSWORD } | ConvertTo-Json)
$id = (Invoke-RestMethod "$api/projects" -Headers @{ Authorization = "Bearer $($login.accessToken)" }).projects[0].id
node apps\api\scripts\watch-live.mjs $id
```

You should see `connected`, `watching`, and an `ACTIVE NOW: 0` line.

3. In a third terminal (or the SDK demo page from Phase 4), send an event with your tracking key:

```powershell
$body = @{ anonymousId = 'live-demo-visitor'; events = @(@{ eventId = [guid]::NewGuid().ToString(); type = 'page_view'; name = 'page_view'; path = '/live-demo' }) } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post "$api/v1/collect" -Headers @{ 'x-api-key' = 'YOUR_TRACKING_KEY' } -ContentType 'application/json' -Body $body
```

Within a second the watcher prints the event and `ACTIVE NOW: 1 /live-demo=1`. Stop sending: after the project's active window (5 minutes by default) the count drops back to 0 on its own.

Clean up when done: `Remove-Item Env:UA_PASSWORD, Env:UA_EMAIL`.

## 3. How it works

- **Auth in the first message.** Browsers cannot send an `Authorization` header on a WebSocket and URLs end up in logs, so the access token is the first message. No valid token within 5 seconds closes the connection.
- **Origin check.** A browser must connect from your dashboard origin (`CORS_ORIGINS`), which blocks other websites from opening connections in a logged-in user's browser.
- **Tokens expire.** Access tokens last 15 minutes and a connection ends with them. The dashboard (Phase 7) renews by sending a fresh token, or reconnects.
- **After commit only.** Events are announced after the database transaction commits, so the dashboard never shows something that was not stored. A failure to announce never makes `POST /v1/collect` fail.
- **Cheap when idle.** Active counts are only computed for projects somebody is watching, at most every few seconds, and only sent when they changed.
- **Protection.** Per-connection limits on subscriptions (20), message rate (30 per 10 s), and message size (4 KiB); slow clients skip events and are cut off if they fall far behind; dead connections are detected by heartbeat.

## 4. Known limitations

- **Single API process.** The live hub is in memory. It works for one API instance (the supported setup). Running several instances would need a shared channel such as PostgreSQL LISTEN/NOTIFY or Redis (Phase 9).
- **Best effort, no replay.** Messages missed while disconnected are not resent; the dashboard should reload totals from the Analytics endpoints after reconnecting.
- **Deploying:** your host and any proxy in front of the API must allow WebSocket upgrades and idle connections of at least a minute (Phase 9 covers this).
- Late events from offline devices are stored and counted in reports, but are not shown in the live stream.
