# Start the full trading-agent stack (Windows native dev).
# Infra (Postgres, Memurai, FalkorDB) must already be running - see SETUP.md section 3.
# Usage:  cd trading-agent; .\start-all.ps1
#         .\start-all.ps1 -Dev    # tsx watch mode in visible windows (debugging)

param(
  [switch]$Dev,
  [switch]$SkipGraphiti
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Import-DotEnv {
  if (-not (Test-Path .env)) {
    Write-Error ".env missing - copy .env.example to .env and fill in TWELVEDATA_API_KEY."
  }
  Get-Content .env | ForEach-Object {
    if ($_ -match '^\s*([A-Z_][A-Z0-9_]*)=(.*)$') {
      [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
    }
  }
}

function Test-PortListening([int]$Port) {
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  return [bool]$conn
}

function Start-TradingProcess {
  param(
    [string]$Name,
    [string]$DevScript,
    [string]$ProdArgs,
    [string]$OutLog,
    [string]$ErrLog
  )
  if ($Dev) {
    Start-Process powershell -ArgumentList '-NoExit', '-Command',
      "Set-Location '$PSScriptRoot'; `$env:PATH='C:\Users\nanib\AppData\Roaming\npm;' + `$env:PATH; npm run $DevScript" `
      -WindowStyle Normal
    Write-Host "[$Name] started in dev window (npm run $DevScript)"
    return
  }
  if (Test-Path $OutLog) { Remove-Item $OutLog -Force -ErrorAction SilentlyContinue }
  if (Test-Path $ErrLog) { Remove-Item $ErrLog -Force -ErrorAction SilentlyContinue }
  $p = Start-Process node -ArgumentList $ProdArgs `
    -WorkingDirectory $PSScriptRoot `
    -RedirectStandardOutput $OutLog `
    -RedirectStandardError $ErrLog `
    -WindowStyle Hidden `
    -PassThru
  Write-Host "[$Name] PID $($p.Id)  logs: $OutLog / $ErrLog"
}

Import-DotEnv
$env:PATH = "C:\Users\nanib\AppData\Roaming\npm;$env:PATH"

# Preflight: infra
$pgPort = if ($env:TIMESCALE_URL -match ':(\d+)/') { [int]$Matches[1] } else { 5432 }
if (-not (Test-PortListening $pgPort)) {
  Write-Error "Postgres not listening on port $pgPort. Start the PostgreSQL service (see SETUP.md)."
}
if (-not (Test-PortListening 6379)) {
  Write-Error "Redis/Memurai not listening on 6379. Start the Memurai service (see SETUP.md)."
}

if (-not (Test-Path dist/worker/index.js)) {
  Write-Host "[build] dist/ missing - running npm run build..."
  npm run build
}

# Node processes
Start-TradingProcess -Name worker    -DevScript worker:dev    -ProdArgs 'dist/worker/index.js'    -OutLog '.worker.log'    -ErrLog '.worker.err.log'
Start-Sleep -Seconds 2
Start-TradingProcess -Name dashboard -DevScript dashboard:dev -ProdArgs 'dist/dashboard/index.js' -OutLog '.dashboard.log' -ErrLog '.dashboard.err.log'
Start-TradingProcess -Name critic    -DevScript critic:dev    -ProdArgs 'dist/critic/index.js'    -OutLog '.critic.log'    -ErrLog '.critic.err.log'

# FalkorDB via Podman (optional - only when Graphiti is on)
$graphitiOn = $env:GRAPHITI_ENABLED -match '^(1|true|yes)$'
if ($graphitiOn -and -not (Test-PortListening 6380)) {
  if (Get-Command podman -ErrorAction SilentlyContinue) {
    Write-Host "[falkordb] port 6380 down - trying podman start trading-falkordb..."
    podman start trading-falkordb 2>$null
    if (-not (Test-PortListening 6380)) {
      Write-Warning "[falkordb] still not listening on 6380. Run: cd docker; podman compose up -d falkordb"
    }
  } else {
    Write-Warning "[falkordb] GRAPHITI_ENABLED=true but port 6380 is down and podman not on PATH."
  }
}

# Graphiti projector (optional)
if ($graphitiOn -and -not $SkipGraphiti) {
  $projScript = Join-Path $PSScriptRoot 'graphiti-projector\start-projector.ps1'
  if (Test-Path $projScript) {
    $projPid = & $projScript
    Write-Host "[graphiti] started PID $projPid  health: http://localhost:8765/health"
  } else {
    Write-Warning "[graphiti] GRAPHITI_ENABLED=true but start-projector.ps1 not found."
  }
}

Write-Host ""
Write-Host "Dashboard:  http://localhost:9103" -ForegroundColor Green
Write-Host "Worker UI:  http://localhost:9102" -ForegroundColor Green
Write-Host "Critic UI:  http://localhost:9101" -ForegroundColor Green
Write-Host "Tail logs:  Get-Content .worker.err.log -Tail 30 -Wait" -ForegroundColor Gray
