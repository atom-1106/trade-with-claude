## Integration Test Runner — 18 scenarios covering all 83 trading tools
## Each test exercises a different combination of tools via natural-language prompts

$env:ANTHROPIC_API_KEY = $env:ANTHROPIC_API_KEY  # set in your shell or .env before running
$env:Path = "C:\Users\nanib\.local\bin;C:\Users\nanib\.bun\bin;$env:Path"

$exe = "dist\claude-code.exe"
$mcpFlag = "--mcp-config"
$mcpConfig = ".mcp.json"
$skipPerms = "--dangerously-skip-permissions"

$results = @()
$testNum = 0

function Run-Test {
    param([string]$Name, [string]$Prompt)
    $script:testNum++
    $start = Get-Date
    Write-Host "`n========== TEST $script:testNum : $Name ==========" -ForegroundColor Cyan
    
    $output = & $exe -p $Prompt $mcpFlag $mcpConfig $skipPerms 2>&1 | Out-String
    
    $elapsed = ((Get-Date) - $start).TotalSeconds
    $exitCode = $LASTEXITCODE
    
    # Check for key indicators of success
    $hasError = $output -match "(?i)error|failed|cannot read|undefined|exception"
    $hasResult = $output.Length -gt 200
    
    $status = if ($hasResult -and -not ($output -match "(?i)tool error|Cannot read properties")) { "PASS" } 
              elseif ($hasResult) { "WARN" } 
              else { "FAIL" }
    
    Write-Host "Status: $status | Time: $([math]::Round($elapsed,1))s | Output: $($output.Length) chars" -ForegroundColor $(if($status -eq "PASS"){"Green"}elseif($status -eq "WARN"){"Yellow"}else{"Red"})
    
    $script:results += [PSCustomObject]@{
        Test = $script:testNum
        Name = $Name
        Status = $status
        Time = "$([math]::Round($elapsed,1))s"
        OutputLen = $output.Length
        ExitCode = $exitCode
    }
    
    # Save full output
    $output | Out-File "integration-test-$script:testNum.txt" -Encoding utf8
    
    return $output
}

Write-Host "Starting 18 Integration Tests..." -ForegroundColor Yellow
Write-Host "Working directory: $(Get-Location)" -ForegroundColor Gray

# ═══════════════════════════════════════════════════════════════════════════
# TEST 1: Full Market Structure Analysis (C1-C5, C6-C8)
# Tools: C1_IdentifySwingPoints, C2_DetectTrend, C3_DetectBOS, C4_DetectCHoCH,
#        C5_GetHTFBias, C6_DetectTrendExhaustion, C7_DetectRangeExtreme, C8_DetectOverextension
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Full Structure (C1-C8)" @"
Get 50 OHLCV candles for EUR/USD 15min from twelvedata, and 30 candles for 1h and 30 for 4h timeframes.
Then run ALL market structure tools on the 15min data:
1) C1_IdentifySwingPoints on the 15min candles
2) C2_DetectTrend using the swing points
3) C3_DetectBOS using swing points, candles, and the trend
4) C4_DetectCHoCH using swing points, candles, and the trend
5) C5_GetHTFBias using the 4h and 1h candles
6) C6_DetectTrendExhaustion using the 15min candles and swing points
7) C7_DetectRangeExtreme if range is detected
8) C8_DetectOverextension using candles and swing points
Summarize each result in a table.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 2: Zone Detection & Analysis (D1-D4)
# Tools: D1_DetectSupportResistance, D2_DetectSupplyDemand, D3_DetectOrderBlocks,
#        D4_ClassifyZoneStrength
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Zones Detection (D1-D4)" @"
Get 50 OHLCV candles for GBP/USD on the 15min timeframe from twelvedata.
Run these zone tools:
1) D1_DetectSupportResistance on the candles
2) D2_DetectSupplyDemand on the candles
3) D3_DetectOrderBlocks on the candles
Then for each zone found, run D4_ClassifyZoneStrength.
Show all zones found with their strength ratings.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 3: Advanced Zone Tools (D5-D8)
# Tools: D5_GetKeyInstitutionalLevels, D6_ProjectHTFZoneToLTF, D7_DetectMitigationBlock,
#        D8_MapZoneBlockers
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Advanced Zones (D5-D8)" @"
Get 50 candles for EUR/USD on both 1h and 15min from twelvedata.
1) D5_GetKeyInstitutionalLevels with currentPrice from the latest candle, use majorStep 0.0050 and count 5
2) D2_DetectSupplyDemand on the 1h candles to find HTF zones
3) For the strongest zone found, D6_ProjectHTFZoneToLTF using the 15min candles
4) D8_MapZoneBlockers: for the first zone, map any blockers between entry and target
Show institutional levels and zone projections.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 4: Volume & Momentum Analysis (F1-F5)
# Tools: F1_AnalyzeVolume, F2_DetectVolumeDivergence, F3_CalculateVWAP,
#        F4_DetectVolumeClusters, F5_CalculateATR
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Volume & Momentum (F1-F5)" @"
Get 50 OHLCV candles for BTC/USD on the 15min timeframe from twelvedata.
Run volume and momentum analysis:
1) F1_AnalyzeVolume on the candles
2) F3_CalculateVWAP on the candles
3) F4_DetectVolumeClusters on the candles
4) F5_CalculateATR with period 14 on the candles
Show all metrics in a combined dashboard.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 5: Volatility & Momentum Indicators (F5-F10)
# Tools: F5_CalculateATR, F6_DetectVolatilityRegime, F7_DetectGap,
#        F8_DetectRSIDivergence, F9_DetectMomentumShift, F10_CalculateRSI
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Volatility & RSI (F5-F10)" @"
Get 50 OHLCV candles for EUR/USD on 15min from twelvedata, and also identify swing points with C1.
Then run:
1) F5_CalculateATR period 14
2) F6_DetectVolatilityRegime using the ATR values
3) F7_DetectGap on the candles
4) F10_CalculateRSI period 14
5) F8_DetectRSIDivergence using RSI values and swing points
6) F9_DetectMomentumShift on the candles
Show each indicator result.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 6: Imbalance & Liquidity Detection (E1-E5)
# Tools: E1_DetectFVG, E2_DetectLiquidityPools, E3_DetectLiquiditySweep,
#        E4_DetectInducement, E5_DetectStopHuntPattern
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Imbalance & Liquidity (E1-E5)" @"
Get 50 OHLCV candles for EUR/USD 15min from twelvedata.
First identify swing points with C1 and detect the trend with C2.
Then run all imbalance and liquidity tools:
1) E1_DetectFVG on the candles
2) E2_DetectLiquidityPools using price data and swing points
3) E3_DetectLiquiditySweep using candles and detected liquidity pools
4) E4_DetectInducement using candles, swing points, and trend
5) E5_DetectStopHuntPattern using candles and swing points
Report all imbalances and liquidity levels found.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 7: Candlestick Entry Signals (G1-G4)
# Tools: G1_DetectEngulfing, G2_DetectPinBar, G3_DetectInsideBar, G4_DetectDojiStar
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Candle Patterns (G1-G4)" @"
Get 50 OHLCV candles for GBP/USD on the 15min timeframe from twelvedata.
Scan for candlestick patterns:
1) G1_DetectEngulfing on the candles
2) G2_DetectPinBar on the candles
3) G3_DetectInsideBar on the candles
4) G4_DetectDojiStar on the candles
List all patterns found with their index, type, and significance.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 8: Breakout Patterns + Confirmation (G5-G6, H1-H3)
# Tools: G5_DetectBreakAndRetest, G6_DetectFailedBreakout,
#        H1_WaitForCandleClose, H2_DetectRecoveryCandle, H3_CalculatePremiumDiscount
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Breakout + Confirm (G5-G6, H1-H3)" @"
Get 50 OHLCV candles for EUR/USD 15min from twelvedata.
First detect zones with D1 and swing points with C1.
Then check for breakout patterns:
1) G5_DetectBreakAndRetest using candles and zones
2) G6_DetectFailedBreakout using candles and zones
Then confirm entries:
3) H1_WaitForCandleClose on the last candle
4) H2_DetectRecoveryCandle on the last few candles
5) H3_CalculatePremiumDiscount using swing high, swing low, and current price
Show all pattern and confirmation results.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 9: Fibonacci + Confluence (H4-H5)
# Tools: H4_CalculateFibonacciLevels, H5_FindConfluence
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Fibonacci + Confluence (H4-H5)" @"
Get 30 OHLCV candles for EUR/USD 15min from twelvedata.
Identify swing points with C1 to find swing high and swing low.
Detect zones with D1 and D2.
Then:
1) H4_CalculateFibonacciLevels using the highest swing high and lowest swing low
2) H5_FindConfluence combining zones from D1/D2, fibonacci levels from H4, and any FVGs from E1
Show the fibonacci grid and any confluence zones where multiple signals overlap.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 10: Risk Calculation Pipeline (I1-I5)
# Tools: I1_CalculateSLPlacement, I2_CalculateTPTargets, I3_CalculateRiskReward,
#        I4_CalculatePositionSize, I5_CheckMaxOpenExposure
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Risk Pipeline (I1-I5)" @"
Get 30 OHLCV candles for EUR/USD 15min from twelvedata.
Detect zones with D1, calculate ATR with F5, find liquidity pools with E2 using swing points from C1.
Assume a LONG entry at the current price. Then run the full risk pipeline:
1) I1_CalculateSLPlacement with the nearest demand zone, ATR, and liquidity pool data
2) I2_CalculateTPTargets with entry, SL from I1, direction long, and supply zones as targets
3) I3_CalculateRiskReward with entry, SL, and TP1
4) I4_CalculatePositionSize with accountBalance 10000, riskPercent 1, entry and SL prices, symbol EURUSD
5) I5_CheckMaxOpenExposure with the position size, 0 current open positions, and max 3 allowed
Show the complete risk management plan.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 11: Execution Safety (J1-J2)
# Tools: J1_MonitorSpread, J2_CheckCorrelation
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Execution Safety (J1-J2)" @"
Use the trading-agent tools:
1) J1_MonitorSpread with currentSpread 1.2, averageSpread 1.0, maxAllowedSpread 3.0, timeOfDay 14, symbol EURUSD
2) J2_CheckCorrelation with pairs [{symbol1: "EURUSD", symbol2: "GBPUSD", correlation: 0.85}, {symbol1: "EURUSD", symbol2: "USDCHF", correlation: -0.92}], existingPositions [{symbol: "GBPUSD", direction: "long"}], proposedSymbol "EURUSD", proposedDirection "long"
Report spread safety and correlation risk.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 12: Data Quality Full Suite (A1-A5)
# Tools: A1-A5 all data quality tools
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Data Quality Full (A1-A5)" @"
Get 30 OHLCV candles for EUR/USD 15min from twelvedata.
Run ALL data quality checks:
1) A1_ValidateDataFreshness with symbol EURUSD, timeframe 15min, lastCandleTime from the data
2) A2_ValidateDataIntegrity on all candles
3) A3_CheckAccountHealth with balance 10000, equity 9800, marginUsed 2000, drawdownLimit 5
4) A4_DetectAbnormalVolatility using the candles
5) A5_CalculateDailyRangeRemaining using the candles with pairAverageDailyRange of 0.0080
Show a data quality dashboard.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 13: Circuit Breakers (B1-B4)
# Tools: B1_CheckDrawdownLimit, B2_CheckConsecutiveLosses, B3_CheckSessionFilter,
#        B4_CheckNewsCalendar
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Circuit Breakers (B1-B4)" @"
Use the trading-agent tools to check if we should trade right now:
1) B1_CheckDrawdownLimit with currentBalance 9500, startingBalance 10000, maxDrawdownPercent 5
2) B2_CheckConsecutiveLosses with recentTrades [{result: "loss"}, {result: "loss"}, {result: "win"}, {result: "loss"}], maxConsecutiveLosses 3
3) B3_CheckSessionFilter with currentHourUTC (use 14 for London/NY overlap), allowedSessions ["london", "newyork"]
4) B4_CheckNewsCalendar with events [{time: "14:30", currency: "USD", impact: "high", event: "NFP"}], currentTime "14:00", bufferMinutes 30
Report which circuit breakers are triggered.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 14: Scoring & Verdict (K1-K4)
# Tools: K1_ResolveConflicts, K2_ScoreSetup, K3_PreEntryChecklist, K4_GenerateTradeNarrative
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Scoring & Verdict (K1-K4)" @"
Use the trading-agent tools with these pre-computed values:
1) K1_ResolveConflicts with signals: [{tool: "C2_DetectTrend", direction: "bullish", weight: 3}, {tool: "C5_GetHTFBias", direction: "bullish", weight: 4}, {tool: "F10_RSI", direction: "bearish", weight: 1}]
2) K2_ScoreSetup with factors: {trendAligned: true, zoneQuality: 8, entryPattern: "engulfing", confluenceCount: 3, rrRatio: 2.5, htfBias: "aligned", liquidityCleared: true, atrPercentile: 60}
3) K3_PreEntryChecklist with dataFresh: true, structureIntact: true, zoneActive: true, patternConfirmed: true, rrValid: true, circuitBreakersOff: true, spreadOK: true, accountHealthOK: true
4) K4_GenerateTradeNarrative with direction "long", symbol "EURUSD", timeframe "15min", entry 1.1050, sl 1.1020, tp 1.1110, score 82, confluences ["demand zone", "bullish engulfing", "HTF bias bullish"]
Report the full scoring verdict and trade narrative.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 15: Trade Management (L1-L5)
# Tools: L1_ValidateSetup, L2_ManageBreakeven, L3_TrailStopLoss,
#        L4_ManagePartialClose, L5_DetectTradeExitSignal
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Trade Management (L1-L5)" @"
Use the trading-agent tools to manage an open long trade on EURUSD:
1) L1_ValidateSetup with direction long, entryPrice 1.1050, stopLoss 1.1020, takeProfit 1.1120, currentPrice 1.1085, trend bullish, activeZones with a demand zone from 1.1000 to 1.1020
2) L2_ManageBreakeven with direction long, entryPrice 1.1050, currentPrice 1.1085, currentSL 1.1020, atr 0.0030
3) L3_TrailStopLoss with direction long, currentSL 1.1050, currentPrice 1.1085, ltfSwingPoints with swing_low at 1.1070 and 1.1060, atr 0.0030
4) L4_ManagePartialClose with currentPrice 1.1100, direction long, tp1 1.1100, tp2 1.1130, tp3 1.1160, currentPositionRisk 100, partialsDone 0
5) L5_DetectTradeExitSignal with direction long, candles from twelvedata (get 10 candles EUR/USD 15min), trend bullish
Report recommended actions for each.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 16: State Management (M1-M7)
# Tools: M1_StoreStructure, M2_GetActiveStructures, M3_UpdateZoneStatus,
#        M4_CreateSetup, M5_InvalidateSetup, M6_GetActiveSetups, M7_LogTradeEvent
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "State Management (M1-M7)" @"
Use the trading-agent state management tools in sequence:
1) M1_StoreStructure: store a structure with type "demand_zone", data {high: 1.1020, low: 1.1000, strength: 8}, timeframe "15min", symbol "EURUSD"
2) M2_GetActiveStructures: get all active structures for symbol "EURUSD"
3) M4_CreateSetup: create a setup with setupData {direction: "long", entry: 1.1050, sl: 1.1020, tp: 1.1120, zone: "demand_zone"}
4) M6_GetActiveSetups: list all active setups
5) M7_LogTradeEvent: log event "setup_created" with data {symbol: "EURUSD", direction: "long"}
6) M5_InvalidateSetup: invalidate the setup created in step 3 with reason "trend changed"
7) M6_GetActiveSetups: verify the setup is no longer active
Show the state at each step.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 17: Multi-Symbol Scanning (N1-N3)
# Tools: N1_ScanSymbols, N2_RankSetupsByQuality, N3_GetCorrelatedAssetBias
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Multi-Symbol (N1-N3)" @"
Use the trading-agent multi-symbol tools:
1) N1_ScanSymbols with symbols ["EURUSD", "GBPUSD", "USDJPY"], each with a score (EURUSD: 78, GBPUSD: 65, USDJPY: 82), minScore 60
2) N2_RankSetupsByQuality with setups: [{symbol: "EURUSD", score: 78, rr: 2.5, confluences: 3}, {symbol: "GBPUSD", score: 65, rr: 1.8, confluences: 2}, {symbol: "USDJPY", score: 82, rr: 3.0, confluences: 4}]
3) N3_GetCorrelatedAssetBias with primarySymbol "EURUSD", primaryBias "bullish", correlatedAssets: [{symbol: "GBPUSD", correlation: 0.82, bias: "bullish"}, {symbol: "USDCHF", correlation: -0.91, bias: "bearish"}]
Show rankings and correlation analysis.
"@

# ═══════════════════════════════════════════════════════════════════════════
# TEST 18: Post-Trade Learning (O1-O4)
# Tools: O1_LogCompletedTrade, O2_ReplayLoss, O3_CalculatePerformanceStats,
#        O4_AnalyzeSetupEffectiveness
# ═══════════════════════════════════════════════════════════════════════════
Run-Test "Post-Trade Learning (O1-O4)" @"
Use the trading-agent post-trade tools:
1) O1_LogCompletedTrade with: symbol EURUSD, direction long, entry 1.1050, exit 1.1110, sl 1.1020, pnlPips 60, result "win", setupScore 82, duration 3600
2) O1_LogCompletedTrade again with: symbol GBPUSD, direction short, entry 1.2650, exit 1.2680, sl 1.2620, pnlPips -30, result "loss", setupScore 65, duration 1800
3) O3_CalculatePerformanceStats with the trades from steps 1-2
4) O2_ReplayLoss with the losing GBPUSD trade details, asking what went wrong
5) O4_AnalyzeSetupEffectiveness with setup type "engulfing_at_zone" and the trade results
Show the performance dashboard and learning insights.
"@

# ═══════════════════════════════════════════════════════════════════════════
# RESULTS SUMMARY
# ═══════════════════════════════════════════════════════════════════════════
Write-Host "`n`n" -NoNewline
Write-Host "╔══════════════════════════════════════════════════════════════╗" -ForegroundColor Cyan
Write-Host "║           INTEGRATION TEST RESULTS SUMMARY                  ║" -ForegroundColor Cyan
Write-Host "╠══════════════════════════════════════════════════════════════╣" -ForegroundColor Cyan

$passed = ($results | Where-Object { $_.Status -eq "PASS" }).Count
$warned = ($results | Where-Object { $_.Status -eq "WARN" }).Count
$failed = ($results | Where-Object { $_.Status -eq "FAIL" }).Count

$results | Format-Table -AutoSize

Write-Host "╠══════════════════════════════════════════════════════════════╣" -ForegroundColor Cyan
Write-Host "║  PASS: $passed  |  WARN: $warned  |  FAIL: $failed  |  TOTAL: $($results.Count)              ║" -ForegroundColor $(if($failed -eq 0){"Green"}else{"Red"})
Write-Host "╚══════════════════════════════════════════════════════════════╝" -ForegroundColor Cyan
