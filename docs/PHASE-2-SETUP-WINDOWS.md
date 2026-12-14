# Phase 2: auth, projects and API keys (Windows)

Run everything from the repository root (the folder containing `package.json`) in PowerShell.

## 1. One-time setup

```powershell
npm install                                   # picks up the new dependencies
powershell -ExecutionPolicy Bypass -File apps\api\scripts\add-auth-secrets.ps1
npm run db:migrate                            # adds the refresh_tokens table
```

`add-auth-secrets.ps1` writes random `JWT_SECRET` and `ADMIN_INIT_TOKEN` values into `apps\api\.env` (it never overwrites real values and never prints them). Open `.env` in an editor to read `ADMIN_INIT_TOKEN`; you need it once.

Requires **Node 24.7 or newer** (built-in Argon2id). Check with `node -v`.

## 2. Create the test database (needed for `npm test`)

The tests create and delete data, so they run on a **separate** database and refuse to touch any database whose name does not end in `_test`. Create it once (it asks for the `postgres` administrator password):

```powershell
& "C:\Program Files\PostgreSQL\19\bin\psql.exe" -h localhost -U postgres -c "CREATE DATABASE unified_analytics_test OWNER analytics_app;"
```

Adjust `19` to your PostgreSQL version. The tests migrate this database automatically.

```powershell
npm run typecheck
npm test
```

Expected: `pass 85`, `fail 0`.

## 3. Try the API by hand

Terminal 1:

```powershell
npm run dev
```

Terminal 2 (same repository folder). First create your administrator account, once:

```powershell
$base = 'http://localhost:3001'
$initToken = ((Get-Content apps\api\.env) | Where-Object { $_ -like 'ADMIN_INIT_TOKEN=*' }) -replace '^ADMIN_INIT_TOKEN=', ''
$email = 'you@example.com'
$secure = Read-Host 'Choose a dashboard password (12+ characters)' -AsSecureString
$pw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))

Invoke-RestMethod -Method Post "$base/auth/init" -Headers @{ 'x-init-token' = $initToken } `
  -ContentType 'application/json' -Body (@{ email = $email; password = $pw; displayName = 'Me' } | ConvertTo-Json)
```

Expected: a `user` object. Running it again returns `409 ALREADY_INITIALIZED`.

Log in (`-SessionVariable` keeps the refresh cookie):

```powershell
$login = Invoke-RestMethod -Method Post "$base/auth/login" -SessionVariable web `
  -ContentType 'application/json' -Body (@{ email = $email; password = $pw } | ConvertTo-Json)
$h = @{ Authorization = "Bearer $($login.accessToken)" }
Invoke-RestMethod "$base/auth/me" -Headers $h
```

Create a project, then a tracking key for it:

```powershell
$p = Invoke-RestMethod -Method Post "$base/projects" -Headers $h -ContentType 'application/json' `
  -Body (@{ name = 'My Portfolio'; platform = 'website'; allowedOrigins = @('https://example.com') } | ConvertTo-Json)
$p.project

$k = Invoke-RestMethod -Method Post "$base/projects/$($p.project.id)/api-keys" -Headers $h -ContentType 'application/json' `
  -Body (@{ name = 'production site' } | ConvertTo-Json)
$k.secret        # copy it now: it is never shown again
Invoke-RestMethod "$base/v1/verify" -Headers @{ 'x-api-key' = $k.secret }
```

Other things to try:

```powershell
Invoke-RestMethod "$base/projects" -Headers $h                                   # list
Invoke-RestMethod "$base/projects/$($p.project.id)/api-keys" -Headers $h         # keys, no secrets
Invoke-RestMethod -Method Post "$base/auth/refresh" -WebSession $web             # rotate the cookie
Invoke-RestMethod -Method Delete "$base/projects/$($p.project.id)/api-keys/$($k.key.id)" -Headers $h   # revoke
Invoke-RestMethod "$base/v1/verify" -Headers @{ 'x-api-key' = $k.secret }        # now fails with 401
```

A tracking key ships inside your websites and apps, so treat it as semi-public. It can only ever write events for its own project; it cannot read data or reach any dashboard route.

## 4. Security notes and honest limitations

- **Access tokens** are stateless and cannot be revoked before they expire (default 15 minutes). Logging out revokes the refresh token immediately, so the session cannot be renewed.
- **Refresh tokens** rotate on every use; replaying an old token after 10 seconds revokes the whole login.
- **Rate limits** are held in memory per server process. That is fine for one server; with several instances you would need a shared store such as Redis.
- **Single administrator**: "project-level authorization" currently means "logged in as the administrator". Every query is still scoped by the project in the URL, and the database enforces project isolation. Per-project roles are a future extension.
- The init token only protects the *first* account creation. The endpoint is closed once a user exists.
- Never commit `.env`; never paste it into chats or screenshots.
