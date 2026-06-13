# Build the repo knowledge graph (Graphify) at ./graphify-out/
# Code + live Postgres schema. Docs need GOOGLE_API_KEY for a second pass.
# Usage:  .\scripts\build-graphify.ps1
#         .\scripts\build-graphify.ps1 -WithDocs   # requires GEMINI/GOOGLE API key in env

param(
  [switch]$WithDocs,
  [string]$PostgresUrl = "postgresql://trading:trading@localhost:5434/trading"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

$env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
if (-not (Get-Command graphify -ErrorAction SilentlyContinue)) {
  Write-Error "graphify not found. Run: uv tool install `"graphifyy[sql,postgres,mcp,gemini]`""
}

$scanRoots = @(
  "trading-agent\src",
  "trading-agent\graphiti-projector",
  "mt5-broker",
  "mcp-server",
  "web",
  "src",
  "scripts"
)

$staging = Join-Path $Root "graphify-out\.staging"
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory $staging | Out-Null

$graphs = @()
$i = 0
foreach ($rel in $scanRoots) {
  $path = Join-Path $Root $rel
  if (-not (Test-Path $path)) { continue }
  $i++
  Write-Host "[graphify] extract ($i) $rel ..."
  $args = @("extract", $path, "--max-workers", "8", "--force")
  if ($i -eq 1) { $args += @("--postgres", $PostgresUrl) }
  if ($WithDocs) { $args += @("--backend", "gemini") }
  & graphify @args
  $g = Join-Path $path "graphify-out\graph.json"
  if (-not (Test-Path $g)) { Write-Error "Expected graph at $g" }
  $dest = Join-Path $staging "graph-$i.json"
  Copy-Item $g $dest
  $graphs += $dest
  Remove-Item (Join-Path $path "graphify-out") -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "[graphify] merging $($graphs.Count) partial graphs ..."
$outDir = Join-Path $Root "graphify-out"
New-Item -ItemType Directory $outDir -Force | Out-Null
$merged = Join-Path $outDir "graph.json"

if ($graphs.Count -eq 1) {
  Copy-Item $graphs[0] $merged
} else {
  $acc = $graphs[0]
  for ($j = 1; $j -lt $graphs.Count; $j++) {
    $next = Join-Path $staging "merged-$j.json"
    & graphify merge-graphs $acc $graphs[$j] --out $next
    $acc = $next
  }
  Copy-Item $acc $merged
}

Remove-Item $staging -Recurse -Force

Write-Host "[graphify] cluster + report + HTML ..."
& graphify cluster-only $Root --graph $merged

Write-Host ""
Write-Host "Done:" -ForegroundColor Green
Write-Host "  graphify-out\graph.json"
Write-Host "  graphify-out\GRAPH_REPORT.md"
Write-Host "  graphify-out\graph.html"
Write-Host "Query:  graphify query `"how does the worker tick loop work?`""
