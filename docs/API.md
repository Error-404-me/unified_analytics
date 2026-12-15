# API reference

Base URL (local): `http://localhost:3001`. All request and response bodies are JSON.

## Conventions

**Errors** always use this shape (`details` appears only for validation errors, and lists field names and messages, never submitted values):

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "The request is invalid.",
             "details": [{ "path": "password", "message": "Use at least 12 characters." }] } }
```

Common codes: `VALIDATION_ERROR` 400 · `INVALID_TOKEN` 401 · `FORBIDDEN`/`INVALID_INIT_TOKEN`/`ORIGIN_NOT_ALLOWED` 403 · `NOT_FOUND` 404 · `CONFLICT`-style codes 409 · `429` rate limited · `INTERNAL_ERROR` 500 (details only in server logs).

**Two kinds of credentials that never mix:**
- **Dashboard access token**: `Authorization: Bearer <accessToken>`. Required by `/auth/me`, `/projects/**`. Obtained from `/auth/login`.
- **Tracking API key**: `x-api-key: <key>`. Accepted only by `/v1/**`. A tracking key sent as a Bearer token, or to any dashboard route, gets `401`.

**IDs** are UUIDs; a malformed ID returns `400`, an unknown one `404`.
**Timestamps** are ISO-8601 UTC strings.

## Implemented endpoints

| Phase | Method and path | Auth | Purpose |
|---|---|---|---|
| 1 | `GET /health` | none | Liveness |
| 1 | `GET /health/db` | none (see note) | Database readiness |
| 2 | `POST /auth/init` | `x-init-token` | Create the first administrator |
| 2 | `POST /auth/login` | none | Log in |
| 2 | `POST /auth/refresh` | refresh cookie | Rotate refresh token, new access token |
| 2 | `POST /auth/logout` | refresh cookie | End the login |
| 2 | `GET /auth/me` | access token | Current administrator |
| 2 | `POST /projects` | access token | Create a project |
| 2 | `GET /projects` | access token | List projects |
| 2 | `GET /projects/:projectId` | access token | Project details |
| 2 | `PATCH /projects/:projectId` | access token | Update, pause, resume, restore |
| 2 | `DELETE /projects/:projectId` | access token | Archive, or permanently delete |
| 2 | `POST /projects/:projectId/api-keys` | access token | Generate a tracking key |
| 2 | `GET /projects/:projectId/api-keys` | access token | List keys (no secrets) |
| 2 | `DELETE /projects/:projectId/api-keys/:keyId` | access token | Revoke a key |
| 2 | `GET /v1/verify` | `x-api-key` | Validate a tracking key |
| 3 | `POST /v1/collect` | `x-api-key` | Submit a batch of events |
| 5 | `GET /analytics/overview`, `GET /projects/:id/analytics/*` | access token | Reports (see Analytics section) |
| 6 | `GET /realtime` (WebSocket) | access token, sent as first message | Live events and active visitors |

Cross-cutting: security headers (Helmet), CORS limited to `CORS_ORIGINS`, global rate limit, stricter limit on auth routes (`AUTH_RATE_LIMIT_MAX`), body limit (`BODY_LIMIT_BYTES`, `413`), and `Authorization`/`Cookie`/`x-api-key`/`x-init-token` headers redacted from logs.

> `GET /health/db` reveals the PostgreSQL version and database/user names. Restrict or reduce it before exposing the API publicly (planned for Phase 9).

---

## Health

### `GET /health`
Liveness; never touches the database. **200** `{ "status": "ok", "service": "unified-analytics-api", "uptimeSeconds": 12, "timestamp": "…" }`

### `GET /health/db`
Readiness. **200** `status: "ok"` (connected, all 7 tables present) or `"degraded"` (connected, migrations missing; see `schema.missingTables`). **503** `DATABASE_UNAVAILABLE` if the database cannot be queried. Includes `database.sessionTimeZone` (must be `UTC`), `schema.migrationsApplied`, and pool statistics.

---

## Authentication

### `POST /auth/init`
Creates the first administrator. Works only while **no user exists**, and only with the secret `ADMIN_INIT_TOKEN` from `.env`, so nobody else can claim a newly deployed server.
- **Headers**: `x-init-token: <ADMIN_INIT_TOKEN>`
- **Body**: `{ "email": string(email, ≤320), "password": string(12-128 chars), "displayName"?: string(1-100) }`
- **201**: `{ "user": { id, email, displayName, createdAt, lastLoginAt } }`
- **Errors**: `403 INVALID_INIT_TOKEN` · `400 VALIDATION_ERROR` · `409 ALREADY_INITIALIZED` · `429`
- Two simultaneous requests cannot both succeed (database advisory lock).

### `POST /auth/login`
- **Body**: `{ "email": string, "password": string }` (email is case-insensitive)
- **200**: `{ "accessToken", "tokenType": "Bearer", "expiresIn": 900, "user": {…} }` plus a **`ua_refresh` cookie**: `HttpOnly; SameSite=Strict; Path=/auth; Secure` (Secure in production). Response has `Cache-Control: no-store`.
- **Errors**: `401 INVALID_CREDENTIALS` (identical for wrong password and unknown email, with similar response time) · `400` · `429`
- Keep the access token in memory (not localStorage). It lasts `ACCESS_TOKEN_TTL_SECONDS` (default 15 minutes).

### `POST /auth/refresh`
Exchanges the cookie for a new access token **and rotates the cookie**.
- **Auth**: `ua_refresh` cookie. If the request has an `Origin` header it must be in `CORS_ORIGINS` (`403 ORIGIN_NOT_ALLOWED`).
- **200**: same body as login, plus a new cookie.
- **Errors** (all `401`): `INVALID_REFRESH_TOKEN` (missing, unknown, expired) · `REFRESH_IN_PROGRESS` (that token was rotated in the last 10 seconds; harmless race, retry with the newest cookie) · `REFRESH_TOKEN_REUSED` (an old token was replayed later; **the whole login is revoked**) · `429`.

### `POST /auth/logout`
Revokes the login and clears the cookie. Always **204** (even with no cookie). Same Origin check as refresh.

### `GET /auth/me`
**Auth**: access token. **200** `{ "user": {…} }`. **401** `INVALID_TOKEN` for missing, expired, tampered or wrong-type tokens.

---

## Projects (all require an access token)

A project object: `{ id, name, slug, platform, status, allowedOrigins[], sessionTimeoutMinutes, activeWindowSeconds, createdBy, createdAt, updatedAt, archivedAt }`.

### `POST /projects` → **201** `{ "project": {…} }`
Body (unknown fields rejected):
| Field | Rules |
|---|---|
| `name` | required, 1-100 chars |
| `platform` | required: `website` \| `android` \| `ios` \| `react_native` |
| `slug` | optional, 2-63 chars, lowercase letters/digits/single hyphens. Generated from `name` if omitted (a random suffix is added on collision) |
| `allowedOrigins` | optional, ≤20 browser origins like `https://example.com` (no path, no trailing slash; `http` only for `localhost`/`127.0.0.1`); duplicates removed; **website projects only** |
| `sessionTimeoutMinutes` | optional integer 1-1440, default 30 |
| `activeWindowSeconds` | optional integer 10-3600, default 300 |

Errors: `400 VALIDATION_ERROR` · `409 SLUG_TAKEN` (explicit slug already used).

### `GET /projects?status=active|paused|archived|all`
Default (no `status`) lists active and paused projects. **200** `{ "projects": [...] }`, newest first. `400` for an unknown status.

### `GET /projects/:projectId` → **200** `{ "project" }` · `400` bad id · `404`

### `PATCH /projects/:projectId`
Partial update, at least one of: `name`, `status` (`active` \| `paused`), `allowedOrigins`, `sessionTimeoutMinutes`, `activeWindowSeconds`. `platform` and `slug` cannot be changed (rejected with 400).
- A **paused** project keeps its data but its tracking keys stop validating.
- An **archived** project accepts only `{"status":"active"}` (restore); other edits return `409 PROJECT_ARCHIVED`.
- Errors: `400` · `404` · `409 PROJECT_ARCHIVED`.

### `DELETE /projects/:projectId`
- **Archive** (default): **200** `{ "project" }` with `status: "archived"`. Keeps all data; tracking stops; hidden from the default list. Reversible.
- **Permanent delete**: `DELETE /projects/:id?permanent=true&confirmSlug=<the project's slug>` → **204**. Irreversibly deletes the project and **all** its keys, visitors, sessions and events. Only archived projects can be deleted (`409 NOT_ARCHIVED`); a wrong `confirmSlug` returns `400`.

---

## API keys

Key format: `ua_<8 chars>_<43 chars>`. Only a SHA-256 hash is stored; `prefix` (`ua_` + 8 chars) is the non-secret label.

### `POST /projects/:projectId/api-keys` (access token)
- **Body**: `{ "name": string(1-100), "expiresAt"?: ISO-8601 date-time in the future }`
- **201**: `{ "key": { id, projectId, name, prefix, status, createdAt, lastUsedAt, expiresAt, revokedAt }, "secret": "ua_…", "warning": "…" }`. **`secret` is shown only in this response.**
- **Errors**: `400` · `404` project · `409 PROJECT_ARCHIVED` · `409 KEY_LIMIT_REACHED` (max 10 active keys per project)

### `GET /projects/:projectId/api-keys` → **200** `{ "keys": [...] }`
`status` is `active` | `revoked` | `expired`. Never includes secrets or hashes.

### `DELETE /projects/:projectId/api-keys/:keyId` → **200** `{ "key" }` with `status: "revoked"`
Immediate. Repeating it is harmless. A key id that belongs to a *different* project returns `404`.

### `GET /v1/verify`
- **Auth**: header `x-api-key`.
- **200**: `{ "valid": true, "project": { id, name, platform } }`
- **401 `INVALID_API_KEY`**: for every failure (missing, malformed, unknown, revoked, expired, project paused or archived), with an identical body so callers learn nothing about why.
- Updates `lastUsedAt` (at most once a minute per key).
- Applies the same Origin rule as `/v1/collect` (below).

---

## Event collection (Phase 3)

### `POST /v1/collect`
- **Auth**: header `x-api-key` (a tracking key). Authentication runs *before* the body is read.
- **Origin rule**: a request **with** an `Origin` header (a browser) must come from an origin listed in the project's `allowedOrigins`, otherwise `403 ORIGIN_NOT_ALLOWED`. Mobile projects refuse browser origins. A request with **no** `Origin` (server, curl, mobile SDK) is allowed: the key is the credential. Origin is spoofable outside browsers; it protects against other *websites* using your key, not against someone who copied it.
- **CORS**: `/v1/*` answers preflights for any origin (a preflight cannot carry the key), without credentials. The real check happens on the actual request. The dashboard API keeps its own strict CORS.
- **Body** (JSON, `Content-Type: application/json`):

```json
{
  "anonymousId": "random id, 8-64 chars [A-Za-z0-9_-], generated by the SDK",
  "context": { "os": "Android", "osVersion": "14", "deviceType": "mobile", "browser": "…", "appVersion": "2.3.1", "language": "en-US" },
  "events": [
    {
      "eventId": "unique per event, 8-64 chars [A-Za-z0-9_-]",
      "type": "page_view | screen_view | click | navigation | app_lifecycle | custom",
      "name": "1-100 chars",
      "path": "required for page_view/screen_view, max 2048",
      "timestamp": "ISO-8601 with offset (optional, default: now)",
      "referrer": "optional URL",
      "utm": { "source": "…", "medium": "…", "campaign": "…" },
      "properties": { "any": "JSON object" }
    }
  ]
}
```

- **202**: `{ "accepted": n, "duplicates": n, "rejected": [ { "index", "eventId", "code", "message" } ] }`. Bad events are rejected **individually**; good ones in the same batch are still stored.
- **Event rejection codes**: `INVALID_EVENT`, `INVALID_PROPERTIES` (not an object, over 8 KiB, depth over 4, over 100 keys, NUL/lone surrogate), `SENSITIVE_PROPERTY` (keys like password/token/secret/apiKey/creditCard/ssn/cvv…, or values that look like card numbers), `TIMESTAMP_TOO_OLD` (over 7 days). Rejected values are never echoed back.
- **Request errors**: `400 VALIDATION_ERROR` (envelope; max 50 events per batch) · `401 INVALID_API_KEY` · `403 ORIGIN_NOT_ALLOWED` · `413` (body over `BODY_LIMIT_BYTES`) · `415` · `429` (`COLLECT_RATE_LIMIT_MAX` per client per window).
- **Retries**: do **not** retry 4xx (except 429). On 429/5xx/network failure, resend the **same** `eventId`s; duplicates are ignored, so retries are safe and never double count.
- **Timestamps**: more than 5 minutes in the future is clamped to now; older than 7 days is rejected.
- **Sessions**: an event joins the visitor's session if it falls within the project's `sessionTimeoutMinutes` of that session's activity window; otherwise a new session starts. Late, out-of-order events are placed correctly.
- **Privacy**: no IP address and no raw User-Agent are stored; website paths drop query strings and fragments; referrers keep origin + path only; country is recorded only when `TRUST_PROXY=true` and the proxy sends `cf-ipcountry` / `x-vercel-ip-country`.
- Unknown fields are ignored, so newer SDKs keep working.

---

## Analytics (Phase 5, all require an access token, read-only)

Tracking keys can **never** call these. Unknown project → `404`; malformed id, bad parameter or bad cursor → `400 VALIDATION_ERROR`/`BAD_REQUEST`. Archived projects stay readable.

**Common query parameters**

| Parameter | Meaning |
|---|---|
| `range` | `24h`, `7d` (default), `30d`, `90d`, `365d`, ending now |
| `from`, `to` | ISO-8601 with offset, instead of `range`. Half-open `[from, to)`. `to` defaults to now; `to` alone is an error; max span 366 days |
| `tz` | IANA time zone used to cut days/hours (default `UTC`), e.g. `Asia/Manila` |
| `limit` | 1-100 on ranked lists (default 10) and paged lists (default 25) |
| `cursor` | the `nextCursor` of the previous page (paged lists) |

Unknown query parameters are rejected, so typos do not silently change results.

| Endpoint | Returns |
|---|---|
| `GET /analytics/overview` | One row per non-archived project: `visitors`, `sessions`, `pageViews`, `events`, `activeVisitors` |
| `GET /projects/:id/analytics/summary` | `current` and `previous` (the equally long period before) with `visitors`, `newVisitors`, `sessions`, `pageViews`, `events`, `avgSessionSeconds`, `bounceRate` |
| `GET …/timeseries?interval=hour\|day` | `points[]`: `start` (UTC), `local` (in `tz`), `visitors`, `sessions`, `pageViews`, `events`; empty buckets are included. Default interval: hour up to 2 days, else day. Max 1000 buckets |
| `GET …/pages` | `pages[]`: `path`, `views`, `visitors`, `entries`, `exits` |
| `GET …/acquisition?by=referrer\|utm_source\|utm_medium\|utm_campaign` | `items[]`: `value` (`null` = direct / not set), `sessions`, `visitors` |
| `GET …/audience?by=device_type\|os\|browser\|country\|language\|app_version` | `items[]`: `value`, `visitors` (visitors' latest known attribute) |
| `GET …/events?type=` | `events[]`: `name`, `type`, `count`, `visitors` |
| `GET …/sessions` | Newest first, `sessions[]` + `nextCursor` |
| `GET …/sessions/:sessionId` | The session and its events in order (max 1000, `truncated` flag), with properties |
| `GET …/visitors` | `visitors[]` (internal id, first/last seen, device, country, `sessionCount`, `eventCount`) + `nextCursor`. **Anonymous ids are never returned.** |
| `GET …/active` | `activeVisitors` seen within the project's `activeWindowSeconds`, plus the pages they are on. (Live push arrives with Phase 6.) |

**Definitions** (so the numbers are reproducible)
- **Visitors**: distinct visitors with at least one session *starting* in the range. **New visitors**: visitors whose first event is in the range.
- **Sessions, duration, bounce, acquisition**: sessions are assigned to the range by their start time. Duration = last activity − start. A session is a **bounce** if it has at most one event. `bounceRate` is `null` with no sessions.
- **Page views / events / pages / top events**: counted per event by `occurredAt`. Page views are `page_view` and `screen_view` events.
- Distinct counts are per bucket and per list, so they are **not additive** across buckets or rows.
- Device and country come from the visitor record (latest value), not per event.

---

## Realtime (Phase 6): `GET /realtime` (WebSocket)

Pushes live events and "active visitors" to dashboards. Connect to `ws://localhost:3001/realtime` (`wss://` in production). Messages are JSON text, at most 4 KiB.

**Authentication.** Browsers cannot set an `Authorization` header on a WebSocket, and tokens in URLs leak into logs, so the token goes in the **first message**, within 5 seconds:

```json
{ "type": "auth", "token": "<access token>" }
```

Only dashboard access tokens work (never tracking keys). Browsers must connect from an origin listed in `CORS_ORIGINS` (`403` otherwise); clients without an `Origin` header (scripts) are allowed. A connection ends when its access token expires: send a fresh `auth` message (same user) before then to keep it open.

| Client → server | Meaning |
|---|---|
| `{"type":"auth","token":"…"}` | Authenticate, or renew with a new token |
| `{"type":"subscribe","projectId":"<uuid>"}` | Watch a project (max 20 per connection) |
| `{"type":"unsubscribe","projectId":"<uuid>"}` | Stop watching |
| `{"type":"ping"}` | Answered with `{"type":"pong"}` |

| Server → client | Meaning |
|---|---|
| `{"type":"auth_ok","expiresAt":"…"}` | Authenticated |
| `{"type":"subscribed","projectId"}` / `{"type":"unsubscribed","projectId"}` | Acknowledgements. A snapshot `active` message follows `subscribed` |
| `{"type":"active","projectId","windowSeconds","activeVisitors","pages":[{"path","visitors"}]}` | Visitors seen within the project's active window and where they are. Sent on subscribe, soon after new events arrive, and every few seconds **only when it changed** (so it also goes down when visitors leave) |
| `{"type":"event","projectId","event":{"type","name","path","occurredAt","visitorId","sessionId"}}` | A newly stored event. No properties are ever broadcast. Retried duplicates are not repeated; events more than 10 minutes old (offline queues) are stored but not announced |
| `{"type":"error","code","message"}` | `INVALID_MESSAGE`, `NOT_FOUND`, `TOO_MANY_SUBSCRIPTIONS`, `TOKEN_EXPIRED`, `INTERNAL_ERROR` |

**Close codes:** `4401` not authenticated / bad token / auth timeout · `4400` invalid message before authenticating · `4408` access token expired · `1008` more than 30 messages in 10 s · `1003` binary data · `1009` message too large · `503` (HTTP, before connecting) server at `REALTIME_MAX_CONNECTIONS`.

**Delivery guarantees.** Live messages are best effort: a slow client skips events (and is disconnected if it falls far behind), and nothing is replayed after a reconnect. Treat the stream as a live view; after (re)connecting, fetch totals from the Analytics endpoints. Messages are only sent after the data is committed.

**Scale limit.** The hub is in-process: it reaches dashboards connected to the same API process. One API instance is the supported setup; several instances would need a shared channel (planned for Phase 9).

---

## Not implemented yet

No new HTTP endpoints are planned for Phases 7-9 (dashboard, mobile SDKs, deployment). The mobile SDKs use `POST /v1/collect` as documented above.
