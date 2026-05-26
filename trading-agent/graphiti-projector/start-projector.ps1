$env:TEMP='E:\tmp'
$env:TMP='E:\tmp'
Set-Location $PSScriptRoot
if (-not (Test-Path logs)) { New-Item -ItemType Directory logs | Out-Null }
$p = Start-Process -FilePath "..\..\.venv\Scripts\python.exe" `
  -ArgumentList '-m','graphiti_projector.main' `
  -WorkingDirectory (Get-Location).Path `
  -WindowStyle Hidden `
  -RedirectStandardOutput 'logs\projector.out.log' `
  -RedirectStandardError 'logs\projector.err.log' `
  -PassThru
$p.Id
