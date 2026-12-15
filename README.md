# Unified Analytics Platform

A private, self-hosted analytics system for monitoring visitors, sessions, events and live activity across your own websites and mobile apps from one dashboard.

**Status: Phases 1 to 7 complete.** Nothing beyond the items marked ✅ exists yet.

| Phase | Scope | Status |
|---|---|---|
| 1 | Monorepo, Fastify API, PostgreSQL, Drizzle schema + migration, health checks | ✅ implemented and tested |
| 2 | Auth, admin init, project CRUD, API keys | ✅ implemented and tested |
| 3 | Event collection (`POST /v1/collect`, visitors, sessions, dedupe) | ✅ implemented and tested |
| 4 | Web SDK (`packages/web-sdk`) | ? implemented and tested |
| 5 | Analytics engine (`/projects/:id/analytics/*`) | ✅ implemented and tested |
| 6 | Realtime (`GET /realtime` WebSocket) | ✅ implemented and tested |
| 7 | React dashboard (`apps/dashboard`) | ✅ implemented and tested |
| 8 | Mobile SDKs | not started |
| 9 | Deployment and optimization | not started |

## Architecture

```
 Websites / Android / iOS / React Native
            │  (Tracking SDKs or HTTP API, project API key)
            ▼
   Fastify API  (apps/api)  ──────────────►  PostgreSQL
     ├─ collection  (public, key-authenticated, write-only)
     ├─ dashboard API (admin-authenticated, read/manage)
     └─ realtime (WebSocket, admin-authenticated)
            │
            ▼
   Analytics services (SQL aggregation)  ──►  React dashboard (apps/dashboard, Vercel)
```

Key decisions:

- **Two kinds of credentials, never mixed.** Tracking API keys (embedded in public apps) can only submit events for their own project. Dashboard login (Argon2id + short-lived tokens) is the only way to read data or manage projects.
- **Project isolation is enforced by the database**, not just by application code (composite foreign keys; see `docs/DATABASE.md`).
- **Modular monolith.** One deployable API, split into modules (`auth`, `projects`, `api-keys`, `visitors`, `sessions`, `events`, `analytics`, `realtime`) so a part can be extracted later.
- **Frontend and backend deploy independently**: the dashboard is a static Vite build (Vercel); the API is a long-running Node process (needed for WebSockets) behind its own domain.
- **No multi-tenant machinery**: no organizations, billing or per-customer admin. `project_id` scoping keeps that door open.

## Repository layout

```
unified-analytics/
├── apps/
│   ├── api/                      Fastify + Drizzle backend
│   │   ├── src/
│   │   │   ├── config/           env.ts: validated configuration (Zod)
│   │   │   ├── db/               client.ts (pool + Drizzle), schema/*.ts
│   │   │   ├── plugins/          db.ts (Fastify plugin)
│   │   │   ├── middleware/       (Phase 2+)
│   │   │   ├── modules/          health/ ✅, others are empty placeholders
│   │   │   ├── utils/
│   │   │   ├── app.ts            buildApp(): assembles the server
│   │   │   └── server.ts         starts it, handles shutdown
│   │   ├── drizzle/              generated SQL migrations (committed)
│   │   ├── tests/                node:test suites
│   │   ├── drizzle.config.ts
│   │   └── .env.example
│   └── dashboard/                (Phase 7)
├── packages/                     web-sdk, react-sdk, react-native-sdk, android-sdk, ios-sdk, shared (later phases)
├── infrastructure/database/      schema.sql (read-only reference snapshot)
├── docs/                         setup guide, database design, API reference
├── tsconfig.base.json            shared TypeScript settings
└── package.json                  npm workspaces root
```

Changes from the suggested layout, and why:
- **Migrations live in `apps/api/drizzle/`**, not `infrastructure/database/migrations/`. Drizzle Kit generates and reads them there; keeping a second copy would create two sources of truth. The infrastructure folder holds a generated reference `schema.sql` instead.
- Added `tsconfig.base.json` (shared strict settings), `docs/`, and `modules/health/`.

## Quick start

Full Windows walkthrough (PostgreSQL, pgAdmin, verification): **[docs/PHASE-1-SETUP-WINDOWS.md](docs/PHASE-1-SETUP-WINDOWS.md)**.

```powershell
# from the repository root, after creating the database (see the guide)
npm install
Copy-Item apps\api\.env.example apps\api\.env      # then edit DATABASE_URL
npm run db:migrate
npm run dev
```

In another window:

```powershell
Invoke-RestMethod http://localhost:3001/health/db | ConvertTo-Json -Depth 5
```

## Commands (run from the repository root)

| Command | What it does |
|---|---|
| `npm run dev` | Start the API with auto-reload |
| `npm run build` / `npm start` | Compile to `apps/api/dist` / run the compiled server |
| `npm run typecheck` | TypeScript check without emitting files |
| `npm test` | Unit and database integration tests (needs `DATABASE_URL`; DB tests are skipped without it) |
| `npm run db:generate -- --name=x` | Create a migration from schema changes |
| `npm run db:migrate` | Apply pending migrations |
| `npm run db:studio` | Drizzle's browser data viewer |

## Documentation

- [Windows setup and verification (Phase 1)](docs/PHASE-1-SETUP-WINDOWS.md)
- [Auth, projects and API keys: setup and hands-on tour (Phase 2)](docs/PHASE-2-SETUP-WINDOWS.md)
- [Event collection: hands-on tour (Phase 3)](docs/PHASE-3-SETUP-WINDOWS.md)
- [Web SDK: hands-on tour (Phase 4)](docs/PHASE-4-SETUP-WINDOWS.md)
- [Analytics endpoints: hands-on tour (Phase 5)](docs/PHASE-5-SETUP-WINDOWS.md)
- [Realtime (WebSocket): hands-on tour (Phase 6)](docs/PHASE-6-SETUP-WINDOWS.md)
- [Dashboard: run it and tour it (Phase 7)](docs/PHASE-7-SETUP-WINDOWS.md)
- [Database design](docs/DATABASE.md)
- [API reference](docs/API.md)

## Rules of the repo

- Never commit `.env`. Only `.env.example` is tracked.
- No Docker or containers anywhere in this project.
- Never edit an applied migration; add a new one.

