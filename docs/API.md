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
- Browser SDKs cannot call this cross-origin yet; per-project CORS arrives with event collection in Phase 3.

---

## Planned (NOT implemented yet)

| Phase | Area | Endpoints (planned) |
|---|---|---|
| 3 | Tracking | `POST /v1/collect` (batched events; tracking key auth; visitors and sessions; deduplication by `event_id`; per-project CORS) |
| 5 | Analytics | `GET /analytics/overview`, `GET /projects/:id/analytics/{summary,visitors,sessions,events,timeseries,active}` |
| 6 | Realtime | `GET /realtime` (WebSocket upgrade, authenticated; project subscriptions; live events and active-user counts) |

The full specification of each group is written in the phase that implements it.
