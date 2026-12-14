# Phase 1 setup on Windows (no Docker)

Everything below runs directly on Windows. Commands are for **PowerShell**.

> **How this was tested.** The code, migration, tests and health endpoints were run
> against a real PostgreSQL 16 server on Linux (all 23 automated tests passed). The Windows
> installer steps below follow the official EDB/PostgreSQL installer but were **not**
> executed on Windows by me, so if a screen looks different, trust the screen and tell me.

---

## 1. Install the tools

### 1.1 Node.js (LTS)

1. Open <https://nodejs.org> and download the **LTS** installer (Node 24 LTS recommended; Node 22 also works. The project requires 22 or newer).
2. Run the installer with the default options.
3. Open a **new** PowerShell window and verify:

```powershell
node -v
npm -v
```

Expected: a version starting with `v22.` or higher (for example `v24.x.x`), and an npm version such as `10.x` or `11.x`.

If PowerShell says *"running scripts is disabled on this system"* when you run `npm`, run this once and retry:

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

### 1.2 Git

Install **Git for Windows** from <https://git-scm.com/download/win> (defaults are fine), then:

```powershell
git --version
```

---

## 2. Install PostgreSQL and pgAdmin 4

PostgreSQL is the database server. pgAdmin 4 is a separate graphical tool for looking at it. The official Windows installer bundles both.

### 2.1 Download

1. Go to <https://www.postgresql.org/download/windows/>.
2. Click **Download the installer** (it is hosted by EDB, the company that builds the official Windows installer).
3. Choose the newest stable major version for Windows x86-64. Any current supported version works; the schema only uses features available since PostgreSQL 13.

### 2.2 Install

Run the installer and step through the wizard:

| Screen | What to choose |
|---|---|
| Installation Directory | Keep the default (`C:\Program Files\PostgreSQL\<version>`). |
| Select Components | Keep **PostgreSQL Server**, **pgAdmin 4** and **Command Line Tools** ticked. Stack Builder is optional; untick it. |
| Data Directory | Keep the default. |
| **Password** | This is the password for the database administrator account named `postgres`. Choose a strong one and **save it in a password manager**. You cannot recover it later without editing server files. |
| Port | Keep `5432`. |
| Locale | Keep the default locale. |

Finish the installation. If you are offered Stack Builder at the end, untick it and click Finish.

If Windows Defender Firewall asks about `postgres.exe`, you only need **private network** access for local development; you can cancel if you only connect from this computer.

### 2.3 Verify the server is running

The installer registers a Windows service named like `postgresql-x64-18` (the number is the version).

```powershell
Get-Service -Name "postgresql*"
```

Expected: one line with `Status` = **Running**.

If it says `Stopped`, start it (replace the name with yours):

```powershell
Start-Service "postgresql-x64-18"
```

Check that something is listening on port 5432:

```powershell
Test-NetConnection -ComputerName localhost -Port 5432
```

Expected: `TcpTestSucceeded : True`.

### 2.4 Make `psql` easy to run (optional but useful)

`psql` is PostgreSQL's command-line client. Add its folder to this PowerShell session's PATH (adjust `18` to your version):

```powershell
$env:Path += ";C:\Program Files\PostgreSQL\18\bin"
psql --version
```

Expected: `psql (PostgreSQL) 18.x`. This PATH change only lasts for the current window; that is fine for now.

Test logging in as the administrator (it prompts for the password you chose):

```powershell
psql -h localhost -U postgres -c "SELECT version();"
```

Expected: one row starting with `PostgreSQL 18...`.

---

## 3. Create the application login and the database in pgAdmin 4

**Why not just use `postgres`?** `postgres` can do anything to every database. The API should connect with a limited account that owns only the `unified_analytics` database. If that password ever leaks, the damage is contained.

### 3.1 Open pgAdmin and connect

1. Start menu → **pgAdmin 4**. The first launch asks you to set a **master password**. This only protects pgAdmin's own saved passwords; it is not the `postgres` password.
2. In the left tree, expand **Servers** → **PostgreSQL 18** and enter the `postgres` password when asked. Tick *Save Password* if you like.

Expected: the server icon turns active and you can expand **Databases**, **Login/Group Roles**.

### 3.2 Create the `analytics_app` login role

1. Right-click **Login/Group Roles** → **Create** → **Login/Group Role…**
2. **General** tab: Name = `analytics_app`
3. **Definition** tab: type a strong password (save it in your password manager).
4. **Privileges** tab: **Can login?** = Yes. Leave everything else No.
5. **Save**.

### 3.3 Create the `unified_analytics` database

1. Right-click **Databases** → **Create** → **Database…**
2. **General** tab: Database = `unified_analytics`, Owner = `analytics_app`
3. **Save**.

Expected: `unified_analytics` appears under **Databases**.

### 3.4 Same thing in SQL (alternative)

Right-click the `postgres` database → **Query Tool**, then run (use your own password):

```sql
CREATE ROLE analytics_app LOGIN PASSWORD 'choose-a-strong-password';
CREATE DATABASE unified_analytics OWNER analytics_app;
```

Expected: `CREATE ROLE` and `CREATE DATABASE` messages.

### 3.4b Prove the new login works

```powershell
psql -h localhost -U analytics_app -d unified_analytics -c "SELECT current_user, current_database();"
```

Expected: a row `analytics_app | unified_analytics`.

---

## 4. Get the project running

From the folder where you keep projects:

```powershell
cd path\to\unified-analytics        # the repository root (contains package.json)
npm install
```

Expected: ends with `added ... packages` and no `ERR!` lines.

### 4.1 Configure environment variables

```powershell
Copy-Item apps\api\.env.example apps\api\.env
notepad apps\api\.env
```

Edit `DATABASE_URL`. Format: `postgresql://USER:PASSWORD@HOST:PORT/DATABASE`

```
DATABASE_URL=postgresql://analytics_app:YOUR_PASSWORD@localhost:5432/unified_analytics
```

If your password contains special characters (`@ : / # ? % space`), URL-encode it. PowerShell can do that for you:

```powershell
[uri]::EscapeDataString('my p@ss/word')
# -> my%20p%40ss%2Fword
```

`.env` is ignored by Git, so your password is never committed. Never paste it into chat, issues or screenshots.

### 4.2 Check the connection **before** migrating

```powershell
npm run dev
```

Expected log lines: `Server listening at http://127.0.0.1:3001`.

In a **second** PowerShell window (note: use `curl.exe` or `Invoke-RestMethod`; plain `curl` in PowerShell is a different command):

```powershell
Invoke-RestMethod http://localhost:3001/health
Invoke-RestMethod http://localhost:3001/health/db | ConvertTo-Json -Depth 5
```

Expected for `/health`: `status : ok`.

Expected for `/health/db` **before** migrations: `status` is **`degraded`**, `database.connected` is `true`, and `schema.missingTables` lists all six tables. That means PostgreSQL is reachable and the schema simply does not exist yet.

If instead you get **HTTP 503** (`DATABASE_UNAVAILABLE`), look at the first window's log. Common causes: wrong password in `.env`, service not running, wrong database name, unencoded special characters in the password.

Stop the server with `Ctrl+C` in the first window.

---

## 5. Run the migration

A *migration* is a versioned SQL file that changes the database structure. Drizzle Kit remembers which migrations ran (in a table named `drizzle.__drizzle_migrations`), so running it twice is safe.

The first migration is already generated and committed at `apps/api/drizzle/0000_init_schema.sql`.

```powershell
npm run db:migrate
```

Expected: `[✓] migrations applied successfully!`

> **If the command prints nothing useful and exits silently**, Drizzle Kit could not connect (it is known to do this on a wrong password). Test the same URL with `psql` as in step 3.4b.

### 5.1 Verify with psql

```powershell
psql -h localhost -U analytics_app -d unified_analytics -c "\dt"
```

Expected: six tables: `events`, `project_api_keys`, `projects`, `sessions`, `users`, `visitors`.

### 5.2 Verify in pgAdmin

Servers → PostgreSQL → Databases → `unified_analytics` → Schemas → `public` → **Tables**. Right-click **Tables** → **Refresh** if it looks empty.

Expected: the same six tables. There is also a `drizzle` schema holding `__drizzle_migrations`.

### 5.3 Verify through the API

Start the API again (`npm run dev`) and call `/health/db`. Expected: `status` is **`ok`**, `schema.missingTables` is `[]`, `schema.migrationsApplied` is `1`, `database.sessionTimeZone` is `UTC`.

---

## 6. Run the automated tests

```powershell
npm run typecheck
npm test
```

Expected: `# pass 23` and `# fail 0`. The integrity tests run inside a transaction that is rolled back, so they leave no data behind.

---

## 7. Running a migration file by hand (for learning only)

You *can* execute the SQL yourself, either in pgAdmin (**Query Tool → Open File → pick the `.sql` → F5**) or:

```powershell
psql -h localhost -U analytics_app -d unified_analytics -f apps\api\drizzle\0000_init_schema.sql
```

This works on an **empty** database (I tested it). But Drizzle will not know the migration ran, because only `npm run db:migrate` records it in `__drizzle_migrations`. A later `db:migrate` would then try to create the tables again and fail. **Pick one method per database.** Use `npm run db:migrate` as the normal workflow.

---

## 8. Everyday workflow when the schema changes

1. Edit the TypeScript schema in `apps/api/src/db/schema/`.
2. `npm run db:generate -- --name=describe_the_change` creates a new numbered SQL file in `apps/api/drizzle/`.
3. **Read the generated SQL.** Never apply a migration you have not read.
4. `npm run db:migrate` applies it.
5. Commit the schema change **and** the new `drizzle/` files together.

Never edit a migration that has already been applied or committed; create a new one instead. Back up before destructive changes (`DROP`, column type changes).

---

## 9. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `password authentication failed for user "analytics_app"` | Wrong password in `.env`, or special characters not URL-encoded. |
| `database "unified_analytics" does not exist` | Step 3.3 not done, or typo in `DATABASE_URL`. |
| `ECONNREFUSED` / `/health/db` returns 503 | Service stopped (`Start-Service`), or wrong port. |
| `permission denied for schema public` | The database owner is not `analytics_app`. In pgAdmin: right-click the database → Properties → Owner. |
| `EADDRINUSE :::3001` | Something else uses the port; change `PORT` in `.env`. |
| `Invalid environment configuration` | A `.env` value failed validation; the message names the field (never the secret). |
| `npm : File ... npm.ps1 cannot be loaded` | Run the `Set-ExecutionPolicy` command from step 1.1. |
