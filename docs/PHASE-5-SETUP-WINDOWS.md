# Phase 5: Analytics engine (Windows)

Phase 5 turns the stored events into numbers: totals, trends, top pages, traffic sources, devices, sessions. It adds read-only endpoints under `/projects/:id/analytics/*` and `/analytics/overview`. **No migration**: the Phase 1 indexes already cover the queries. Full reference: [API.md](API.md#analytics-phase-5-all-require-an-access-token-read-only).

## 1. Verify

From `unified-analytics\frontend`:

```powershell
npm run typecheck
npm test
```

Expected: no errors; the API suite and the SDK suite both end with `ℹ fail 0` (196 and 25 tests at the time of writing).

Optional load check (seeds about 300,000 events into the `_test` database and times every endpoint; takes about a minute):

```powershell
npm run test:perf -w @unified-analytics/api
```

It fails if any endpoint takes 2 seconds or more. It found one slow query during development (the visitors list), which was fixed.

## 2. Try it

With the API running (`npm run dev`) and some events collected (Phase 3 or 4):

```powershell
$api = 'http://localhost:3001'
$login = Invoke-RestMethod -Method Post "$api/auth/login" -ContentType 'application/json' `
  -Body (@{ email = 'you@example.com'; password = 'YOUR-PASSWORD' } | ConvertTo-Json)
$h = @{ Authorization = "Bearer $($login.accessToken)" }
$id = (Invoke-RestMethod "$api/projects" -Headers $h).projects[0].id

Invoke-RestMethod "$api/analytics/overview?range=7d" -Headers $h
Invoke-RestMethod "$api/projects/$id/analytics/summary?range=7d&tz=Asia/Manila" -Headers $h
(Invoke-RestMethod "$api/projects/$id/analytics/timeseries?range=7d&tz=Asia/Manila" -Headers $h).points
(Invoke-RestMethod "$api/projects/$id/analytics/pages" -Headers $h).pages
(Invoke-RestMethod "$api/projects/$id/analytics/acquisition?by=referrer" -Headers $h).items
Invoke-RestMethod "$api/projects/$id/analytics/active" -Headers $h
```

Things to notice:
- `summary` also returns `previous`, the period of the same length just before, so the dashboard can show "up 12%".
- `tz=Asia/Manila` makes days start at local midnight. The same events land on different days than with `UTC`.
- `acquisition` shows `value: null` for direct visits.
- Never put your access token in a URL; use the `Authorization` header as above.

## 3. How the numbers are defined

Read the **Definitions** list in the API reference once. The two that surprise people:
- A **bounce** is a session with at most one event (not "one page view").
- Visitors are **not additive**: 100 visitors on Monday and 100 on Tuesday can be 100 distinct people.

## 4. Known limitations

- No caching or pre-aggregated rollup tables. Queries read the raw tables, which the load check shows is fine at 300k events; revisit if you reach tens of millions of events (Phase 9).
- Device and country reflect the visitor's latest value, not the value at the time of each session.
- The "active now" count reads the visitor's last-seen time; live pushing to the dashboard comes in Phase 6.
- Sessions that start before `from` but continue inside the range are counted in the earlier range.
- No funnels, retention cohorts, or per-property breakdowns yet.
