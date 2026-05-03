#
# Multi-scenario smoke test for Gemini-on-Vertex provider in Claude Code CLI.
# Pipes the prompt via stdin to avoid PowerShell argument-quoting issues.
#
$ErrorActionPreference = "Continue"
$repo = Split-Path -Parent $PSScriptRoot
$cli  = Join-Path $repo "dist\cli.mjs"

if (-not $env:CLAUDE_CODE_USE_GEMINI)         { $env:CLAUDE_CODE_USE_GEMINI         = "1" }
if (-not $env:CLAUDE_CODE_GEMINI_PROJECT_ID)  { $env:CLAUDE_CODE_GEMINI_PROJECT_ID  = "tradingbot2026-494516" }
if (-not $env:CLAUDE_CODE_GEMINI_REGION)      { $env:CLAUDE_CODE_GEMINI_REGION      = "global" }
if (-not $env:CLAUDE_CODE_GEMINI_MODEL)       { $env:CLAUDE_CODE_GEMINI_MODEL       = "gemini-3.1-pro-preview" }
$env:CLAUDE_CODE_SKIP_VERSION_CHECK = "1"

$ws = Join-Path $env:TEMP ("gemini-test-" + [guid]::NewGuid().ToString("N").Substring(0,8))
New-Item -ItemType Directory -Force -Path $ws | Out-Null
Set-Content -Path (Join-Path $ws "sample.txt") -Value "hello world`napple banana`n42"
Set-Content -Path (Join-Path $ws "data.json")  -Value '{"name":"atlas","version":42}'

Write-Host "Workspace: $ws" -ForegroundColor DarkCyan
Write-Host "Model: $env:CLAUDE_CODE_GEMINI_MODEL" -ForegroundColor DarkCyan

$results = @()

function Invoke-Scenario {
  param(
    [string]$Name,
    [string]$Prompt,
    [string[]]$ExtraArgs = @(),
    [string]$ExpectRegex = $null,
    [int]$TimeoutSec = 240
  )
  Write-Host ""
  Write-Host "=== [$Name] ===" -ForegroundColor Cyan
  Write-Host "prompt: $Prompt" -ForegroundColor DarkGray

  $sw = [System.Diagnostics.Stopwatch]::StartNew()

  # Write prompt to temp file, then pipe to node
  $promptFile = [System.IO.Path]::GetTempFileName()
  Set-Content -Path $promptFile -Value $Prompt -NoNewline -Encoding ascii

  $allArgs = @("--print", "--dangerously-skip-permissions") + $ExtraArgs
  Push-Location $ws
  try {
    $stdout = & cmd.exe /c "type `"$promptFile`" | node `"$cli`" $($allArgs -join ' ') 2>&1"
  } finally {
    Pop-Location
    Remove-Item $promptFile -ErrorAction SilentlyContinue
  }
  $sw.Stop()

  if ($null -eq $stdout) { $stdout = "" }
  if ($stdout -is [array]) { $stdout = ($stdout -join "`n") }

  $apiErr = $stdout -match "API Error|Gemini stream failed|Input must be provided"
  $matched = $true
  if ($ExpectRegex) {
    $matched = $stdout -match $ExpectRegex
  }
  $pass = (-not $apiErr) -and $matched -and ($stdout.Trim().Length -gt 0)

  if ($pass) {
    Write-Host ("PASS ({0} ms)" -f $sw.ElapsedMilliseconds) -ForegroundColor Green
  } else {
    Write-Host ("FAIL ({0} ms) apiErr={1} matched={2} len={3}" -f $sw.ElapsedMilliseconds,$apiErr,$matched,$stdout.Length) -ForegroundColor Red
  }
  $preview = if ($stdout.Length -gt 320) { $stdout.Substring(0,320) + "..." } else { $stdout }
  Write-Host ("output: " + ($preview -replace '\s+',' ')) -ForegroundColor DarkGray

  $script:results += [pscustomobject]@{ Name=$Name; Pass=$pass; Ms=$sw.ElapsedMilliseconds }
}

# ── Scenarios ────────────────────────────────────────────────────────────

Invoke-Scenario -Name "1. Basic text" `
  -Prompt "Reply with one word: pong" `
  -ExpectRegex "pong"

Invoke-Scenario -Name "2. Math reasoning" `
  -Prompt "What is 17 * 23? Reply with just the number." `
  -ExpectRegex "391"

Invoke-Scenario -Name "3. Bash tool" `
  -Prompt "Use the Bash tool to run: echo HELLO_FROM_BASH. Then tell me what it printed." `
  -ExpectRegex "HELLO_FROM_BASH"

Invoke-Scenario -Name "4. Read file tool" `
  -Prompt "Use the Read tool to read sample.txt and tell me how many lines it has. Reply with just the number." `
  -ExpectRegex "\b[34]\b"   # Set-Content appends a trailing newline → either 3 or 4 is correct

Invoke-Scenario -Name "5. Read JSON file" `
  -Prompt "Read data.json and tell me the value of the version field. Reply with just the number." `
  -ExpectRegex "\b42\b"

Invoke-Scenario -Name "6. Write file tool" `
  -Prompt "Use the Write tool to create a file called result.txt with the exact content WRITE_OK. Then reply DONE." `
  -ExpectRegex "DONE|WRITE_OK"
$wrote = Test-Path (Join-Path $ws "result.txt")
if ($wrote) {
  $body = (Get-Content (Join-Path $ws "result.txt") -Raw).Trim()
  Write-Host "  -> file written. body='$body'" -ForegroundColor DarkGreen
} else {
  Write-Host "  -> file NOT written" -ForegroundColor Yellow
}

Invoke-Scenario -Name "7. Edit file tool" `
  -Prompt "Use the Edit tool to replace 'apple' with 'cherry' in sample.txt. Reply DONE when finished." `
  -ExpectRegex "DONE|cherry"
$edited = (Get-Content (Join-Path $ws "sample.txt") -Raw) -match "cherry"
Write-Host ("  -> edit applied? {0}" -f $edited) -ForegroundColor DarkGreen

Invoke-Scenario -Name "8. Glob tool" `
  -Prompt "Use the Glob tool to find all *.txt files in the workspace, then tell me how many you found. Reply with just the number." `
  -ExpectRegex "\b[12]\b"

Invoke-Scenario -Name "9. JSON output format" `
  -Prompt "Reply with one word: ready" `
  -ExtraArgs @("--output-format","json") `
  -ExpectRegex '"type"\s*:\s*"result"'

Invoke-Scenario -Name "10. Code-gen reasoning" `
  -Prompt "Write a Python one-liner that prints the sum of squares from 1 to 10. Reply with ONLY the code." `
  -ExpectRegex "sum|range|385"

# ── Summary ──────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "=================== SUMMARY ===================" -ForegroundColor Cyan
$results | Format-Table Name, Pass, Ms -AutoSize
$passed = ($results | Where-Object Pass).Count
$total  = $results.Count
$color = if ($passed -eq $total) { "Green" } else { "Yellow" }
Write-Host ("RESULT: {0}/{1} passed" -f $passed,$total) -ForegroundColor $color

Remove-Item -Recurse -Force $ws -ErrorAction SilentlyContinue
if ($passed -eq $total) { exit 0 } else { exit 1 }
