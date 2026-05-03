Set-Location $PSScriptRoot
Get-Content .env | ForEach-Object {
  if ($_ -match '^\s*([A-Z_][A-Z0-9_]*)=(.*)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
  }
}
$env:PATH = "C:\Users\nanib\AppData\Roaming\npm;$env:PATH"
npm run dashboard:start 2>&1 | Tee-Object -FilePath .dashboard.log
