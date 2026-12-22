# Start the AIHOT engine (PostgreSQL + api + worker + web), idempotently.
#
# Why a script: after a reboot the engine does not come back by itself, and the
# daily report job only runs while the worker is alive. This makes "start the
# engine" one command, and it is safe to run when the engine is already up:
# every step checks first and reports SKIP instead of starting a duplicate.
#
#   pwsh -File start-engine.ps1              # start anything that is down
#   pwsh -File start-engine.ps1 -Status      # only report what is running
#
# ASCII only on purpose: a .ps1 with non-ASCII needs a UTF-8 BOM or Windows
# PowerShell 5.1 misreads it (a trap this project already hit).
#
# Verification status (be honest about what was actually tested):
#   TESTED  detection: with the engine up, every step reports SKIP; exit 0;
#           process counts unchanged (no duplicates started).
#   TESTED  the launch mechanism: the exact Start-Process + cmd /c + ">>" log
#           redirect + -WorkingDirectory shape was run for real and wrote
#           "11.19.0" (npm --version) into the target log from the aihot dir.
#   TESTED  npm.cmd resolves in that working directory and package.json defines
#           dev:api / dev:web / dev:worker.
#   TESTED  the full DOWN -> START path, on the web service (3000): its process
#           tree was killed, port 3000 was confirmed released, then this script
#           reported "START web", left postgres/api/worker as SKIP, and the
#           health line came back api=OK web=OK worker=OK postgres=OK with
#           exit 0 and exactly one web process afterwards.
#   NOT YET the DOWN -> START path for api / worker / postgres specifically.
#           They share the same mechanism, but have not each been exercised.
param([switch]$Status)

$ErrorActionPreference = 'Stop'

$pgBin   = 'C:\Users\Jason\pgsql17\pgsql\bin'
$pgData  = 'C:\Users\Jason\aihot-pgdata'
$aihot   = 'C:\Users\Jason\aihot'
$logDir  = Join-Path $aihot 'logs'

function Test-Http([string]$url) {
  try { (Invoke-WebRequest -Uri $url -TimeoutSec 4 -UseBasicParsing).StatusCode -eq 200 } catch { $false }
}

function Test-Postgres {
  [bool](Get-Process -Name postgres -ErrorAction SilentlyContinue)
}

function Test-Worker {
  # The api and the worker both run "node --watch ... src/main.ts", so matching
  # the command line alone always finds the api and never starts the worker.
  # Walk up each src/main.ts process's parent chain looking for "dev:worker".
  $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
  $byId = @{}
  foreach ($p in $procs) { $byId[$p.ProcessId] = $p }
  foreach ($p in $procs) {
    if ($p.CommandLine -notlike '*src/main.ts*') { continue }
    $cur = $p; $depth = 0
    while ($cur -and $depth -lt 6) {
      if ($cur.CommandLine -like '*dev:worker*') { return $true }
      $cur = $byId[$cur.ParentProcessId]; $depth++
    }
  }
  return $false
}

$results = @()

# 1) PostgreSQL ---------------------------------------------------------------
if (Test-Postgres) {
  $results += 'SKIP  postgres      already running'
} elseif ($Status) {
  $results += 'DOWN  postgres'
} else {
  Start-Process (Join-Path $pgBin 'postgres.exe') -ArgumentList '-D', $pgData -WindowStyle Hidden
  Start-Sleep -Seconds 4
  $results += $(if (Test-Postgres) { 'START postgres' } else { 'FAIL  postgres did not start' })
}

# 2) api  (port 3011; moved off 3001 because another local program uses it)
# / 3) web (port 3000) / 4) worker ----------------------------------------------
# Each service is launched detached, writing to its own log, exactly like the
# documented manual pattern but without the --watch restarts.
$services = @(
  @{ name = 'api';    port = 'http://127.0.0.1:3011/api/health'; script = 'dev:api';    alive = { Test-Http 'http://127.0.0.1:3011/api/health' } },
  @{ name = 'web';    port = 'http://127.0.0.1:3000';            script = 'dev:web';    alive = { Test-Http 'http://127.0.0.1:3000' } },
  @{ name = 'worker'; port = '(no port)';                        script = 'dev:worker'; alive = { Test-Worker } }
)

foreach ($s in $services) {
  $up = & $s.alive
  if ($up) {
    $results += "SKIP  $($s.name.PadRight(13)) already running"
    continue
  }
  if ($Status) {
    $results += "DOWN  $($s.name)"
    continue
  }
  $log = Join-Path $logDir "$($s.name).log"
  Start-Process 'cmd.exe' -ArgumentList '/c', "npm.cmd run $($s.script) >> `"$log`" 2>&1" -WorkingDirectory $aihot -WindowStyle Hidden
  $results += "START $($s.name.PadRight(13)) -> $log"
}

# 5) verify ------------------------------------------------------------------
if (-not $Status) {
  $deadline = (Get-Date).AddSeconds(45)
  do {
    Start-Sleep -Seconds 3
    $okApi = Test-Http 'http://127.0.0.1:3011/api/health'
    $okWeb = Test-Http 'http://127.0.0.1:3000'
    $okWk  = Test-Worker
  } until (($okApi -and $okWeb -and $okWk) -or (Get-Date) -gt $deadline)
  $results += ''
  $results += "health: api=$(if($okApi){'OK'}else{'DOWN'})  web=$(if($okWeb){'OK'}else{'DOWN'})  worker=$(if($okWk){'OK'}else{'DOWN'})  postgres=$(if(Test-Postgres){'OK'}else{'DOWN'})"
}

$results | ForEach-Object { Write-Host $_ }

# Non-zero exit when anything is down, so a scheduled task / caller can tell.
if ($results -match 'DOWN|FAIL') { exit 1 } else { exit 0 }
