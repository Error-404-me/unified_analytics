<#
  Adds JWT_SECRET and ADMIN_INIT_TOKEN to apps\api\.env using a cryptographically
  secure random generator. Existing real values are never overwritten; only missing
  keys or "CHANGE_ME..." placeholders are filled in. Secrets are NOT printed.

  Run from the repository root:
    powershell -ExecutionPolicy Bypass -File apps\api\scripts\add-auth-secrets.ps1
#>
$ErrorActionPreference = 'Stop'

$envPath = Join-Path (Split-Path -Parent $PSScriptRoot) '.env'
if (-not (Test-Path $envPath)) { throw ".env not found at $envPath. Run setup-local-db.ps1 first." }

function New-Secret([int]$ByteCount) {
  $bytes = New-Object byte[] $ByteCount
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  # base64url: only letters, digits, "-" and "_" (safe inside .env files)
  return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

$text = Get-Content -Raw $envPath
$changed = @()

foreach ($entry in @(
    @{ Key = 'JWT_SECRET'; Bytes = 48 },
    @{ Key = 'ADMIN_INIT_TOKEN'; Bytes = 24 }
  )) {
  $key = $entry.Key
  $pattern = "(?m)^$key=(.*)$"
  $match = [regex]::Match($text, $pattern)
  if ($match.Success) {
    $value = $match.Groups[1].Value.Trim()
    if ($value -eq '' -or $value.StartsWith('CHANGE_ME')) {
      $text = [regex]::Replace($text, $pattern, "$key=$(New-Secret $entry.Bytes)")
      $changed += "$key (generated)"
    }
  } else {
    if (-not $text.EndsWith("`n")) { $text += "`n" }
    $text += "$key=$(New-Secret $entry.Bytes)`n"
    $changed += "$key (added)"
  }
}

if ($changed.Count -gt 0) {
  [IO.File]::WriteAllText($envPath, $text, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host ("Updated .env: " + ($changed -join ', '))
  Write-Host 'Open apps\api\.env to read ADMIN_INIT_TOKEN (you need it once, to create your admin account).'
} else {
  Write-Host '.env already has real values for JWT_SECRET and ADMIN_INIT_TOKEN. Nothing changed.'
}
