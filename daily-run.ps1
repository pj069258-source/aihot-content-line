# Daily routine: make sure the engine is up, then run the content line once.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File daily-run.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File daily-run.ps1 -Limit 5
#   powershell -NoProfile -ExecutionPolicy Bypass -File daily-run.ps1 -Status
#
# Why this exists: the engine composes the daily report on its own schedule, but the
# CONTENT LINE only runs when someone invokes it. Without this, "the daily becomes a
# video" depends on a human remembering to run make.mjs every morning.
#
# What it does, in order:
#   1. ensures the engine is up (start-engine.ps1 is idempotent)
#   2. reports whether a daily report has been published yet - because that decides
#      whether the roundup is built from the real daily or falls back to top picks
#   3. runs the line once in incremental mode (never redoes finished work)
#   4. prints what to review next
#
# Safe to run repeatedly: make.mjs --new-only skips anything already packaged.
# Logs each run to <content-line>\logs\daily-run.log so a scheduled run is auditable.
#
# ASCII only on purpose: a .ps1 with non-ASCII needs a UTF-8 BOM or Windows
# PowerShell 5.1 misreads it (a trap this project already hit).
param(
  [int]$Limit = 10,
  [switch]$Status,
  [switch]$SkipEngine
)

$ErrorActionPreference = 'Continue'

$line   = 'C:\Users\Jason\content-line'
$logs   = Join-Path $line 'logs'
$api    = 'http://127.0.0.1:3011/api/health'
$daily  = 'http://127.0.0.1:3011/api/v1/dailies/latest'
$stamp  = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')

New-Item -ItemType Directory -Path $logs -Force | Out-Null
$logFile = Join-Path $logs 'daily-run.log'

function Write-Log([string]$text) {
  Write-Host $text
  Add-Content -Path $logFile -Value $text -Encoding UTF8
}

Write-Log ""
Write-Log "===== daily-run  $stamp ====="

# 1) engine up ---------------------------------------------------------------
$engineUp = $false
try { $engineUp = (Invoke-WebRequest $api -TimeoutSec 4 -UseBasicParsing).StatusCode -eq 200 } catch { $engineUp = $false }

if ($engineUp) {
  Write-Log "engine     : already running"
} elseif ($Status) {
  Write-Log "engine     : DOWN"
} elseif ($SkipEngine) {
  Write-Log "engine     : DOWN (and -SkipEngine was given) -> cannot continue"
  exit 1
} else {
  Write-Log "engine     : down, starting it"
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $line 'start-engine.ps1') |
    ForEach-Object { Write-Log "             $_" }
  try { $engineUp = (Invoke-WebRequest $api -TimeoutSec 8 -UseBasicParsing).StatusCode -eq 200 } catch { $engineUp = $false }
  if (-not $engineUp) { Write-Log "FAIL       : engine still down after start"; exit 1 }
}

# 2) daily report status -----------------------------------------------------
$dailyDate = $null
if ($engineUp) {
  try {
    $r = Invoke-RestMethod $daily -TimeoutSec 6
    $dailyDate = $r.report.date
  } catch { $dailyDate = $null }
}
if ($dailyDate) {
  Write-Log "daily      : published for $dailyDate  -> the roundup will be built from the real daily"
} else {
  Write-Log "daily      : not published yet  -> the roundup falls back to top picks"
  Write-Log "             (the engine composes it after the 08:00 Beijing edition time)"
}

if ($Status) {
  Write-Log "status     : engine=$engineUp  daily=$dailyDate"
  if (-not $engineUp) { exit 1 } else { exit 0 }
}

# 3) run the line once, incrementally ---------------------------------------
Write-Log "running    : make.mjs --limit $Limit --new-only"
Push-Location $line
$makeOut = & node (Join-Path $line 'make.mjs') --limit $Limit --new-only 2>&1
$code = $LASTEXITCODE
Pop-Location
$makeOut | ForEach-Object { Write-Log "             $_" }

# The roundup stage prints an ASCII marker saying which source it used
# ("roundup-source: daily <date>" or "roundup-source: picks"). If a daily IS
# published but the roundup fell back to top picks, that is a silent quality
# drop we want to see loudly - the real-daily path is the one integration that
# cannot be tested before the first daily exists.
# ASCII only: PowerShell 5.1 misreads non-ASCII literals in a .ps1 without a BOM.
$srcLine = $makeOut | Select-String -Pattern 'roundup-source:\s*(\w+)' | Select-Object -Last 1
$src = if ($srcLine) { $srcLine.Matches[0].Groups[1].Value } else { '' }
if ($src -eq 'daily') {
  Write-Log "roundup    : built from the real daily report (good)"
} elseif ($src -eq 'picks' -and $dailyDate) {
  Write-Log "WARN       : a daily report IS published ($dailyDate) but the roundup used top picks."
  Write-Log "             That means latestDaily() returned fewer than 2 usable items."
  Write-Log "             Check: node test-daily.mjs   and   curl.exe -s $daily"
} elseif ($src -eq 'picks') {
  Write-Log "roundup    : built from top picks (no daily published yet - expected before 08:00)"
} else {
  Write-Log "roundup    : stage not run this time (no new content)"
}

# 4) what to review ---------------------------------------------------------
$publishDir = Join-Path $line 'out\publish'
$packages = 0
if (Test-Path $publishDir) {
  $packages = @(Get-ChildItem $publishDir -Directory).Count
}
Write-Log "result     : exit=$code   packages=$packages"
if ($code -eq 0) {
  Write-Log "next       : review  ->  out\review.html   (play, check, copy upload text)"
  Write-Log "             upload  ->  out\publish\CHECKLIST.md"
} else {
  Write-Log "FAIL       : the line did not finish; earlier output above shows where it stopped"
}
exit $code
