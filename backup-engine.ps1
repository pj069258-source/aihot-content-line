# Back up the AIHOT engine database locally, with verification and pruning.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File backup-engine.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File backup-engine.ps1 -Keep 30
#   powershell -NoProfile -ExecutionPolicy Bypass -File backup-engine.ps1 -Status
#
# Why this exists: the engine's own backup (packages/backend/src/operations/backup.ts)
# needs object-store credentials (DB_BACKUP_STORE_*). Checking the live instance:
# those are all commented out, .data/backups does not exist, ops.backup has never run,
# and there is no backup.last row. The engine treats "not configured" as normal, so
# nothing warns you. The valuable, non-regenerable part is the report archive
# (daily/weekly/monthly) - articles can be re-crawled, editorials cannot.
#
# This script needs no cloud account. It uses pg_dump -Fc (custom format), then
# VERIFIES the archive by reading its table of contents with pg_restore --list,
# because an unverified dump is not a backup.
#
# ASCII only on purpose: a .ps1 with non-ASCII needs a UTF-8 BOM or Windows
# PowerShell 5.1 misreads it (a trap this project already hit).
param(
  [int]$Keep = 14,
  [string]$BackupDir = 'C:\Users\Jason\aihot-backups',
  [switch]$Status
)

$ErrorActionPreference = 'Stop'

$pgBin = 'C:\Users\Jason\pgsql17\pgsql\bin'
$envFile = 'C:\Users\Jason\aihot\.env'

# Read the connection string from .env so the password lives in exactly one place.
if (-not (Test-Path $envFile)) { Write-Host "FAIL  cannot find $envFile"; exit 1 }
$line = Get-Content $envFile -Encoding UTF8 | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' } | Select-Object -First 1
if (-not $line) { Write-Host "FAIL  DATABASE_URL not found in .env"; exit 1 }
$url = ($line -replace '^\s*DATABASE_URL\s*=\s*', '').Trim().Trim('"')
# postgres://user:pass@host:port/db
$m = [regex]::Match($url, '^postgres(?:ql)?://([^:]+):([^@]+)@([^:/]+):(\d+)/(.+)$')
if (-not $m.Success) { Write-Host "FAIL  cannot parse DATABASE_URL"; exit 1 }
$dbUser = $m.Groups[1].Value
$dbPass = $m.Groups[2].Value
$dbHost = $m.Groups[3].Value
$dbPort = $m.Groups[4].Value
$dbName = $m.Groups[5].Value

function Get-Backups {
  if (-not (Test-Path $BackupDir)) { return @() }
  return @(Get-ChildItem $BackupDir -Filter 'aihot-*.dump' -File | Sort-Object LastWriteTime -Descending)
}

if ($Status) {
  Write-Host "backup dir : $BackupDir"
  if (-not (Test-Path $BackupDir)) {
    Write-Host "state      : NEVER BACKED UP (directory does not exist)"
    exit 1
  }
  $all = Get-Backups
  if (-not $all.Count) { Write-Host "state      : NEVER BACKED UP (no dumps)"; exit 1 }
  $last = $all[0]
  $ageH = [math]::Round(((Get-Date) - $last.LastWriteTime).TotalHours, 1)
  Write-Host ("count      : {0}" -f $all.Count)
  Write-Host ("latest     : {0}  ({1} MB, {2} h ago)" -f $last.Name, [math]::Round($last.Length / 1MB, 2), $ageH)
  if ($ageH -gt 48) { Write-Host "state      : STALE (older than 48h)"; exit 1 }
  Write-Host "state      : OK"
  exit 0
}

New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
# Seconds in the name on purpose: with minute resolution, two runs inside the same
# minute overwrite each other, so "how many backups do I have" becomes unanswerable
# (and the pruning below can never be exercised). Growth is bounded by -Keep.
$stamp = (Get-Date).ToString('yyyy-MM-dd-HHmmss')
$dest = Join-Path $BackupDir "aihot-$stamp.dump"

$env:PGPASSWORD = $dbPass
$env:PGCLIENTENCODING = 'UTF8'

Write-Host "dumping $dbName@$dbHost`:$dbPort -> $dest"
& (Join-Path $pgBin 'pg_dump.exe') -h $dbHost -p $dbPort -U $dbUser -d $dbName -Fc -f $dest
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $dest)) {
  Write-Host "FAIL  pg_dump failed (exit $LASTEXITCODE)"
  exit 1
}

# An unverified dump is not a backup: read the archive's table of contents.
$toc = & (Join-Path $pgBin 'pg_restore.exe') --list $dest 2>&1
$tables = @($toc | Where-Object { $_ -match 'TABLE DATA' }).Count
$reports = @($toc | Where-Object { $_ -match 'reports' }).Count
Write-Host ("verify     : archive readable, {0} table-data entries, {1} mention reports" -f $tables, $reports)
if ($LASTEXITCODE -ne 0 -or $tables -lt 10) {
  Write-Host "FAIL  dump did not verify (tables=$tables) - removing it so it is not mistaken for a backup"
  Remove-Item $dest -Force
  exit 1
}

# Prune: keep the newest $Keep dumps.
$all = Get-Backups
$removed = 0
if ($all.Count -gt $Keep) {
  foreach ($old in $all[$Keep..($all.Count - 1)]) { Remove-Item $old.FullName -Force; $removed++ }
}
$size = [math]::Round(((Get-ChildItem $BackupDir -File | Measure-Object Length -Sum).Sum / 1MB), 2)
Write-Host ("ok         : {0} MB   kept {1} dumps (pruned {2})   total {3} MB" -f `
  [math]::Round((Get-Item $dest).Length / 1MB, 2), (Get-Backups).Count, $removed, $size)
exit 0
