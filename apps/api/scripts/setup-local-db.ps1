<#
  Sets up the local PostgreSQL database for Unified Analytics using psql only
  (no pgAdmin needed).

  What it does:
    1. Finds psql.exe in C:\Program Files\PostgreSQL\<version>\bin
    2. Asks for the "postgres" administrator password and a NEW password for
       the limited "analytics_app" login (typed hidden; never stored in this file)
    3. Creates (or updates) the analytics_app role and the unified_analytics database
    4. Tests the new login
    5. Writes apps\api\.env with a correctly URL-encoded DATABASE_URL
       (skips this if .env already exists, unless you pass -Force)

  Run from the repository root:
    powershell -ExecutionPolicy Bypass -File apps\api\scripts\setup-local-db.ps1
#>
param(
  [string]$Database = 'unified_analytics',
  [string]$AppRole = 'analytics_app',
  [int]$Port = 5432,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

# --- Locate psql -------------------------------------------------------------
$psqlFile = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' -ErrorAction SilentlyContinue |
  Sort-Object { [int]$_.Directory.Parent.Name } -Descending |
  Select-Object -First 1
if (-not $psqlFile) { throw 'psql.exe not found under C:\Program Files\PostgreSQL. Is PostgreSQL installed?' }
$psql = $psqlFile.FullName
Write-Host "Using $psql"

function Read-Secret([string]$Prompt) {
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

$adminPassword = Read-Secret 'Password of the PostgreSQL "postgres" administrator'
$appPassword = Read-Secret "NEW password for the $AppRole login (12+ characters)"
if ($appPassword.Length -lt 12) { throw 'Choose an app password with at least 12 characters.' }

# Runs SQL (sent through stdin so passwords never appear in the process list).
function Invoke-Psql {
  param([string]$Sql, [string]$User, [string]$Password, [string]$Db = 'postgres', [switch]$Scalar)
  $psqlArgs = @('-h', 'localhost', '-p', "$Port", '-U', $User, '-d', $Db, '-X', '-q', '-v', 'ON_ERROR_STOP=1')
  if ($Scalar) { $psqlArgs += @('-t', '-A') }
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $env:PGPASSWORD = $Password
  try {
    $output = $Sql | & $psql @psqlArgs 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "psql failed: $($output -join ' ')" }
    return ($output -join "`n").Trim()
  }
  finally {
    Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
    $ErrorActionPreference = $previousPreference
  }
}

# --- Role --------------------------------------------------------------------
$escaped = $appPassword.Replace("'", "''")
$roleExists = Invoke-Psql -User 'postgres' -Password $adminPassword -Scalar `
  -Sql "SELECT 1 FROM pg_roles WHERE rolname = '$AppRole';"
if ($roleExists -eq '1') {
  Write-Host "Role $AppRole already exists: updating its password."
  Invoke-Psql -User 'postgres' -Password $adminPassword -Sql "ALTER ROLE $AppRole WITH LOGIN PASSWORD '$escaped';" | Out-Null
} else {
  Write-Host "Creating role $AppRole."
  Invoke-Psql -User 'postgres' -Password $adminPassword -Sql "CREATE ROLE $AppRole WITH LOGIN PASSWORD '$escaped';" | Out-Null
}

# --- Database ----------------------------------------------------------------
$dbExists = Invoke-Psql -User 'postgres' -Password $adminPassword -Scalar `
  -Sql "SELECT 1 FROM pg_database WHERE datname = '$Database';"
if ($dbExists -eq '1') {
  Write-Host "Database $Database already exists (left unchanged)."
} else {
  Write-Host "Creating database $Database owned by $AppRole."
  Invoke-Psql -User 'postgres' -Password $adminPassword -Sql "CREATE DATABASE $Database OWNER $AppRole;" | Out-Null
}

# --- Verify the new login ----------------------------------------------------
$check = Invoke-Psql -User $AppRole -Password $appPassword -Db $Database -Scalar `
  -Sql 'SELECT current_user || '' @ '' || current_database() || '' | encoding='' || pg_encoding_to_char(encoding) FROM pg_database WHERE datname = current_database();'
Write-Host "Login test OK: $check"
if ($check -notmatch 'encoding=UTF8') {
  Write-Warning 'The database encoding is not UTF8. Tell Claude before running migrations.'
}

# --- Write apps\api\.env -----------------------------------------------------
$apiDir = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $apiDir '.env'
$examplePath = Join-Path $apiDir '.env.example'
if ((Test-Path $envPath) -and -not $Force) {
  Write-Warning ".env already exists, so I did not change it. Re-run with -Force to overwrite it."
} else {
  $encoded = [uri]::EscapeDataString($appPassword)
  $url = "postgresql://${AppRole}:${encoded}@localhost:${Port}/${Database}"
  $text = Get-Content -Raw $examplePath
  $text = $text -replace '(?m)^DATABASE_URL=.*$', "DATABASE_URL=$url"
  [IO.File]::WriteAllText($envPath, $text, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Wrote $envPath (DATABASE_URL contains your password; this file is git-ignored)."
}

Write-Host ''
Write-Host 'Done. Next: npm run db:migrate   then   npm test'
