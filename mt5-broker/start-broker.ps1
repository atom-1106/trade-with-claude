$env:TEMP='E:\tmp'
$env:TMP='E:\tmp'
Set-Location $PSScriptRoot
if (-not (Test-Path logs)) { New-Item -ItemType Directory logs | Out-Null }
$p = Start-Process -FilePath "..\.venv\Scripts\python.exe" `
  -ArgumentList '-m','mt5_broker.main' `
  -WorkingDirectory (Get-Location).Path `
  -WindowStyle Hidden `
  -RedirectStandardOutput 'logs\broker.out.log' `
  -RedirectStandardError 'logs\broker.err.log' `
  -PassThru
$p.Id
