# Stop trading-agent Node processes started from this repo.
# Does NOT stop Postgres, Memurai, or Docker sidecars.
# Usage:  cd trading-agent; .\stop-all.ps1

$ErrorActionPreference = "SilentlyContinue"
Set-Location $PSScriptRoot

$patterns = @(
  'dist[\\/]worker[\\/]index\.js',
  'dist[\\/]dashboard[\\/]index\.js',
  'dist[\\/]critic[\\/]index\.js',
  'src[\\/]worker[\\/]index\.ts',
  'src[\\/]dashboard[\\/]index\.ts',
  'src[\\/]critic[\\/]index\.ts',
  'graphiti_projector\.main'
)

$stopped = 0
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object {
  $cmd = $_.CommandLine
  if (-not $cmd) { return }
  foreach ($pat in $patterns) {
    if ($cmd -match $pat) {
      Stop-Process -Id $_.ProcessId -Force
      Write-Host "Stopped PID $($_.ProcessId): $($cmd.Substring(0, [Math]::Min(80, $cmd.Length)))..."
      $stopped++
      break
    }
  }
}

Get-CimInstance Win32_Process -Filter "Name='python.exe'" | ForEach-Object {
  if ($_.CommandLine -match 'graphiti_projector\.main') {
    Stop-Process -Id $_.ProcessId -Force
    Write-Host "Stopped graphiti PID $($_.ProcessId)"
    $stopped++
  }
}

if ($stopped -eq 0) {
  Write-Host "No matching trading-agent processes found."
} else {
  Write-Host "Stopped $stopped process(es)."
}
