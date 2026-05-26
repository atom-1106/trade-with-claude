# Trading Agent Workflow Pipeline

> **⚠️ DEPRECATED (Stage 0.4a, 2026-05-17)** — Steps 14 (Trade Execution), 15 (Trade Management) and 16 (Post-Trade), along with the in-memory M1–M7 state tools (`M1_StoreStructure`, `M2_GetActiveStructures`, `M3_UpdateZoneStatus`, `M4_CreateSetup`, `M5_InvalidateSetup`, `M6_GetActiveSetups`, `M7_LogTradeEvent`), have been **removed**. The live worker path is `worker/tick.ts → workflow/orchestrator.ts` (steps 1–9 only) → LLM → `persistArmedSetups` (envelope mode) or `M8_ProposeSetup` / `M9_MutateSetup` (tools mode). The setup state of record lives in Postgres (`setups`, `setup_lineage`), not in any in-memory Map.
>
> The sections below describing steps 14–16 and the M1–M7 tools are kept for **historical context only** — do not implement against them.

## Overview

The Trading Agent processes market analysis through a **17-step sequential pipeline** that chains all **83 tools** in correct dependency order. Each step only receives the tools it needs, and results flow forward through accumulated state. **Gate steps** can abort the pipeline early if critical conditions aren't met.

```
┌─────────────────────────────────────────────────────────────────────────┐
│                     PIPELINE FLOW (83 Tools)                            │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│  Step 0:  MULTI-SYMBOL SCAN ────── N1, N2              [PRE-PIPELINE]  │
│                                                                         │
│  Step 1:  DATA VALIDATION ──────── A1, A2                     [GATE]   │
│     ↓                                                                   │
│  Step 2:  PRE-FLIGHT ───────────── A3, B1-B4                  [GATE]   │
│     ↓                                                                   │
│  Step 3:  FOUNDATION ───────────── C1, F5, F10                         │
│     ↓                                                                   │
│  Step 4:  MARKET STRUCTURE ─────── C2, C3, C4, C5                      │
│     ↓                                                                   │
│  Step 5:  ADVANCED STRUCTURE ───── C6-C8, A4, A5                       │
│     ↓                                                                   │
│  Step 6:  ZONE DETECTION ──────── D1-D7                                │
│     ↓                                                                   │
│  Step 7:  LIQUIDITY ────────────── E1-E5                               │
│     ↓                                                                   │
│  Step 8:  VOLUME & MOMENTUM ────── F1-F4, F6-F9                        │
│     ↓                                                                   │
│  Step 9:  ENTRY SIGNALS ────────── G1-G6                               │
│     ↓                                                                   │
│  Step 10: ENTRY CONFIRMATION ───── H1-H5                      [GATE]   │
│     ↓                                                                   │
│  Step 11: RISK CALCULATION ─────── D8, I1-I5                  [GATE]   │
│     ↓                                                                   │
│  Step 12: EXECUTION SAFETY ─────── J1, J2                     [GATE]   │
│     ↓                                                                   │
│  Step 13: SCORING & VERDICT ────── K1-K3                      [GATE]   │
│     ↓                                                                   │
│  Step 14: TRADE EXECUTION ──────── K4, K5, M4, M7, N3                  │
│     ↓                                                                   │
│  Step 15: TRADE MANAGEMENT ─────── L1-L5, M2, M3      [POST-ENTRY]    │
│     ↓                                                                   │
│  Step 16: POST-TRADE ──────────── O1-O4, M5            [POST-CLOSE]    │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

## Pipeline Modes

| Mode                 | Steps  | Description                                                                                |
| -------------------- | ------ | ------------------------------------------------------------------------------------------ |
| **Full Pipeline**    | 1 → 14 | `runPipeline(config)` — runs all analysis steps sequentially                               |
| **Pre-Scan**         | 0      | `executeStep0_MultiSymbolScan(input)` — find best symbol before pipeline                   |
| **Trade Management** | 15     | `executeStep15_TradeManagement(config, state, input)` — called in loop while trade is open |
| **Post-Trade**       | 16     | `executeStep16_PostTrade(config, state, input)` — called once after trade closes           |

---

## Step 0 — Multi-Symbol Scan (Pre-Pipeline)

| Property       | Value                                          |
| -------------- | ---------------------------------------------- |
| **Phase**      | SCAN                                           |
| **Gate**       | No                                             |
| **Tools**      | N1_ScanSymbols, N2_RankSetupsByQuality         |
| **Depends On** | None                                           |
| **Purpose**    | Find the best symbol to trade from a watchlist |

### What It Does

1. **N1_ScanSymbols** — Scans the watchlist for symbols that are near tradeable zones and have active trends
2. **N2_RankSetupsByQuality** — Ranks any pre-existing scored setups by quality (score, RR ratio, confluence count)

### Inputs

- `watchlist`: Array of symbols to scan (e.g., `["EUR/USD", "GBP/USD", "USD/JPY"]`)
- `trendData`: Per-symbol trend direction and zone proximity
- `setupScores` (optional): Pre-computed setup scores to rank

### Outputs

- Best symbol recommendation
- Ranked setup list (if scores provided)

### When to Use

Run **before** the main pipeline to determine which symbol deserves full analysis. Skip if you already know which pair to trade.

---

## Step 1 — Data Validation 🚧 GATE

| Property       | Value                                              |
| -------------- | -------------------------------------------------- |
| **Phase**      | VALIDATE                                           |
| **Gate**       | **YES** — bad data = pipeline abort                |
| **Tools**      | A1_ValidateDataFreshness, A2_ValidateDataIntegrity |
| **Depends On** | External candle data (provided in config)          |
| **Purpose**    | Ensure market data is fresh and structurally sound |

### What It Does

1. **A1_ValidateDataFreshness** — Checks that the latest candle timestamp is within acceptable staleness threshold for the timeframe. Stale data means the market may have moved significantly since the data was fetched.
2. **A2_ValidateDataIntegrity** — Validates structural integrity: no gaps, no zero-volume candles, OHLC consistency (high ≥ open/close, low ≤ open/close), no duplicate timestamps.

### Gate Logic

```
PASS: data is fresh AND data has no integrity issues
BLOCK: data is stale OR integrity issues found
```

### Why This Matters

All downstream analysis is only as good as the input data. Trading on stale or corrupted data leads to false signals and losses.

---

## Step 2 — Pre-Flight Checks 🚧 GATE

| Property       | Value                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | PRE_FLIGHT                                                                                                           |
| **Gate**       | **YES** — any circuit breaker trip = pipeline abort                                                                  |
| **Tools**      | A3_CheckAccountHealth, B1_CheckDrawdownLimit, B2_CheckConsecutiveLosses, B3_CheckSessionFilter, B4_CheckNewsCalendar |
| **Depends On** | Account state, time, news calendar                                                                                   |
| **Purpose**    | Circuit breakers — is the trader/account fit to trade?                                                               |

### What It Does

1. **A3_CheckAccountHealth** — Validates account balance, equity, margin usage, and open position count are within acceptable parameters
2. **B1_CheckDrawdownLimit** — Checks daily and weekly loss limits haven't been breached (e.g., max 2% daily, 5% weekly)
3. **B2_CheckConsecutiveLosses** — Enforces cool-off after consecutive losses (e.g., 3 losses in a row = stop trading)
4. **B3_CheckSessionFilter** — Verifies current time is within an appropriate trading session/kill zone for the symbol
5. **B4_CheckNewsCalendar** — Checks for upcoming high-impact news events that could cause unpredictable volatility

### Gate Logic

```
PASS: account healthy AND drawdown OK AND no loss streak AND in session AND no imminent news
BLOCK: ANY of the above fails
```

### Why This Matters

Protects against overtrading, revenge trading after losses, trading in dead sessions, and getting caught by news spikes. These are the #1 account killers.

---

## Step 3 — Foundation Analysis

| Property       | Value                                                                        |
| -------------- | ---------------------------------------------------------------------------- |
| **Phase**      | FOUNDATION                                                                   |
| **Gate**       | No (but critical — everything depends on this)                               |
| **Tools**      | C1_IdentifySwingPoints, F5_CalculateATR, F10_CalculateRSI                    |
| **Depends On** | Step 1 (validated candles)                                                   |
| **Purpose**    | Build the structural skeleton: swings, volatility measure, momentum baseline |

### What It Does

1. **C1_IdentifySwingPoints** — Identifies swing highs and swing lows using configurable strength (default 3-bar). Classifies swings as major/minor and labels structure (HH, HL, LH, LL).
2. **F5_CalculateATR** — Calculates Average True Range (14-period) as the universal volatility measure. Used for SL placement, zone detection thresholds, and position sizing.
3. **F10_CalculateRSI** — Calculates RSI (14-period) for momentum baseline. Used by exhaustion detection, divergence analysis, and scoring.

### Key Outputs

- `swingPoints` — Full swing array (used by Steps 4-9)
- `majorSwings` / `minorSwings` — Filtered by significance
- `atr` — Single number (pips) representing current volatility
- `rsiCurrent` — Latest RSI value (0-100)

### Why This Matters

Swing points are the skeleton of all market structure. ATR normalizes everything to current volatility. RSI provides the momentum lens. Without these, no downstream analysis is possible.

---

## Step 4 — Market Structure

| Property       | Value                                                              |
| -------------- | ------------------------------------------------------------------ |
| **Phase**      | STRUCTURE                                                          |
| **Gate**       | No (but trend direction drives all decisions)                      |
| **Tools**      | C2_DetectTrend, C3_DetectBOS, C4_DetectCHoCH, C5_GetHTFBias        |
| **Depends On** | Step 3 (swing points)                                              |
| **Purpose**    | Determine trend, structural breaks, and higher-timeframe alignment |

### What It Does

1. **C2_DetectTrend** — Reads the swing point sequence to determine if market is in uptrend (HH+HL), downtrend (LH+LL), or range. Reports maturity (early/mid/late) and reliability.
2. **C3_DetectBOS** — Detects Break of Structure — a swing high/low violated in the trend direction. Confirms trend continuation.
3. **C4_DetectCHoCH** — Detects Change of Character — first structural break against the prevailing trend. Signals potential reversal.
4. **C5_GetHTFBias** — Analyzes 4H and 1H candles to determine the higher-timeframe directional bias. Alignment with LTF trend = higher confidence.

### Key Outputs

- `trend` — Direction (bullish/bearish/range), maturity, reliability
- `bos` — Whether BOS detected, direction, volume confirmation
- `choch` — Whether CHoCH detected, significance (major/minor)
- `htfBias` — HTF consensus direction and alignment status
- `proposedDirection` — Set to "long" or "short" based on trend

### Why This Matters

"Trade with the trend" is rule #1. This step tells us WHICH direction to look for entries, and whether higher timeframes agree. CHoCH detection catches reversals early.

---

## Step 5 — Advanced Structure

| Property       | Value                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | ADVANCED                                                                                                                              |
| **Gate**       | No (warnings only — informs scoring)                                                                                                  |
| **Tools**      | C6_DetectTrendExhaustion, C7_DetectRangeExtreme, C8_DetectOverextension, A4_DetectAbnormalVolatility, A5_CalculateDailyRangeRemaining |
| **Depends On** | Steps 3-4 (swings, trend, ATR, RSI)                                                                                                   |
| **Purpose**    | Deeper structural warnings — are we too late in the move?                                                                             |

### What It Does

1. **C6_DetectTrendExhaustion** — Detects signs the trend is running out of steam: contracting swings, RSI divergence, volume fading. Late-trend entries are riskier.
2. **C7_DetectRangeExtreme** — If market is ranging, determines whether price is at the range extreme (good for reversal entries) or mid-range (no-trade zone).
3. **C8_DetectOverextension** — Calculates how far price has moved from the last significant swing relative to ATR. Overextended = likely to pull back.
4. **A4_DetectAbnormalVolatility** — Flags if current volatility is abnormally high (recent ATR spike vs historical). Abnormal vol = widen stops or avoid trading.
5. **A5_CalculateDailyRangeRemaining** — Calculates how much of the Average Daily Range (ADR) has been consumed. If 90%+ of ADR used, no fuel left for a new move.

### Key Outputs

- `exhaustion` — Exhaustion signals and confidence
- `rangeExtreme` — Position within range (if ranging)
- `overextension` — Extension ratio and warning level
- `abnormalVolatility` — Whether volatility regime is abnormal
- `dailyRangeRemaining` — Percentage of ADR still available

### Why This Matters

Even a perfect setup in the wrong context loses money. These tools prevent entering at the tail end of a move or during chaotic volatility. They feed into the scoring deductions in Step 13.

---

## Step 6 — Zone Detection

| Property       | Value                                                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | ZONES                                                                                                                                                                            |
| **Gate**       | No (but critical for entry location selection)                                                                                                                                   |
| **Tools**      | D1_DetectSupportResistance, D2_DetectSupplyDemand, D3_DetectOrderBlocks, D4_ClassifyZoneStrength, D5_GetKeyInstitutionalLevels, D6_ProjectHTFZoneToLTF, D7_DetectMitigationBlock |
| **Depends On** | Steps 3-4 (swings, trend)                                                                                                                                                        |
| **Purpose**    | Map all tradeable zones on the chart                                                                                                                                             |

### What It Does

1. **D1_DetectSupportResistance** — Classical S/R detection from swing point clusters and price reactions. Zones where price repeatedly bounced.
2. **D2_DetectSupplyDemand** — ICT-style supply/demand zone detection. Identifies the origin candles of impulsive moves (base → impulse → base).
3. **D3_DetectOrderBlocks** — Detects order blocks (last opposing candle before impulse). These are institutional entry points that often get retested.
4. **D4_ClassifyZoneStrength** — Scores each zone (A/B/C) based on: HTF alignment, proximity to round numbers, number of failed break attempts, freshness.
5. **D5_GetKeyInstitutionalLevels** — Maps key levels: previous day/week/month highs/lows, daily/weekly/monthly opens, round numbers. These are where big money operates.
6. **D6_ProjectHTFZoneToLTF** — Takes zones from higher timeframes and precisely maps them onto the entry timeframe chart. HTF zones are stronger.
7. **D7_DetectMitigationBlock** — Identifies zones that have been "mitigated" (broken then retested as opposite). A broken support becoming resistance = mitigation block.

### Key Outputs

- `supportResistanceZones` — Classical S/R zones
- `supplyDemandZones` — S/D zones with imbalance origin
- `orderBlocks` — Order block locations
- `zoneStrengths` — Map of zone ID → strength grade
- `institutionalLevels` — Key institutional levels
- `htfProjectedZones` — HTF zones on LTF chart
- `mitigationBlocks` — Mitigated (flipped) zones
- `allZones` — Combined master zone list

### Why This Matters

"Where" you enter is as important as "when." The best entries happen at fresh, strong zones with HTF alignment. This step builds the complete zone map that entry signals (Step 9) and confluence (Step 10) rely on.

---

## Step 7 — Liquidity Analysis

| Property       | Value                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| **Phase**      | LIQUIDITY                                                                                                     |
| **Gate**       | No (informs entry timing and SL placement)                                                                    |
| **Tools**      | E1_DetectFVG, E2_DetectLiquidityPools, E3_DetectLiquiditySweep, E4_DetectInducement, E5_DetectStopHuntPattern |
| **Depends On** | Steps 3-6 (swings, trend, zones)                                                                              |
| **Purpose**    | Map imbalances, liquidity pools, and trap patterns                                                            |

### What It Does

1. **E1_DetectFVG** — Detects Fair Value Gaps (3-candle imbalances where middle candle's body doesn't overlap with outer candle wicks). Price tends to fill these gaps.
2. **E2_DetectLiquidityPools** — Identifies clusters of equal highs/lows where stop losses accumulate. Smart money targets these pools before reversing.
3. **E3_DetectLiquiditySweep** — Detects when price spiked through a liquidity pool and immediately reversed. A sweep = liquidity collected = potential entry signal.
4. **E4_DetectInducement** — Detects small structural breaks designed to trap retail traders into the wrong direction. Price breaks a minor level, traps shorts/longs, then reverses.
5. **E5_DetectStopHuntPattern** — Multi-factor stop hunt detection: price moves above/below a key level, collects stops, then reverses with momentum. The ultimate institutional entry pattern.

### Key Outputs

- `fvgs` — Fair value gaps with fill probability
- `liquidityPools` — Equal high/low clusters
- `liquiditySweeps` — Confirmed sweep events
- `inducements` — Inducement trap locations
- `stopHunts` — Stop hunt patterns detected

### Why This Matters

Understanding liquidity is what separates retail from institutional analysis. Entering AFTER a liquidity sweep (when smart money has filled orders) dramatically improves win rate. Placing SL behind a swept pool is the safest placement.

---

## Step 8 — Volume & Momentum

| Property       | Value                                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | MOMENTUM                                                                                                                                                                        |
| **Gate**       | No (feeds scoring and confirmation)                                                                                                                                             |
| **Tools**      | F1_AnalyzeVolume, F2_DetectVolumeDivergence, F3_CalculateVWAP, F4_DetectVolumeClusters, F6_DetectVolatilityRegime, F7_DetectGap, F8_DetectRSIDivergence, F9_DetectMomentumShift |
| **Depends On** | Steps 3-4 (swings, ATR)                                                                                                                                                         |
| **Purpose**    | Comprehensive volume and momentum confirmation                                                                                                                                  |

### What It Does

1. **F1_AnalyzeVolume** — Calculates volume profile: above/below average, climax detection, dry-up detection. Volume confirms (or denies) price moves.
2. **F2_DetectVolumeDivergence** — Price making new highs but volume declining = hidden divergence. The move is weakening even though price looks strong.
3. **F3_CalculateVWAP** — Volume-Weighted Average Price with bands. Institutional benchmark — price below VWAP = "cheap", above = "expensive."
4. **F4_DetectVolumeClusters** — Maps where the most volume transacted (volume profile). These are "accepted value" areas that act as magnets.
5. **F6_DetectVolatilityRegime** — Classifies current volatility as low/normal/high/extreme relative to recent history. Affects SL width and position sizing.
6. **F7_DetectGap** — Detects price gaps between sessions or candles. Gaps tend to fill (gap-fill trades) or act as continuation signals (breakaway gaps).
7. **F8_DetectRSIDivergence** — Classical RSI divergence: price HH with RSI LH (bearish) or price LL with RSI HL (bullish). Powerful reversal signal.
8. **F9_DetectMomentumShift** — Detects momentum acceleration/deceleration. When momentum shifts in favor of our direction = strong confirmation.

### Key Outputs

- `volumeAnalysis` — Status (climax/above_avg/normal/dry), recent trend
- `volumeDivergence` — Detected divergences with significance
- `vwap` — VWAP value and band levels
- `volumeClusters` — High-volume price zones
- `volatilityRegime` — Current regime classification
- `gaps` — Detected gaps with fill status
- `rsiDivergence` — RSI divergence signals
- `momentumShift` — Momentum direction and score

### Why This Matters

Price without volume is a rumor. Volume confirms whether moves are "real" (strong participation) or "fake" (thin market, likely to reverse). VWAP is the institutional fair value. Divergences warn of impending reversals before they happen.

---

## Step 9 — Entry Signals

| Property       | Value                                                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | SIGNALS                                                                                                                      |
| **Gate**       | No (but no signal = no trade in scoring)                                                                                     |
| **Tools**      | G1_DetectEngulfing, G2_DetectPinBar, G3_DetectInsideBar, G4_DetectDojiStar, G5_DetectBreakAndRetest, G6_DetectFailedBreakout |
| **Depends On** | Steps 6-7 (zones, liquidity for context grading)                                                                             |
| **Purpose**    | Scan for actionable candlestick patterns and structural setups                                                               |

### What It Does

1. **G1_DetectEngulfing** — Detects bullish/bearish engulfing candles. Graded A/B/C based on whether they occur at a zone, after a sweep, with high volume.
2. **G2_DetectPinBar** — Detects pin bars (long wick rejection candles). Best when occurring at zone extremes with wick into liquidity.
3. **G3_DetectInsideBar** — Detects inside bars (consolidation before expansion). Breakout direction aligns with bias for continuation trades.
4. **G4_DetectDojiStar** — Detects doji star patterns (indecision followed by decisional candle). Effective reversal signal at extremes.
5. **G5_DetectBreakAndRetest** — Detects break of a level followed by retest as new support/resistance. The classic "sniper entry" pattern.
6. **G6_DetectFailedBreakout** — Detects false breakouts where price broke a level then immediately reversed back. Strong counter-trend signal.

### Grading System

Each pattern is graded **A**, **B**, or **C**:

- **A**: Pattern at a fresh strong zone, after liquidity sweep, with volume confirmation
- **B**: Pattern at a zone OR with one confirming factor
- **C**: Pattern in isolation without supporting context

### Key Outputs

- Individual pattern results per tool
- `bestEntrySignal` — The highest-graded signal found (used in Steps 10-13)

### Why This Matters

The entry trigger tells you WHEN to enter. A grade-A engulfing at a fresh order block after a liquidity sweep is the highest-probability entry possible. Grade-C patterns without context are low-probability gambles.

---

## Step 10 — Entry Confirmation 🚧 GATE

| Property       | Value                                                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | CONFIRM                                                                                                                     |
| **Gate**       | **YES** — wrong location = pipeline abort                                                                                   |
| **Tools**      | H1_WaitForCandleClose, H2_DetectRecoveryCandle, H3_CalculatePremiumDiscount, H4_CalculateFibonacciLevels, H5_FindConfluence |
| **Depends On** | Steps 3-9 (structure, zones, liquidity, signals)                                                                            |
| **Purpose**    | Validate entry conditions before committing                                                                                 |

### What It Does

1. **H1_WaitForCandleClose** — Verifies the signal candle has fully closed. Never enter on an incomplete candle — it can form differntly by close.
2. **H2_DetectRecoveryCandle** — After a liquidity sweep, checks for a recovery candle (strong close back into range). Confirms the sweep was followed by institutional buying/selling.
3. **H3_CalculatePremiumDiscount** — Calculates where price sits in the current swing range. **HARD RULE: Never buy in premium (top 50%), never sell in discount (bottom 50%).**
4. **H4_CalculateFibonacciLevels** — Calculates Fibonacci retracement levels. The Optimal Trade Entry (OTE) zone is 0.618-0.786 retracement.
5. **H5_FindConfluence** — Counts how many independent factors align at the proposed entry: zone + Fibonacci + VWAP + institutional level + etc. More confluence = higher probability.

### Gate Logic

```
PASS: Price is in correct premium/discount zone for the trade direction
BLOCK: Buying in premium OR selling in discount (violates market structure logic)
```

### Key Outputs

- `candleClosed` — Boolean confirmation
- `recoveryCandle` — Recovery strength assessment
- `premiumDiscount` — Position in swing range (premium/discount/equilibrium)
- `fibLevels` — Key Fibonacci levels and OTE zone
- `confluence` — Confluence count and details

### Why This Matters

This is the "Am I in the right location?" check. The biggest edge in trading comes from entering in discount for longs and premium for shorts. The confluence count directly correlates with win rate.

---

## Step 11 — Risk Calculation 🚧 GATE

| Property       | Value                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | RISK                                                                                                                                          |
| **Gate**       | **YES** — RR < 2.0 or exposure exceeded = pipeline abort                                                                                      |
| **Tools**      | D8_MapZoneBlockers, I1_CalculateSLPlacement, I2_CalculateTPTargets, I3_CalculateRiskReward, I4_CalculatePositionSize, I5_CheckMaxOpenExposure |
| **Depends On** | Steps 3-10 (structure, zones, liquidity, entry location)                                                                                      |
| **Purpose**    | Calculate the complete trade setup: SL, TP, RR, lot size                                                                                      |

### What It Does

1. **D8_MapZoneBlockers** — Identifies zones/levels between entry and target that could block price. If TP is blocked by a strong zone, the trade may not reach target.
2. **I1_CalculateSLPlacement** — Calculates optimal stop loss using: nearest zone + ATR buffer + spread. Options: aggressive (zone edge), moderate (zone + 0.5 ATR), conservative (zone + 1 ATR).
3. **I2_CalculateTPTargets** — Calculates TP1 (1.5R), TP2 (2R), TP3 (3R) adjusted for blockers. If a strong zone blocks TP2, the TP is pulled to just before the zone.
4. **I3_CalculateRiskReward** — Final RR calculation including spread and estimated slippage. **HARD RULE: RR must be ≥ 2.0.**
5. **I4_CalculatePositionSize** — Calculates lot size from: account balance × risk percent ÷ (SL pips × pip value). Never risk more than the configured percent per trade.
6. **I5_CheckMaxOpenExposure** — Checks total portfolio exposure with the new trade. Prevents concentration risk.

### Gate Logic

```
PASS: Risk/Reward ≥ 2.0 AND total exposure within limits
BLOCK: RR too low OR would exceed max exposure
```

### Key Outputs

- `slPlacement` — SL levels (aggressive/moderate/conservative) with recommended
- `tpTargets` — TP1, TP2, TP3 with blocker adjustments
- `riskReward` — Raw and adjusted RR ratios
- `positionSize` — Lot size and risk amount in currency
- `exposureCheck` — Portfolio exposure assessment
- `zoneBlockers` — Obstacles between entry and targets

### Why This Matters

"It's not about the win rate, it's about the RR." A 40% win rate with 3:1 RR is consistently profitable. This step ensures every trade has mathematical edge and doesn't over-expose the account.

---

## Step 12 — Execution Safety 🚧 GATE

| Property       | Value                                                             |
| -------------- | ----------------------------------------------------------------- |
| **Phase**      | SAFETY                                                            |
| **Gate**       | **YES** — spread > 15% of SL or correlation risk = pipeline abort |
| **Tools**      | J1_MonitorSpread, J2_CheckCorrelation                             |
| **Depends On** | Step 11 (SL distance)                                             |
| **Purpose**    | Last safety check before the scoring verdict                      |

### What It Does

1. **J1_MonitorSpread** — Compares current spread to average spread and to SL distance. If spread is ≥15% of SL, the risk/reward is significantly degraded by execution costs.
2. **J2_CheckCorrelation** — Checks if the proposed trade is highly correlated with existing open positions. Two long EUR/USD + long GBP/USD = doubled USD short exposure.

### Gate Logic

```
PASS: Spread acceptable AND correlation safe
BLOCK: Spread too wide (>15% of SL) OR high unhedged correlation
```

### Key Outputs

- `spreadOk` — Boolean
- `spreadResult` — Spread analysis with ratio to SL
- `correlationOk` — Boolean
- `correlationResult` — Correlated pairs identified

### Why This Matters

A perfectly analyzed trade can still lose money if spread eats too much of the SL, or if correlated positions multiply risk. These are execution-layer concerns that analysis alone can't solve.

---

## Step 13 — Scoring & Verdict 🚧 GATE (FINAL)

| Property       | Value                                                                    |
| -------------- | ------------------------------------------------------------------------ |
| **Phase**      | VERDICT                                                                  |
| **Gate**       | **YES** — this is the FINAL pass/fail decision                           |
| **Tools**      | K1_ResolveConflicts, K2_ScoreSetup, K3_PreEntryChecklist                 |
| **Depends On** | Steps 1-12 (all prior analysis)                                          |
| **Purpose**    | Score the setup, resolve conflicts, make the binary TRADE/BLOCK decision |

### What It Does

1. **K1_ResolveConflicts** — Weighs all directional signals (trend, BOS, CHoCH, HTF bias, momentum, entry patterns) to resolve any conflicts. Unanimous alignment = highest confidence.
2. **K2_ScoreSetup** — Scores the setup 0-10 based on: zone quality, entry signal grade, confluence count, RR ratio, location correctness, volume confirmation, HTF alignment. Applies deductions for warnings (exhaustion, overextension, etc.).
3. **K3_PreEntryChecklist** — Runs the 21-point binary checklist. Each item is pass/fail. **Score ≥ 7 and checklist pass = TRADE. Otherwise = BLOCK.**

### Gate Logic

```
PASS: Score ≥ 7/10 AND K3 checklist passes (all critical items green)
BLOCK: Score < 7 OR checklist fails
```

### Key Outputs

- `conflictResolution` — Resolved direction and unanimity assessment
- `setupScore` — Score (0-10) with detailed breakdown and deductions
- `preEntryChecklist` — Pass/fail with list of any failures
- `finalVerdict` — "TRADE" or "BLOCK"

### Why This Matters

This is the gatekeeper. It prevents marginal setups from being traded. A score of 6/10 means "interesting pattern but not enough edge." Only elite setups (7+) get executed. The checklist catches edge cases the score might miss.

---

## Step 14 — Trade Execution (Post-Verdict)

| Property       | Value                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| **Phase**      | EXECUTE                                                                                                      |
| **Gate**       | No (only runs if Step 13 passes)                                                                             |
| **Tools**      | K4_GenerateTradeNarrative, K5_SaveEntrySnapshot, M4_CreateSetup, M7_LogTradeEvent, N3_GetCorrelatedAssetBias |
| **Depends On** | Step 13 (verdict = TRADE)                                                                                    |
| **Purpose**    | Record the trade decision with full audit trail                                                              |

### What It Does

1. **N3_GetCorrelatedAssetBias** — Final check on correlated asset bias (e.g., DXY direction if trading EUR/USD). Enriches the narrative.
2. **K4_GenerateTradeNarrative** — Generates a human-readable trade thesis: "Long EUR/USD at 1.1780 because [trend + zone + sweep + engulfing + HTF aligned]. SL below OB at 1.1750, TP1 at 1.1840 (2R)."
3. **K5_SaveEntrySnapshot** — Saves an immutable snapshot of ALL analysis state at time of entry. Used for post-trade replay and learning.
4. **M4_CreateSetup** — Creates the formal setup record with all trade parameters. This is the "order ticket."
5. **M7_LogTradeEvent** — Logs the SETUP_CREATED event for audit trail and statistics.

### Key Outputs

- `tradeNarrative` — Human-readable trade thesis
- `entrySnapshot` — Immutable analysis snapshot (for replay)
- `setupRecord` — Formal setup record with ID
- `tradeEvent` — Logged event

### Why This Matters

Every trade needs a clear thesis written BEFORE entry (not rationalized after). The snapshot enables post-trade analysis: "Was the analysis correct? Did I follow my process?" This is how traders improve over time.

---

## Step 15 — Trade Management (Post-Entry Loop)

| Property       | Value                                                                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | MANAGEMENT                                                                                                                                           |
| **Gate**       | No (runs continuously while trade is open)                                                                                                           |
| **Tools**      | L1_ValidateSetup, L2_ManageBreakeven, L3_TrailStopLoss, L4_ManagePartialClose, L5_DetectTradeExitSignal, M2_GetActiveStructures, M3_UpdateZoneStatus |
| **Depends On** | Step 14 (active trade)                                                                                                                               |
| **Purpose**    | Actively manage the open trade until exit                                                                                                            |

### What It Does

1. **M2_GetActiveStructures** — Gets current active structural elements (zones still in play, new structures formed since entry)
2. **L1_ValidateSetup** — Checks if the original trade thesis is still valid. If the zone broke or trend reversed, the setup is invalidated.
3. **L2_ManageBreakeven** — Moves SL to breakeven once price reaches 1R in profit. Eliminates risk while keeping upside.
4. **L3_TrailStopLoss** — Trails the stop loss behind swing points as the trade progresses. Locks in profits as the move develops.
5. **L4_ManagePartialClose** — Manages partial position closes at TP1 (50%), TP2 (25%), letting the rest run to TP3 or trail.
6. **L5_DetectTradeExitSignal** — Detects reasons to exit early: opposing CHoCH, exhaustion, reversal candle, etc.
7. **M3_UpdateZoneStatus** — Updates zone state based on how price interacted with them during the trade.

### Calling Pattern

```typescript
// Called in a loop while trade is active
while (tradeIsOpen) {
  const result = executeStep15_TradeManagement(config, state, {
    currentPrice: livePrice,
    currentCandles: latestCandles,
    setupId: "...",
    tp1Hit: false,
    tp2Hit: false,
  });

  if (result.results.shouldExit) break;
  await sleep(interval);
}
```

### Key Outputs

- `shouldExit` — Whether to close the trade
- `exitReason` — Why (if exiting)
- Trailing SL updates
- Partial close signals
- Setup validity status

### Why This Matters

Good entries with bad management = breakeven at best. Breakeven management eliminates risk, trailing captures trends, partial closes lock in profit while keeping asymmetric upside. Exit detection prevents giving back gains.

---

## Step 16 — Post-Trade Analysis

| Property       | Value                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Phase**      | LEARNING                                                                                                            |
| **Gate**       | No (runs after trade closes)                                                                                        |
| **Tools**      | O1_LogCompletedTrade, O2_ReplayLoss, O3_CalculatePerformanceStats, O4_AnalyzeSetupEffectiveness, M5_InvalidateSetup |
| **Depends On** | Trade completion                                                                                                    |
| **Purpose**    | Learn from the trade — record, analyze, improve                                                                     |

### What It Does

1. **O1_LogCompletedTrade** — Logs the complete trade record: entry, exit, P&L, hold duration, management actions taken, maximum favorable/adverse excursion.
2. **O2_ReplayLoss** (losses only) — Replays the analysis from the entry snapshot to find what went wrong. Was the entry wrong? The SL too tight? Did we miss a signal?
3. **O3_CalculatePerformanceStats** — Calculates running statistics: win rate, average RR, profit factor, best/worst trades, streak data.
4. **O4_AnalyzeSetupEffectiveness** — Groups trades by setup type (engulfing, break-and-retest, etc.) to find which patterns work best for this trader/market.
5. **M5_InvalidateSetup** — Marks the setup as completed/invalidated in the state store.

### Key Outputs

- Complete trade log record
- Loss replay insights (for losses)
- Running performance statistics
- Setup type win rates

### Why This Matters

Trading is an iterative process. Without structured post-trade analysis, you can't know if your edge is real or luck. This data feeds back into future decisions: if a setup type has <40% win rate, you should stop trading it.

---

## Gate Summary

| Step | Gate Name          | Blocks If...                                                     |
| ---- | ------------------ | ---------------------------------------------------------------- |
| 1    | Data Validation    | Data stale or corrupted                                          |
| 2    | Pre-Flight         | Account unhealthy, drawdown hit, loss streak, dead session, news |
| 10   | Entry Confirmation | Wrong premium/discount location                                  |
| 11   | Risk Calculation   | RR < 2.0 or exceeds exposure limits                              |
| 12   | Execution Safety   | Spread > 15% of SL or correlation risk                           |
| 13   | Scoring & Verdict  | Score < 7/10 or checklist fails                                  |

If **any gate fails**, the pipeline **immediately aborts** and returns `ABORTED` with the reason. No trade is placed.

---

## Tool Reference (All 83 Tools by Step)

| Step | ID  | Tool Name                    | Category         |
| ---- | --- | ---------------------------- | ---------------- |
| 0    | N1  | ScanSymbols                  | multi-symbol     |
| 0    | N2  | RankSetupsByQuality          | multi-symbol     |
| 1    | A1  | ValidateDataFreshness        | data-quality     |
| 1    | A2  | ValidateDataIntegrity        | data-quality     |
| 2    | A3  | CheckAccountHealth           | data-quality     |
| 2    | B1  | CheckDrawdownLimit           | circuit-breakers |
| 2    | B2  | CheckConsecutiveLosses       | circuit-breakers |
| 2    | B3  | CheckSessionFilter           | circuit-breakers |
| 2    | B4  | CheckNewsCalendar            | circuit-breakers |
| 3    | C1  | IdentifySwingPoints          | structure        |
| 3    | F5  | CalculateATR                 | momentum         |
| 3    | F10 | CalculateRSI                 | momentum         |
| 4    | C2  | DetectTrend                  | structure        |
| 4    | C3  | DetectBOS                    | structure        |
| 4    | C4  | DetectCHoCH                  | structure        |
| 4    | C5  | GetHTFBias                   | structure        |
| 5    | C6  | DetectTrendExhaustion        | structure        |
| 5    | C7  | DetectRangeExtreme           | structure        |
| 5    | C8  | DetectOverextension          | structure        |
| 5    | A4  | DetectAbnormalVolatility     | data-quality     |
| 5    | A5  | CalculateDailyRangeRemaining | data-quality     |
| 6    | D1  | DetectSupportResistance      | zones            |
| 6    | D2  | DetectSupplyDemand           | zones            |
| 6    | D3  | DetectOrderBlocks            | zones            |
| 6    | D4  | ClassifyZoneStrength         | zones            |
| 6    | D5  | GetKeyInstitutionalLevels    | zones            |
| 6    | D6  | ProjectHTFZoneToLTF          | zones            |
| 6    | D7  | DetectMitigationBlock        | zones            |
| 7    | E1  | DetectFVG                    | imbalance        |
| 7    | E2  | DetectLiquidityPools         | imbalance        |
| 7    | E3  | DetectLiquiditySweep         | imbalance        |
| 7    | E4  | DetectInducement             | imbalance        |
| 7    | E5  | DetectStopHuntPattern        | imbalance        |
| 8    | F1  | AnalyzeVolume                | momentum         |
| 8    | F2  | DetectVolumeDivergence       | momentum         |
| 8    | F3  | CalculateVWAP                | momentum         |
| 8    | F4  | DetectVolumeClusters         | momentum         |
| 8    | F6  | DetectVolatilityRegime       | momentum         |
| 8    | F7  | DetectGap                    | momentum         |
| 8    | F8  | DetectRSIDivergence          | momentum         |
| 8    | F9  | DetectMomentumShift          | momentum         |
| 9    | G1  | DetectEngulfing              | entry-signals    |
| 9    | G2  | DetectPinBar                 | entry-signals    |
| 9    | G3  | DetectInsideBar              | entry-signals    |
| 9    | G4  | DetectDojiStar               | entry-signals    |
| 9    | G5  | DetectBreakAndRetest         | entry-signals    |
| 9    | G6  | DetectFailedBreakout         | entry-signals    |
| 10   | H1  | WaitForCandleClose           | entry-confirm    |
| 10   | H2  | DetectRecoveryCandle         | entry-confirm    |
| 10   | H3  | CalculatePremiumDiscount     | entry-confirm    |
| 10   | H4  | CalculateFibonacciLevels     | entry-confirm    |
| 10   | H5  | FindConfluence               | entry-confirm    |
| 11   | D8  | MapZoneBlockers              | zones            |
| 11   | I1  | CalculateSLPlacement         | risk             |
| 11   | I2  | CalculateTPTargets           | risk             |
| 11   | I3  | CalculateRiskReward          | risk             |
| 11   | I4  | CalculatePositionSize        | risk             |
| 11   | I5  | CheckMaxOpenExposure         | risk             |
| 12   | J1  | MonitorSpread                | execution        |
| 12   | J2  | CheckCorrelation             | execution        |
| 13   | K1  | ResolveConflicts             | scoring          |
| 13   | K2  | ScoreSetup                   | scoring          |
| 13   | K3  | PreEntryChecklist            | scoring          |
| 14   | K4  | GenerateTradeNarrative       | scoring          |
| 14   | K5  | SaveEntrySnapshot            | scoring          |
| 14   | M4  | CreateSetup                  | state            |
| 14   | M7  | LogTradeEvent                | state            |
| 14   | N3  | GetCorrelatedAssetBias       | multi-symbol     |
| 15   | L1  | ValidateSetup                | management       |
| 15   | L2  | ManageBreakeven              | management       |
| 15   | L3  | TrailStopLoss                | management       |
| 15   | L4  | ManagePartialClose           | management       |
| 15   | L5  | DetectTradeExitSignal        | management       |
| 15   | M2  | GetActiveStructures          | state            |
| 15   | M3  | UpdateZoneStatus             | state            |
| 16   | O1  | LogCompletedTrade            | post-trade       |
| 16   | O2  | ReplayLoss                   | post-trade       |
| 16   | O3  | CalculatePerformanceStats    | post-trade       |
| 16   | O4  | AnalyzeSetupEffectiveness    | post-trade       |
| 16   | M5  | InvalidateSetup              | state            |

---

## Data Flow Diagram

```
External Data (TwelveData MCP)
       │
       ▼
┌──────────────────┐
│  PipelineConfig  │  ← Account state, candles, settings
└──────┬───────────┘
       │
       ▼
[Step 1] Validate Data ──────── GATE ── abort if stale/bad
       │
       ▼
[Step 2] Pre-Flight ─────────── GATE ── abort if unfit
       │
       ▼
[Step 3] Foundation ──────────────────── swingPoints, ATR, RSI
       │                                        │
       ▼                                        ▼
[Step 4] Structure ──── trend, BOS, CHoCH, HTF ──→  proposedDirection
       │                                        │
       ▼                                        ▼
[Step 5] Advanced ──── exhaustion, overext ─────→  warnings
       │
       ▼
[Step 6] Zones ──── S/R, S/D, OBs, institutional ──→  allZones
       │
       ▼
[Step 7] Liquidity ──── FVGs, pools, sweeps ──→  timing signals
       │
       ▼
[Step 8] Volume ──── confirmations, divergences ──→  momentum info
       │
       ▼
[Step 9] Signals ──── candle patterns ──→  bestEntrySignal
       │
       ▼
[Step 10] Confirm ────── GATE ── abort if wrong location
       │
       ▼
[Step 11] Risk ────────── GATE ── abort if RR < 2.0
       │
       ▼
[Step 12] Safety ──────── GATE ── abort if spread/correlation bad
       │
       ▼
[Step 13] Verdict ─────── GATE ── final binary TRADE/BLOCK
       │
       ▼
[Step 14] Execute ──── narrative, snapshot, record
       │
       ▼
[Step 15] Manage ──── breakeven, trail, partials, exit  [LOOP]
       │
       ▼
[Step 16] Learn ──── log, replay, stats, effectiveness
```

---

## Usage Example

```typescript
import { runPipeline } from "./workflow/index.js";
import { executeStep0_MultiSymbolScan } from "./workflow/index.js";
import { executeStep15_TradeManagement } from "./workflow/steps/step15-trade-management.js";
import { executeStep16_PostTrade } from "./workflow/steps/step16-post-trade.js";

// 1. Optional: Find best symbol
const scan = executeStep0_MultiSymbolScan({
  watchlist: ["EUR/USD", "GBP/USD", "USD/JPY"],
  trendData: { ... },
});
const bestSymbol = scan.results.bestSymbol;

// 2. Run main pipeline (Steps 1-14)
const result = runPipeline({
  symbol: bestSymbol,
  entryTimeframe: "15min",
  htfTimeframes: ["1h", "4h"],
  candleCount: 50,
  accountBalance: 10000,
  riskPercent: 1.0,
  maxDailyLossPercent: 2.0,
  maxWeeklyLossPercent: 5.0,
  maxConsecutiveLosses: 3,
  maxOpenPositions: 3,
  pipValue: 10,
  currentSpread: 1.2,
  averageSpread: 1.0,
  dailyPnL: -50,
  dailyPnLPercent: -0.5,
  weeklyPnLPercent: -1.0,
  existingExposurePercent: 2.0,
  openPositions: [],
  recentTrades: [{ outcome: "win", timestamp: "..." }],
  entryCandles: [...],  // 50 candles from TwelveData
  htfCandleMap: { "1h": [...], "4h": [...] },
});

// 3. Check result
if (result.finalVerdict === "TRADE") {
  console.log(result.summary.narrative);
  console.log(`Entry: ${result.summary.entry}`);
  console.log(`SL: ${result.summary.stopLoss}`);
  console.log(`TP: ${result.summary.takeProfit1}`);
  console.log(`RR: ${result.summary.riskRewardRatio}`);
  console.log(`Score: ${result.summary.setupScore}/10`);

  // 4. Manage trade in loop (Step 15)
  // ... call executeStep15_TradeManagement repeatedly

  // 5. After trade closes (Step 16)
  // ... call executeStep16_PostTrade once
}
```

---

## Architecture Decisions

1. **Sequential over parallel** — Each step depends on prior state. No parallelism within the pipeline.
2. **Gate abort** — Early termination saves computation. Why analyze zones if the account is blown?
3. **State accumulation** — `PipelineState` grows with each step. No step modifies prior state.
4. **Tool isolation** — Each step imports only its tools. No step can accidentally call tools from another phase.
5. **Deterministic** — Same inputs always produce same outputs (no random, no network calls within tools).
6. **Step 15/16 separation** — Management and learning are separate lifecycles from analysis. Analysis is one-shot; management is a loop; learning is post-hoc.
