# Trading Agent — Complete Tool Specification v1.0

> **83 tools. 9 gates. Zero room for error.**
>
> Every tool exists because a specific failure mode was identified that would cause real trading losses.
> If a tool doesn't prevent a loss or improve accuracy, it was removed.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Tool Categories & Complete Specifications](#2-tool-categories--complete-specifications)
3. [The 9-Gate Pre-Entry Kill Chain](#3-the-9-gate-pre-entry-kill-chain)
4. [Post-Entry Management Loop](#4-post-entry-management-loop)
5. [Post-Trade Learning Loop](#5-post-trade-learning-loop)
6. [Tool Interaction Map](#6-tool-interaction-map)
7. [Key Modifications & Design Notes](#7-key-modifications--design-notes)
8. [Implementation Priority](#8-implementation-priority)

---

## 1. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                     CLAUDE OPUS (AGENT BRAIN)                   │
│                  Tool selector + Conflict resolver               │
│              Max 3-5 LLM calls per setup evaluation              │
└──────────┬──────────────────────────────────────┬───────────────┘
           │ calls tools                          │ reads state
           ▼                                      ▼
┌──────────────────────┐              ┌───────────────────────────┐
│   CUSTOM MCP TOOLS   │              │     REDIS STATE STORE     │
│   (83 tools below)   │◄────────────►│  Zones, Setups, Trades    │
│   Deterministic code │              │  Lifecycle, Event Log     │
└──────────┬───────────┘              └───────────────────────────┘
           │ fetches data
           ▼
┌──────────────────────┐              ┌───────────────────────────┐
│  TWELVE DATA MCP     │              │     OANDA BROKER API      │
│  OHLC, Price, Quote  │              │  Orders, Positions, P&L   │
│  (already working)   │              │  (Phase 2)                │
└──────────────────────┘              └───────────────────────────┘
```

**Core principles:**

- Agent = tool selector (decides WHAT to check next), NOT decision maker
- Rule engine = final authority (deterministic code, not LLM guessing)
- LLM only used for: tool selection ordering + conflict resolution (1 tool)
- All pattern/structure detection = pure code
- All risk management = pure code
- All trade management = pure code

**Multi-Timeframe Strategy:**

- **1H** → Trend direction (bias)
- **15m** → Market structure (pullback, breakout, range)
- **5m** → Entry signal (patterns, confirmations)

---

## 2. Tool Categories & Complete Specifications

---

### CATEGORY A — Data Quality & System Health (5 tools)

These run FIRST before any analysis. If any fail, the entire cycle is aborted.

---

#### A1. `ValidateDataFreshness`

**Purpose:** Verify that OHLC data from Twelve Data is current, not cached/delayed.

**Inputs:**

```typescript
{
  symbol: string; // "EUR/USD"
  timeframe: string; // "5min"
  lastCandleTime: string; // ISO timestamp from data response
}
```

**Outputs:**

```typescript
{
  fresh: boolean; // true if within acceptable lag
  lagSeconds: number; // how old the data is
  expectedNextCandle: string; // when next candle should arrive
  serverTimeDelta: number; // our clock vs exchange time difference
}
```

**Failure mode it prevents:** Making decisions on data that's 5-10 minutes old → phantom patterns that no longer exist.

**Hard rules:**

- If lag > 2× timeframe period → BLOCK all analysis
- Server time delta > 30 sec → WARNING (clock sync issue)

---

#### A2. `ValidateDataIntegrity`

**Purpose:** Check OHLC data for errors, anomalies, and corruption before any tool processes it.

**Inputs:**

```typescript
{
  candles: OHLC[];     // array of candles to validate
  symbol: string;
  timeframe: string;
}
```

**Outputs:**

```typescript
{
  valid: boolean;
  issues: Array<{
    type: "impossible_ohlc" | "missing_candle" | "duplicate_timestamp" |
          "spike_anomaly" | "zero_volume" | "flat_candle_sequence";
    index: number;
    details: string;
  }>;
  cleanedCandles: OHLC[];  // with anomalies removed/interpolated
  trustScore: number;       // 0-100, how reliable this data is
}
```

**Failure mode it prevents:** Data error from API (candle where high < low, phantom spike that didn't happen, missing candles creating false gaps). All downstream tools would see fake patterns.

**Checks performed:**

- high >= low, high >= open, high >= close (for each candle)
- No timestamp gaps (missing candles)
- No duplicate timestamps
- No single candle > 5× ATR (potential data spike)
- No sequence of 10+ identical candles (stale/frozen feed)
- Volume not zero for extended periods

---

#### A3. `CheckAccountHealth`

**Purpose:** Verify account status before any analysis begins.

**Inputs:**

```typescript
{
  brokerId: string; // "oanda" (or "paper" during Phase 1)
}
```

**Outputs:**

```typescript
{
  healthy: boolean;
  balance: number;
  equity: number;
  marginUsed: number;
  marginAvailable: number;
  marginLevel: number;        // equity/margin as %
  openPositionCount: number;
  dailyPnL: number;
  dailyPnLPercent: number;
  issues: string[];            // e.g., ["margin below 200%", "daily loss at -1.8%"]
}
```

**Failure mode it prevents:** Entering a trade with insufficient margin, or when account is already under distress. Could trigger margin call.

**Hard rules:**

- marginLevel < 300% → BLOCK (buffer for adverse moves)
- openPositionCount >= maxAllowed → BLOCK
- dailyPnLPercent < -2% → triggers CheckDrawdownLimit

---

#### A4. `DetectAbnormalVolatility`

**Purpose:** Detect flash crashes, news spikes, or market dislocations that make technical analysis unreliable.

**Inputs:**

```typescript
{
  candles: OHLC[];
  symbol: string;
  timeframe: string;
  atr: number;        // current ATR value from CalculateATR
}
```

**Outputs:**

```typescript
{
  abnormal: boolean;
  type: "flash_crash" | "news_spike" | "liquidity_void" | "none";
  magnitude: number;       // how many ATRs was the move
  affectedCandles: number[];
  recoveryLikelihood: "high" | "medium" | "low";
  recommendation: "freeze_analysis" | "wait_N_candles" | "proceed";
  waitCandles: number;     // how many candles to wait before trusting data
}
```

**Failure mode it prevents:** Flash crash → all tools see massive bearish BOS/CHoCH → agent shorts → price retraces 80% in next 5 min → blown SL.

**Detection criteria:**

- Single candle move > 5× ATR → "news_spike"
- 3+ candles in same direction each > 3× ATR → "flash_crash"
- Candle with body < 10% of range (all wick) after huge move → "liquidity_void"
- Recovery: if price immediately reverses >50% of the spike → high recovery likelihood

---

#### A5. `CalculateDailyRangeRemaining`

**Purpose:** Determine how much "fuel" is left for the day based on average daily range.

**Inputs:**

```typescript
{
  symbol: string;
  todayHigh: number;
  todayLow: number;
  adrPeriod: number; // lookback for Average Daily Range (default: 14)
}
```

**Outputs:**

```typescript
{
  averageDailyRange: number; // ADR in pips (e.g., 82 pips for EUR/USD)
  todayRange: number; // how much has moved today
  rangeUsedPercent: number; // todayRange / ADR as %
  estimatedRemaining: number; // ADR - todayRange
  exhausted: boolean; // rangeUsedPercent > 85%
}
```

**Failure mode it prevents:** EUR/USD ADR is 80 pips, already moved 75 pips today. You enter expecting 40 pip move → price has no statistical fuel left → chop → loss.

**Hard rules:**

- rangeUsedPercent > 85% → BLOCK (not enough range left)
- rangeUsedPercent > 70% → reduce TP expectations (TP1 only, no runners)

---

### CATEGORY B — Circuit Breakers & Session Filters (4 tools)

Hard stops that override all other analysis. Non-negotiable.

---

#### B1. `CheckDrawdownLimit`

**Purpose:** Track daily P&L and halt trading if daily loss limit is hit.

**Inputs:**

```typescript
{
  dailyPnL: number;
  dailyPnLPercent: number;
  dailyLossLimitPercent: number; // default: -2%
  weeklyLossLimitPercent: number; // default: -5%
  weeklyPnLPercent: number;
}
```

**Outputs:**

```typescript
{
  canTrade: boolean;
  dailyRemaining: number;        // how much more can be lost today
  weeklyRemaining: number;
  reason?: string;                // "Daily loss limit reached (-2.1%)"
  cooldownUntil?: string;         // timestamp when trading resumes
}
```

**Failure mode it prevents:** 3 losses → emotional, take 3 more → emotional, take 3 more → -8% day → account damaged. This is the #1 killer of retail traders.

**Hard rules:**

- Daily loss > 2% → STOP for the day (no override)
- Weekly loss > 5% → STOP for the week
- Winning day reverses to losing → reduce size for next trade

---

#### B2. `CheckConsecutiveLosses`

**Purpose:** Count sequential losses and force cooldown after threshold.

**Inputs:**

```typescript
{
  recentTrades: Array<{ outcome: "win" | "loss"; timestamp: string }>;
  maxConsecutiveLosses: number; // default: 3
}
```

**Outputs:**

```typescript
{
  canTrade: boolean;
  consecutiveLosses: number;
  streakType: "winning" | "losing" | "mixed";
  recommendation: "normal" | "reduced_size" | "increased_confirmation" | "stop";
  cooldownMinutes?: number;
}
```

**Failure mode it prevents:** 3 losses in a row usually means regime changed or you're tilting. Trading through it compounds losses.

**Escalation ladder:**

- 2 consecutive losses → reduce position size by 50%
- 3 consecutive losses → STOP for 2 hours minimum
- 4 consecutive losses (if overridden) → STOP for the day

---

#### B3. `CheckSessionFilter`

**Purpose:** Verify current time is within allowed trading windows.

**Inputs:**

```typescript
{
  symbol: string;
  currentTimeUTC: string;
  tradingDay: string; // "monday" | "tuesday" etc.
}
```

**Outputs:**

```typescript
{
  canTrade: boolean;
  currentSession: "sydney" | "tokyo" | "london" | "newyork" | "closed";
  inKillZone: boolean;
  killZoneName?: string;   // "london_open" | "ny_open" | "london_ny_overlap"
  inRolloverWindow: boolean;
  isWeekendClose: boolean; // Friday 4pm+ EST
  sessionQuality: "prime" | "acceptable" | "low" | "dead";
  reason?: string;
}
```

**Failure mode it prevents:** Trading EUR/USD during Tokyo session (dead volume, random chop), entering during rollover (5pm EST, spreads spike 5-10x), holding into weekend (gap risk).

**Session config (for forex):**

- **Kill zones (PRIME):** London open 2-5am EST, NY open 7-10am EST, Overlap 8-12pm EST
- **Acceptable:** London 5-7am, NY 10am-2pm
- **Low:** Tokyo-London overlap 12-2am EST
- **Dead/BLOCK:** Late NY (2-5pm EST), Rollover (4:55-5:05pm EST), Sydney alone
- **Weekend rule:** Close all positions by Friday 3:30pm EST, block new entries after 2pm Friday

---

#### B4. `CheckNewsCalendar`

**Purpose:** Check for high-impact economic events within a danger window.

**Inputs:**

```typescript
{
  symbol: string;
  currentTimeUTC: string;
  lookAheadMinutes: number; // default: 30
  lookBehindMinutes: number; // default: 15 (post-news volatility)
}
```

**Outputs:**

```typescript
{
  canTrade: boolean;
  events: Array<{
    name: string;       // "Non-Farm Payrolls", "FOMC Rate Decision"
    time: string;
    currency: string;   // "USD", "EUR"
    impact: "high" | "medium" | "low";
    minutesUntil: number;
    minutesSince: number;
  }>;
  nextHighImpact?: { name: string; minutesUntil: number };
  reason?: string;
}
```

**Failure mode it prevents:** Perfect technical setup, NFP hits, 100-pip spike in 2 seconds → SL blown instantly. No technical analysis survives high-impact news.

**Hard rules:**

- High impact within ±30 min → BLOCK all entries
- Medium impact within ±15 min → BLOCK
- Post-news: wait 15 min for volatility to settle
- If in a trade when news approaches → tighten SL or close

**Data source:** ForexFactory API, Investing.com calendar, or manual feed.

---

### CATEGORY C — Market Structure Analysis (8 tools)

The foundation. Everything else depends on getting structure right.

---

#### C1. `IdentifySwingPoints`

**Purpose:** Mark all swing highs and swing lows — the skeleton of price action.

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  strength: number;        // confirming candles each side (default: 3)
  classifySwingType: boolean;  // tag as major/minor
}
```

**Outputs:**

```typescript
{
  swings: Array<{
    type: "swing_high" | "swing_low";
    classification: "major" | "minor";
    structureLabel: "HH" | "HL" | "LH" | "LL" | "EH" | "EL";
    price: number;
    index: number;
    time: string;
    strength: number;     // how many candles confirmed
  }>;
  majorSwings: SwingPoint[];  // filtered to only major swings
  minorSwings: SwingPoint[];  // filtered to only minor
}
```

**Why CRITICAL:** This is the FOUNDATION of everything. Bad swings → bad trend → bad BOS → bad zones → bad trade. Every single downstream tool depends on this.

**Configuration notes:**

- strength=2: very sensitive, lots of noise (use only for 5m entries)
- strength=3: standard (15m structure)
- strength=5: conservative (1H trends, only significant swings)
- Major vs Minor: A major swing defines the TREND (breaks create BOS/CHoCH). A minor swing is within a pullback. The distinction is crucial — a minor LL inside a bullish pullback is NOT a trend change.

---

#### C2. `DetectTrend`

**Purpose:** Determine trend direction from swing structure.

**Inputs:**

```typescript
{
  swingPoints: SwingPoint[];  // from IdentifySwingPoints
  timeframe: string;
  symbol: string;
}
```

**Outputs:**

```typescript
{
  trend: "bullish" | "bearish" | "range";
  maturity: "early" | "mid" | "late" | "exhausting";
  swingCount: number;           // how many swings define this trend
  rangeDetected: boolean;       // alternating HH/LL pattern
  rangeBounds?: { high: number; low: number };
  lastSwingHigh: number;
  lastSwingLow: number;
  trendStartTime: string;
  trendDuration: number;        // in candles
  reliability: "strong" | "moderate" | "weak";
}
```

**Why CRITICAL:** Trading against the trend is the #1 newbie mistake. If this gets the trend wrong, everything downstream is wrong.

**Trend maturity (KEY ADDITION):**

- **early** (1-2 swings): Trend just started, highest momentum but lowest confirmation
- **mid** (3-5 swings): Established trend, best phase for entries
- **late** (6-8 swings): Extended trend, still tradeable but watch for exhaustion
- **exhausting** (9+ swings): AVOID entries in trend direction, look for reversal signals

**Range detection:**

- If price makes HH then LL, or HL then LH alternating → it's a range, not a trend
- Range must be flagged clearly because the strategy changes completely (fade extremes, don't trade breakouts blindly)

---

#### C3. `DetectBOS`

**Purpose:** Break of Structure — confirms trend continuation.

**Inputs:**

```typescript
{
  swingPoints: SwingPoint[];
  candles: OHLC[];
  currentTrend: "bullish" | "bearish";
  volumeData?: VolumeData[];      // from AnalyzeVolume
}
```

**Outputs:**

```typescript
{
  detected: boolean;
  direction: "bullish" | "bearish";
  breakLevel: number; // the swing level that was broken
  breakCandle: {
    index: number;
    time: string;
    close: number;
  }
  breakType: "close_above" | "wick_above" | "close_below" | "wick_below";
  volumeConfirmed: boolean; // was volume above average on the break?
  breakStrength: "impulsive" | "strong" | "weak" | "marginal";
  potentialInducement: boolean; // weak break near a key level = might be trap
}
```

**Why CRITICAL:** BOS confirms continuation. But a BOS WITHOUT volume is the #1 trap in trading — smart money pushes price just past the last high, triggers breakout buyers, then reverses.

**Critical distinctions:**

- **close_above** (bullish) = real BOS (candle body closed beyond level)
- **wick_above** = weaker (only the wick crossed, body failed to close beyond)
- **impulsive** = break candle has large body, small wicks, high volume → very reliable
- **marginal** = barely broke by 1-2 pips → likely inducement, DO NOT TRUST
- If breakStrength is "weak" or "marginal" AND at a liquidity pool → flag as potentialInducement

---

#### C4. `DetectCHoCH`

**Purpose:** Change of Character — first break against the current trend, early reversal warning.

**Inputs:**

```typescript
{
  swingPoints: SwingPoint[];
  candles: OHLC[];
  currentTrend: "bullish" | "bearish";
}
```

**Outputs:**

```typescript
{
  detected: boolean;
  direction: "bullish_to_bearish" | "bearish_to_bullish";
  breakLevel: number;
  breakCandle: {
    index: number;
    time: string;
  }
  chochType: "internal" | "external";
  significance: "minor" | "major";
  implication: string; // "Stop looking for longs, wait for bearish confirmation"
}
```

**Why CRITICAL:** CHoCH = early warning system. It does NOT mean "enter in the new direction" — it means "STOP entering in the old direction." The distinction between internal (minor structure) and external (major structure break) is massive:

- Internal CHoCH: Minor. Possibly just a deep pullback. Reduce confidence, don't flip bias yet.
- External CHoCH: MAJOR. Trend is likely reversing. Stop all entries in old direction, wait for new trend confirmation (BOS in new direction).

---

#### C5. `GetHTFBias`

**Purpose:** Combined higher-timeframe directional summary.

**Inputs:**

```typescript
{
  symbol: string;
  // Internally calls FetchMultiTFSnapshot for 1H and 4H,
  // then runs DetectTrend + DetectBOS/CHoCH on each
}
```

**Outputs:**

```typescript
{
  bias: "bullish" | "bearish" | "neutral";
  h1Trend: TrendResult;
  h4Trend: TrendResult;
  alignment: boolean; // do 1H and 4H agree?
  lastBOS: BOSResult | null;
  lastCHoCH: CHoCHResult | null;
  distanceFromLastPullback: number; // pips since last significant retracement
  overextended: boolean; // moved too far without pullback
  keyLevels: {
    nearest_resistance: number;
    nearest_support: number;
  }
}
```

**Why CRITICAL:** Combines multiple HTF reads into one call. The `overextended` flag is essential — if 1H is bullish but price has run 200 pips without a pullback, entering long NOW is chasing. Wait for pullback.

---

#### C6. `DetectTrendExhaustion`

**Purpose:** Detect if a trend is dying, even though it's still technically intact.

**Inputs:**

```typescript
{
  candles: OHLC[];
  swingPoints: SwingPoint[];
  trend: "bullish" | "bearish";
  rsiValues?: number[];
  volumeData?: VolumeData[];
}
```

**Outputs:**

```typescript
{
  exhausting: boolean;
  confidence: number; // 0-100
  signs: Array<{
    type:
      | "decreasing_bodies"
      | "increasing_wicks"
      | "rsi_divergence"
      | "volume_fading"
      | "swing_compression"
      | "long_in_tooth";
    weight: number;
    details: string;
  }>;
  recommendation: "trade_normally" |
    "reduce_size" |
    "avoid_trend_direction" |
    "look_for_reversal";
}
```

**Failure mode it prevents:** Entering a bullish trend on its LAST LEG before reversal. The trend is technically bullish (HH/HL intact), but:

- Candle bodies getting smaller (less momentum)
- Upper wicks getting longer (sellers appearing)
- Volume declining on each push higher
- RSI showing bearish divergence
- Swings compressing (moves getting shorter)

Without this tool, you see "bullish trend" and enter long. Price reverses within 2 candles.

---

#### C7. `DetectRangeExtreme`

**Purpose:** When market is ranging, determine where price is within the range.

**Inputs:**

```typescript
{
  candles: OHLC[];
  rangeHigh: number;
  rangeLow: number;
  currentPrice: number;
}
```

**Outputs:**

```typescript
{
  position: "upper_extreme" |
    "upper_half" |
    "middle" |
    "lower_half" |
    "lower_extreme";
  percentInRange: number; // 0% = at low, 100% = at high
  distanceToHigh: number;
  distanceToLow: number;
  tradeable: boolean; // only true at extremes
  direction: "sell" | "buy" | "none";
  edgeDistance: number; // how close to range boundary
}
```

**Failure mode it prevents:** Buying in the MIDDLE of a range = no edge. Range trading ONLY works at the extremes (buy at bottom 20%, sell at top 20%). Middle = 50/50 coin flip.

---

#### C8. `DetectOverextension`

**Purpose:** Check if price has moved too far without a pullback.

**Inputs:**

```typescript
{
  candles: OHLC[];
  swingPoints: SwingPoint[];
  trend: "bullish" | "bearish";
  atr: number;
}
```

**Outputs:**

```typescript
{
  overextended: boolean;
  distanceSinceLastPullback: number; // in pips
  averagePullbackFrequency: number; // how often price usually pulls back (in candles)
  candlesSinceLastPullback: number;
  atrMultiple: number; // distance / ATR
  recommendation: "enter_now" | "wait_for_pullback" | "price_is_chasing";
}
```

**Failure mode it prevents:** Trend is bullish. Price has moved 150 pips in a straight line. You enter long. Price immediately pulls back 80 pips (normal retracement) → your SL gets hit. You entered at the worst possible time in a valid trend.

**Hard rules:**

- atrMultiple > 3 (distance since pullback > 3× ATR) → overextended
- candlesSinceLastPullback > 2× averagePullbackFrequency → overextended

---

### CATEGORY D — Zone & Level Identification (8 tools)

Where on the chart do you want to trade FROM? Wrong zone = wrong trade.

---

#### D1. `DetectSupportResistance`

**Purpose:** Find horizontal zones where price has reacted multiple times.

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;        // candles to analyze
  minTouches: number;      // minimum reactions (default: 2)
  zoneTolerance: number;   // pip tolerance for grouping touches
}
```

**Outputs:**

```typescript
{
  zones: Array<{
    type: "support" | "resistance";
    high: number; // zone top
    low: number; // zone bottom
    mid: number; // zone center
    touches: number;
    touchType: "body" | "wick" | "mixed"; // body touches stronger than wick
    strength: number; // 1-10
    freshness: "fresh" | "tested" | "retested" | "exhausted";
    timeframe: string;
    firstTouch: string; // timestamp
    lastTouch: string;
    status: "ACTIVE" | "WEAKENED" | "BROKEN";
  }>;
}
```

**Critical nuance:** A zone touched 8 times is WEAKER, not stronger. Each test removes resting orders. Freshness matters:

- fresh (0-1 retests) = strong
- tested (2-3 retests) = moderate
- retested (4-5) = weakening
- exhausted (6+) = about to break

Body closes at the zone are stronger reactions than wick rejections.

---

#### D2. `DetectSupplyDemand`

**Purpose:** Identify supply/demand zones from impulsive move origins.

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;
  minImpulseMultiple: number;  // impulse must be >= X times the base size (default: 2)
}
```

**Outputs:**

```typescript
{
  zones: Array<{
    type: "supply" | "demand";
    high: number;
    low: number;
    origin:
      | "rally_base_rally"
      | "rally_base_drop"
      | "drop_base_rally"
      | "drop_base_drop";
    impulseMagnitude: number; // how far price moved from zone
    departureSpeed: "explosive" | "strong" | "gradual";
    fresh: boolean; // never been revisited
    mitigationCount: number; // times price returned to zone
    lastMitigation: string | null;
    strength: number; // 1-10
    status: "ACTIVE" | "PARTIALLY_MITIGATED" | "FULLY_MITIGATED" | "BROKEN";
  }>;
}
```

**Critical nuance:** Fresh zones are 3x more powerful than mitigated ones. The SPEED price left the zone (departureSpeed) indicates how much unfilled institutional interest remains. Explosive departure = huge resting orders still there.

---

#### D3. `DetectOrderBlocks`

**Purpose:** Last opposite candle before an impulsive move (institutional entry point).

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;
  requireBOS: boolean;    // impulse must break structure to validate OB (default: true)
}
```

**Outputs:**

```typescript
{
  orderBlocks: Array<{
    type: "bullish_OB" | "bearish_OB";
    high: number;
    low: number;
    candleIndex: number;
    candleTime: string;
    impulseMagnitude: number;
    brokeBOS: boolean; // did the impulse break structure?
    valid: boolean; // passes all criteria
    refinedOB: boolean; // can be refined on lower TF for precision
    overlapsOpposingOB: boolean; // invalid if true
    mitigated: boolean;
  }>;
}
```

**Strict criteria (to avoid false OBs):**

1. Must be the LAST opposite candle before the impulse
2. The impulse MUST break structure (BOS) — this is non-negotiable
3. Must NOT overlap with a larger opposing OB (invalidates it)
4. If mitigated once → downgrade to normal S/R zone

---

#### D4. `ClassifyZoneStrength`

**Purpose:** Score any zone (S/R, S/D, OB) on a 0-10 scale.

**Inputs:**

```typescript
{
  zone: Zone;
  currentPrice: number;
  htfZoneAlignment: boolean;   // does an HTF zone align?
  atRoundNumber: boolean;      // at 1.1000, 150.00, etc.
  failedBreakAttempts: number; // times price tried to break and failed
  volumeAtZone?: VolumeData;
  timeInPlay: number;          // hours since zone formed
}
```

**Outputs:**

```typescript
{
  strength: number; // 0-10
  factors: {
    freshness: number; // +3 fresh, +1 retested, -1 exhausted
    impulseMagnitude: number; // +2 explosive departure, +1 strong, 0 gradual
    htfAlignment: number; // +2 if aligns with HTF zone
    roundNumber: number; // +1 if near psychological level
    failedBreaks: number; // +1 for first, -1 for each additional (paradox)
    timeDecay: number; // -0.5 per day in play (zones age)
    volume: number; // +1 if high volume at zone
  }
  holdProbability: number; // estimated % chance zone holds
  recommendation: "strong_trade_from" |
    "moderate_trade_from" |
    "weak_avoid" |
    "broken_skip";
}
```

---

#### D5. `GetKeyInstitutionalLevels`

**Purpose:** Identify levels that institutional algorithms and professional traders mark daily.

**Inputs:**

```typescript
{
  symbol: string;
  currentPrice: number;
}
```

**Outputs:**

```typescript
{
  levels: Array<{
    type:
      | "PDH"
      | "PDL"
      | "PWH"
      | "PWL"
      | "PMH"
      | "PML"
      | "daily_open"
      | "weekly_open"
      | "monthly_open"
      | "round_number"
      | "half_round"
      | "quarter_round";
    price: number;
    distanceFromCurrent: number;
    asResistance: boolean; // is it above current price?
    asSupport: boolean; // is it below current price?
    significance: "major" | "moderate" | "minor";
  }>;
}
```

**Failure mode it prevents:** Ignoring the PDH (Previous Day High) sitting 15 pips above your long entry. Price magnetically approaches PDH, then reverses. Your TP was 40 pips away but the PDH blocked it. Every professional trader marks these before the day starts.

**Level significance:**

- MAJOR: PDH, PDL, PWH, PWL (most algo-targeted)
- MODERATE: Daily/Weekly opens, round numbers (1.1000)
- MINOR: Half rounds (1.1050), quarter rounds (1.1025)

---

#### D6. `ProjectHTFZoneToLTF`

**Purpose:** Refine a wide HTF zone on a lower timeframe for precision entry.

**Inputs:**

```typescript
{
  htfZone: Zone;           // e.g., 1H demand zone 1.0840-1.0860 (20 pips wide)
  ltfCandles: OHLC[];      // 5m or 15m candles within that zone
  ltfTimeframe: string;
}
```

**Outputs:**

```typescript
{
  refinedZone: {
    high: number; // e.g., 1.0847
    low: number; // e.g., 1.0843
    width: number; // 4 pips (much tighter than 20 pip HTF zone)
    type: "order_block" | "fvg" | "demand_base" | "supply_base";
  }
  slReduction: number; // how much tighter SL is vs trading the full HTF zone
  rrImprovement: number; // RR improvement from precision entry
}
```

**Failure mode it prevents:** 1H demand zone is 40 pips wide. If you enter at the top of the zone with SL below: 40 pip SL = terrible RR. Refine on 5m → find the exact OB/FVG within the zone → 8 pip SL → excellent RR.

---

#### D7. `DetectMitigationBlock`

**Purpose:** Identify zones that have flipped role (broken support → resistance, or vice versa).

**Inputs:**

```typescript
{
  brokenZone: Zone;
  candles: OHLC[];          // candles after the break
  breakDirection: "bullish" | "bearish";
}
```

**Outputs:**

```typescript
{
  mitigationBlock: {
    type: "broken_support_as_resistance" | "broken_resistance_as_support";
    zoneHigh: number;
    zoneLow: number;
    breakCandle: { index: number; time: string };
    retestOccurred: boolean;
    retestRejected: boolean;    // did price reject on retest? (validates flip)
    strength: number;           // 1-10
  } | null;
}
```

**Failure mode it prevents:** Price breaks below support. Without this tool, you don't know the old support is now resistance. You look for longs at a level that has FLIPPED to resistance → instant reversal.

---

#### D8. `MapZoneBlockers`

**Purpose:** Map every obstacle between entry and TP to assess if TP is realistically reachable.

**Inputs:**

```typescript
{
  entryPrice: number;
  direction: "long" | "short";
  zones: Zone[];             // all known zones
  institutionalLevels: Level[];
  liquidityPools: LiquidityPool[];
}
```

**Outputs:**

```typescript
{
  blockers: Array<{
    level: number;
    type:
      | "supply_zone"
      | "resistance"
      | "order_block"
      | "liquidity_pool"
      | "institutional_level"
      | "fvg"
      | "round_number";
    strength: number; // 1-10
    distance: number; // pips from entry
    likelyToPause: boolean; // will price likely stall here?
    likelyToReverse: boolean; // will price likely reverse here?
  }>;
  clearPathPips: number; // pips until first significant blocker
  realisticTP: number; // conservative TP based on blockers
  pathQuality: "clear" | "obstructed" | "blocked";
}
```

**Failure mode it prevents:** Your trade has a "great" 1:3 RR on paper. But there's a strong supply zone 15 pips above entry. Price hits it and reverses. Your 1:3 was a fantasy. This tool tells you the REALISTIC path, not the theoretical one.

**Hard rule:** If clearPathPips < SL distance → the trade is INVALID (can't even reach 1:1 RR before a blocker).

---

### CATEGORY E — Imbalance & Liquidity (5 tools)

Reading the market from the smart money perspective — where are the stops, where is the void?

---

#### E1. `DetectFVG`

**Purpose:** Fair Value Gap — 3-candle imbalance where price moved so fast it left a void.

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;
  minGapSize: number;    // minimum FVG size in pips (filter noise)
}
```

**Outputs:**

```typescript
{
  fvgs: Array<{
    type: "bullish" | "bearish";
    high: number; // top of gap
    low: number; // bottom of gap
    gapSize: number; // in pips
    candleIndex: number; // middle candle (the impulse)
    filled: boolean;
    fillPercent: number; // 0-100 (partially filled FVGs still magnetic)
    age: number; // candles since formed
    imbalanceType: "fvg" | "large_body" | "void"; // sub-categorization
  }>;
}
```

**Why CRITICAL:** FVGs are both TARGETS (price moves toward them to fill) and ENTRY ZONES (buy in a bullish FVG). A half-filled FVG still has pull. Fully filled = dead.

**Note:** This tool ABSORBS the former DetectImbalance tool. Any zone where price delivered one-directionally without fair exchange = FVG variant.

---

#### E2. `DetectLiquidityPools`

**Purpose:** Find clusters of stop-losses (equal highs/lows) that smart money will target.

**Inputs:**

```typescript
{
  candles: OHLC[];
  swingPoints: SwingPoint[];
  timeframe: string;
  tolerance: number;          // pip tolerance for "equal" (default: 3)
}
```

**Outputs:**

```typescript
{
  pools: Array<{
    type: "buyside" | "sellside"; // buyside = above (buy stops), sellside = below (sell stops)
    level: number;
    equalPoints: number; // how many equal highs/lows
    estimatedStopVolume: "heavy" | "moderate" | "light";
    swept: boolean; // already been taken
    distanceFromCurrent: number;
    trendlineLiquidity: boolean; // stops behind an obvious trendline
    obstructsPath: boolean; // is this between entry and TP?
  }>;
}
```

**Why CRITICAL:** Smart money DRIVES price to liquidity pools to fill their large orders. Equal highs at 1.0900 = massive buy stops above. Smart money will push price to 1.0905, fill their shorts using the triggered buy stops, then reverse. If you understand this, you wait for the sweep THEN enter, not before.

---

#### E3. `DetectLiquiditySweep`

**Purpose:** Detect the actual event where stops are hunted.

**Inputs:**

```typescript
{
  candles: OHLC[];
  liquidityPools: LiquidityPool[];  // from DetectLiquidityPools
  timeframe: string;
}
```

**Outputs:**

```typescript
{
  sweeps: Array<{
    pool: LiquidityPool;
    sweepCandle: {
      index: number;
      time: string;
      high: number;
      low: number;
      close: number;
    };
    penetrationPips: number; // how far past the pool
    rejectionType: "wick_only" | "body_and_reversal" | "full_close_beyond";
    reversalStrength: "strong" | "moderate" | "weak";
    direction: "bullish_reversal" | "bearish_reversal";
    sessionTime: string; // London open sweeps are most reliable
    followedByEngulfing: boolean; // sweep + engulfing = A+ entry
  }>;
}
```

**Why CRITICAL:** A liquidity sweep IS the entry signal for smart money trading. Sweep at a zone + engulfing candle = highest probability setup in institutional trading. The combination of this + DetectEngulfing at the same level = A+ trade.

---

#### E4. `DetectInducement`

**Purpose:** Detect false signals designed to trap retail traders.

**Inputs:**

```typescript
{
  candles: OHLC[];
  swingPoints: SwingPoint[];
  currentTrend: "bullish" | "bearish";
  volumeData?: VolumeData[];
  nearbyZones: Zone[];
}
```

**Outputs:**

```typescript
{
  inducements: Array<{
    type: "fake_bos" | "fake_choch" | "trendline_break_trap" | "false_breakout";
    level: number;
    candle: { index: number; time: string };
    whyFake: string; // "Break has no volume, marginal penetration, at accumulation zone"
    trappedDirection: "longs_trapped" | "shorts_trapped";
    realDirection: "bullish" | "bearish";
    confidence: number;
  }>;
}
```

**Failure mode it prevents:** Without this, YOU are the liquidity. Price creates an obvious lower low that looks bearish → retail shorts → price reverses violently upward. Detecting fake breakouts with no volume backing them, near zones where institutions want to accumulate = not getting trapped.

**Detection criteria:**

- Structure break with < 0.5× average volume = suspicious
- Break that immediately reverses within 2-3 candles = likely inducement
- Break at a known demand/supply zone where institutions would want to accumulate = high probability trap

---

#### E5. `DetectStopHuntPattern`

**Purpose:** Broader pattern detection for institutional stop hunting behavior.

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  sessionOpenPrice?: number;
  liquidityPools: LiquidityPool[];
}
```

**Outputs:**

```typescript
{
  patterns: Array<{
    type:
      | "judas_swing"
      | "false_break_reverse"
      | "equal_highs_swept"
      | "equal_lows_swept"
      | "trendline_stop_hunt"
      | "session_open_fake";
    direction: "bullish_after" | "bearish_after"; // the REAL direction after the hunt
    level: number;
    confidence: number;
    entryZone: { high: number; low: number }; // where to look for entry after the hunt
  }>;
}
```

**Key patterns:**

- **Judas swing:** Session opens, price fakes in one direction (hunting stops from prior session), then reverses for the real move. Very common at London open.
- **False break + reverse:** Price breaks above resistance, holds for 1-2 candles, then slams back below → short signal.
- **Equal highs/lows swept:** Price sweeps the equal levels and immediately rejects → entry in opposite direction.

---

### CATEGORY F — Volume & Momentum Confirmation (10 tools)

Without volume, you're flying blind. Every breakout, every pattern, every zone reaction needs momentum validation.

---

#### F1. `AnalyzeVolume`

**Purpose:** Volume analysis relative to average, detecting climax and dry-up.

**Inputs:**

```typescript
{
  candles: OHLC[];  // must include volume data
  timeframe: string;
  lookbackAvg: number;  // period for average (default: 20)
}
```

**Outputs:**

```typescript
{
  currentVolume: number;
  averageVolume: number;
  ratio: number; // current / average (1.0 = average)
  trend: "increasing" | "decreasing" | "flat";
  climax: boolean; // extreme spike (> 3× average)
  dryUp: boolean; // very low (< 0.5× average)
  volumeAtLastBreak: number; // volume when last BOS occurred
  breakVolumeConfirmed: boolean;
}
```

**Integration:** Must be called alongside DetectBOS. A BOS with dryUp volume = TRAP.

---

#### F2. `DetectVolumeDivergence`

**Purpose:** Price making new high/low but volume declining — exhaustion signal.

**Inputs:**

```typescript
{
  candles: OHLC[];
  swingPoints: SwingPoint[];
  direction: "bullish" | "bearish";
}
```

**Outputs:**

```typescript
{
  divergence: boolean;
  type: "bearish_divergence" | "bullish_divergence"; // bearish = price up, volume down
  swingComparison: {
    price1: number;
    volume1: number;
    price2: number;
    volume2: number;
  }
  severity: "mild" | "significant" | "extreme";
}
```

---

#### F3. `CalculateVWAP`

**Purpose:** Volume-Weighted Average Price — institutional benchmark.

**Inputs:**

```typescript
{
  candles: OHLC[];       // intraday candles from session open
  showBands: boolean;    // ±1 and ±2 standard deviations
}
```

**Outputs:**

```typescript
{
  vwap: number;
  upperBand1: number;
  lowerBand1: number;
  upperBand2: number;
  lowerBand2: number;
  priceRelativeToVWAP: "above" | "below" | "at";
  intradayBias: "bullish" | "bearish"; // above VWAP = bullish intraday
}
```

**Note:** Primarily for equities/crypto. For forex, use as supplementary only (no centralized volume).

---

#### F4. `DetectVolumeClusters`

**Purpose:** Identify price levels where the most volume was traded (volume profile lite).

**Inputs:**

```typescript
{
  candles: OHLC[];
  resolution: number;    // price buckets (e.g., 5 pips per bucket)
}
```

**Outputs:**

```typescript
{
  pointOfControl: number; // price with highest volume (POC)
  valueAreaHigh: number; // upper 70% of volume
  valueAreaLow: number; // lower 70% of volume
  highVolumeNodes: Array<{ price: number; volume: number }>;
  lowVolumeNodes: Array<{ price: number; volume: number }>; // price moves fast through these
}
```

**Note:** Conditional on Twelve Data providing tick-level or bar-level volume for the symbol.

---

#### F5. `CalculateATR`

**Purpose:** Average True Range — measures volatility.

**Inputs:**

```typescript
{
  candles: OHLC[];
  period: number;    // default: 14
}
```

**Outputs:**

```typescript
{
  atr: number;
  atrPips: number; // converted to pips
  percentile: number; // current ATR vs historical (is volatility high or low?)
  expanding: boolean; // ATR increasing
  contracting: boolean; // ATR decreasing (squeeze building)
}
```

**Used by:** CalculateSLPlacement (buffer), DetectAbnormalVolatility (threshold), DetectOverextension (multiple), DetectVolatilityRegime (classification), CalculateRiskReward (validation).

---

#### F6. `DetectVolatilityRegime`

**Purpose:** Classify the current volatility state — determines strategy type.

**Inputs:**

```typescript
{
  candles: OHLC[];
  atr: number;
  bollingerPeriod: number;   // default: 20
  bollingerStdDev: number;   // default: 2
}
```

**Outputs:**

```typescript
{
  regime: "squeeze" | "expansion" | "normal" | "extreme";
  bollingerWidth: number;
  bollingerWidthPercentile: number; // vs last 100 periods
  squeezing: boolean; // bands narrowing → breakout imminent
  expanding: boolean; // bands widening → move in progress
  recommendation: "trade_breakouts" |
    "trade_pullbacks" |
    "trade_range" |
    "wait";
}
```

**Strategy implications:**

- **squeeze** → breakout imminent, prepare for direction trade
- **expansion** → move in progress, trade pullbacks within the move
- **normal** → standard strategy
- **extreme** → volatility spike (news/crash), wait for settlement

---

#### F7. `DetectGap`

**Purpose:** Detect all types of gaps (session, weekend, news).

**Inputs:**

```typescript
{
  candles: OHLC[];
  symbol: string;
  timeframe: string;
}
```

**Outputs:**

```typescript
{
  gaps: Array<{
    type: "session_gap" | "weekend_gap" | "news_gap" | "intraday_gap";
    direction: "gap_up" | "gap_down";
    gapHigh: number;
    gapLow: number;
    gapSize: number;
    filled: boolean;
    fillPercent: number;
    fillProbability: number; // historical probability of fill
  }>;
  impactsActiveSetups: Array<{ setupId: string; reason: string }>;
}
```

**Failure mode it prevents:** Weekend gap jumps through your demand zone → zone is destroyed. Monday open, your pending buy order fills inside a zone that no longer exists → instant loss.

---

#### F8. `DetectRSIDivergence`

**Purpose:** RSI divergence — strongest reversal confirmation.

**Inputs:**

```typescript
{
  candles: OHLC[];
  rsiPeriod: number;      // default: 14
  swingPoints: SwingPoint[];
}
```

**Outputs:**

```typescript
{
  divergences: Array<{
    type:
      | "regular_bearish"
      | "regular_bullish"
      | "hidden_bearish"
      | "hidden_bullish";
    priceSwing1: { price: number; index: number };
    priceSwing2: { price: number; index: number };
    rsiSwing1: number;
    rsiSwing2: number;
    implication: "reversal" | "continuation";
    strength: "strong" | "moderate" | "weak";
    atZone: boolean; // divergence at a key zone = maximum probability
  }>;
}
```

**Key distinction:**

- **Regular divergence** = reversal signal (price HH + RSI LH → bearish reversal coming)
- **Hidden divergence** = continuation signal (price HL + RSI LL → bullish trend resuming)
- These have OPPOSITE implications. Mixing them up = trading the wrong direction.

---

#### F9. `DetectMomentumShift`

**Purpose:** Measure rate of price change to detect fading or increasing momentum.

**Inputs:**

```typescript
{
  candles: OHLC[];
  lookback: number;    // candles to compare (default: 10)
}
```

**Outputs:**

```typescript
{
  momentumScore: number; // -100 (strong bearish) to +100 (strong bullish)
  fading: boolean; // momentum declining in trend direction
  accelerating: boolean; // momentum increasing
  wickExpansion: boolean; // wicks getting longer relative to bodies (indecision)
  bodyCompression: boolean; // bodies getting smaller (exhaustion)
  avgBodySize: number;
  avgWickRatio: number; // wick / total range
  recentVsPrior: number; // last 5 bodies avg / prior 5 bodies avg
}
```

---

#### F10. `CalculateRSI`

**Purpose:** Raw RSI value for overbought/oversold context.

**Inputs:**

```typescript
{
  candles: OHLC[];
  period: number;    // default: 14
}
```

**Outputs:**

```typescript
{
  rsi: number;
  zone: "overbought" | "neutral" | "oversold";
  extreme: boolean;   // RSI > 80 or < 20
  trend: "rising" | "falling" | "flat";
  values: number[];   // last N RSI values for divergence detection
}
```

**Note:** RSI alone is a WEAK signal. RSI extreme + at a key zone + divergence = strong. Score weight: supplementary only.

---

### CATEGORY G — Entry Signal Detection (6 tools)

The moment of truth — what triggers the actual entry?

---

#### G1. `DetectEngulfing`

**Purpose:** Bullish/bearish engulfing candles — the primary reversal entry pattern.

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;
  contextZones?: Zone[];      // to check if pattern is at a zone
  liquiditySweeps?: Sweep[];  // to check if preceded by sweep
}
```

**Outputs:**

```typescript
{
  patterns: Array<{
    type: "bullish_engulfing" | "bearish_engulfing";
    index: number;
    time: string;
    engulfingCandle: OHLC;
    priorCandle: OHLC;
    bodyRatio: number; // engulfing body / prior body (higher = stronger)
    closeLocation: "strong" | "moderate" | "weak"; // where did it close relative to range
    atZone: boolean;
    zoneId?: string;
    afterSweep: boolean;
    inDiscount: boolean; // for bullish: is price in discount zone?
    volumeConfirmed: boolean;
    grade: "A+" | "A" | "B" | "C";
  }>;
}
```

**Grading criteria:**

- **A+:** At fresh zone + after liquidity sweep + volume confirmed + in discount/premium + with divergence
- **A:** At zone + volume confirmed + correct location
- **B:** At zone but missing volume or location factor
- **C:** Pattern exists but no zone context → DO NOT TRADE

---

#### G2. `DetectPinBar`

**Purpose:** Long-wick rejection candles (hammer/shooting star).

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;
  minWickBodyRatio: number;   // minimum 2:1 wick:body (default: 2)
}
```

**Outputs:**

```typescript
{
  patterns: Array<{
    type: "bullish_pinbar" | "bearish_pinbar";
    index: number;
    time: string;
    wickLength: number;
    bodySize: number;
    wickRatio: number; // wick / body
    closeLocation: "strong" | "weak"; // bullish pin should close above midpoint
    rejectionLevel: number; // what price did the wick reject from
    atZone: boolean;
    grade: "A+" | "A" | "B" | "C";
  }>;
}
```

**Key rule:** The wick must be rejecting FROM a specific level (zone, liquidity pool, institutional level). A pin bar in empty space = noise.

---

#### G3. `DetectInsideBar`

**Purpose:** Consolidation before expansion (breakout setup).

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;
}
```

**Outputs:**

```typescript
{
  patterns: Array<{
    type: "inside_bar";
    motherCandle: OHLC;
    insideBars: OHLC[]; // can be multiple (tighter compression = more explosive)
    count: number; // how many inside bars in sequence
    breakDirection: "up" | "down" | null; // null if not yet broken
    atKeyLevel: boolean;
    compression: "mild" | "tight" | "extreme";
    grade: "B" | "C"; // always supplementary, never primary signal
  }>;
}
```

**Note:** Inside bars are CONFIRMATION, not primary entry signals. Grade is lower by default. Multiple inside bars (3+) = extreme compression = more explosive break.

---

#### G4. `DetectDojiStar`

**Purpose:** Indecision candles at key levels.

**Inputs:**

```typescript
{
  candles: OHLC[];
  timeframe: string;
  lookback: number;
  maxBodyPercent: number;   // body must be < X% of total range (default: 10%)
}
```

**Outputs:**

```typescript
{
  patterns: Array<{
    type: "doji" | "dragonfly" | "gravestone" | "long_legged";
    index: number;
    time: string;
    bodyPercent: number; // body as % of total range
    context: "at_zone" | "at_level" | "mid_range";
    grade: "C"; // ALWAYS supplementary, never standalone
  }>;
}
```

**Note:** Grade is ALWAYS C. Doji alone = worthless. At a zone + with divergence + after sweep = useful context. Never a trade trigger.

---

#### G5. `DetectBreakAndRetest`

**Purpose:** Price breaks a level, pulls back to retest it, then continues.

**Inputs:**

```typescript
{
  candles: OHLC[];
  brokenLevel: number;
  breakDirection: "bullish" | "bearish";
  timeframe: string;
  breakCandle: { index: number; time: string };
  volumeData?: VolumeData[];
}
```

**Outputs:**

```typescript
{
  detected: boolean;
  retestCandle: {
    index: number;
    time: string;
    close: number;
  }
  retestQuality: {
    touchedZone: boolean; // price actually reached the broken level
    rejectionPattern: "engulfing" | "pinbar" | "wick" | "none";
    breakVolume: number; // volume on the original break
    retestVolume: number; // volume on the pullback (should be LOWER)
    volumeDecline: boolean; // less volume on retest = healthy (no sellers)
    timeSinceBreak: number; // candles since the break (too late = invalid)
    holdConfirmed: boolean; // price rejected at the level
  }
  grade: "A+" | "A" | "B" | "C";
  reason: string;
}
```

**One of the highest-probability setups in trading.** The retest must be CLEAN:

1. Price must actually touch/enter the broken zone (not just get "near" it)
2. Rejection pattern at the retest point (engulfing or pin bar)
3. Volume on retest < volume on break (no counter-pressure)
4. Retest within 20 candles of break (too late = zone forgotten)

---

#### G6. `DetectFailedBreakout`

**Purpose:** Price breaks above resistance, retail goes long, then slams back below.

**Inputs:**

```typescript
{
  candles: OHLC[];
  level: number;
  breakDirection: "up" | "down";
  timeframe: string;
}
```

**Outputs:**

```typescript
{
  detected: boolean;
  breakCandle: {
    index: number;
  }
  failCandle: {
    index: number;
  } // candle that closed back inside
  trappedTraders: "longs" | "shorts";
  signalDirection: "bearish" | "bullish"; // trade against the trapped traders
  magnitude: number; // how far past the level before failing
  volumeOnBreak: number;
  volumeOnFail: number; // higher volume on fail = strong reversal
  grade: "A" | "B" | "C";
}
```

**Failure mode it prevents:** Missing great reversal entries. Failed breakouts trap traders who entered on the break → their stop-losses become fuel for the reversal. The FAILURE is the signal.

---

### CATEGORY H — Entry Confirmation & Location (5 tools)

Making sure the signal is REAL and the LOCATION is optimal.

---

#### H1. `WaitForCandleClose`

**Purpose:** Prevent entering on unconfirmed pattern — hold until signal candle closes.

**Inputs:**

```typescript
{
  symbol: string;
  timeframe: string;
  signalCandleIndex: number; // the candle we think is the signal
  currentTime: string;
}
```

**Outputs:**

```typescript
{
  candleClosed: boolean;
  remainingSeconds: number; // time until close
  currentShape: "confirming" | "degrading" | "invalid";
  // "confirming" = still looks like the pattern
  // "degrading" = pattern weakening as candle develops
  // "invalid" = pattern already broken before close
}
```

**Failure mode it prevents:** That "perfect bullish engulfing" on 5m looked great at minute 2. By minute 5, it reversed and closed as a bearish pin bar. You entered a phantom pattern. HARD RULE: NEVER enter mid-candle.

---

#### H2. `DetectRecoveryCandle`

**Purpose:** After a liquidity sweep, validate that the NEXT candle shows genuine recovery.

**Inputs:**

```typescript
{
  sweepCandle: OHLC;
  nextCandle: OHLC;
  sweepDirection: "bullish_sweep" | "bearish_sweep";
}
```

**Outputs:**

```typescript
{
  strongRecovery: boolean;
  recoveryCandle: {
    bodyPercent: number; // body as % of range (>60% = strong)
    closedInDirection: boolean; // closed in expected direction
    volumeVsSweep: number; // ratio vs sweep candle volume
    bodyVsAverage: number; // body size vs average
  }
  recommendation: "enter" | "wait" | "skip";
}
```

**Failure mode it prevents:** Liquidity sweep happens but the next candle is weak (small body, long wick). The sweep might NOT be a reversal — the move might continue through. Only enter if recovery candle is STRONG.

---

#### H3. `CalculatePremiumDiscount`

**Purpose:** Determine if price is in premium (sell zone) or discount (buy zone).

**Inputs:**

```typescript
{
  swingHigh: number; // most recent significant swing high
  swingLow: number; // most recent significant swing low
  currentPrice: number;
}
```

**Outputs:**

```typescript
{
  position: "premium" | "equilibrium" | "discount";
  percentLevel: number; // 0% = at low, 50% = equilibrium, 100% = at high
  equilibriumPrice: number; // 50% level
  distanceToEquilibrium: number;
  tradingImplication: "buy_only" | "sell_only" | "neutral";
}
```

**HARD RULE (non-negotiable):**

- **Never buy in premium (>50%)** — you're buying where institutions sell
- **Never sell in discount (<50%)** — you're selling where institutions buy
- This single filter eliminates ~50% of losing trades

---

#### H4. `CalculateFibonacciLevels`

**Purpose:** Calculate key Fibonacci retracement and extension levels.

**Inputs:**

```typescript
{
  swingHigh: number;
  swingLow: number;
  direction: "retracement" | "extension";
}
```

**Outputs:**

```typescript
{
  levels: {
    "0.236": number;
    "0.382": number;
    "0.500": number;
    "0.618": number;
    "0.786": number;
    "1.000": number;
    "1.272": number;  // extension levels for TP
    "1.618": number;
    "2.000": number;
    "2.618": number;
  };
  oteZone: {             // Optimal Trade Entry
    high: number;        // 0.618 level
    low: number;         // 0.786 level
    mid: number;         // 0.702 level
  };
  currentPriceLevel: string;  // "between 0.618 and 0.786 (OTE zone)"
}
```

**The OTE (Optimal Trade Entry) zone (0.618-0.786)** is where institutional orders cluster. When this zone overlaps with a demand/supply zone = maximum confluence entry.

---

#### H5. `FindConfluence`

**Purpose:** Check if multiple independent signals converge at the same price area.

**Inputs:**

```typescript
{
  currentPrice: number;
  zones: Zone[];
  fibLevels: FibLevel[];
  fvgs: FVG[];
  orderBlocks: OrderBlock[];
  institutionalLevels: Level[];
  liquidityPools: LiquidityPool[];
  tolerance: number;           // pip tolerance for "same area" (default: 10)
}
```

**Outputs:**

```typescript
{
  confluenceZones: Array<{
    centerPrice: number;
    width: number;
    factors: Array<{
      type: string; // "demand_zone", "fib_0.618", "order_block", "FVG", etc.
      exactLevel: number;
      weight: number; // 1.0-3.0 (structure=3, zone=2.5, fib=2, pattern=1.5, other=1)
    }>;
    factorCount: number;
    totalWeight: number;
    allBullish: boolean; // all factors agree on direction
    allBearish: boolean;
    hasConflict: boolean; // mixed directions at same level
    grade: "A+" | "A" | "B" | "C";
  }>;
  bestConfluence: ConfluenceZone; // highest-weighted zone
}
```

**Minimum requirement:** ≥ 3 independent factors for a valid confluence zone. If any factor disagrees (e.g., 2 bullish + 1 bearish at same level) → it's a conflict, NOT confluence.

**Weight hierarchy:** Structure (BOS/CHoCH) > Zone (S/D) > Fibonacci > Pattern > Everything else.

---

### CATEGORY I — Risk Calculation (5 tools)

Numbers don't lie. If the math doesn't work, the trade doesn't happen.

---

#### I1. `CalculateSLPlacement`

**Purpose:** Smart stop-loss placement beyond structure + liquidity + ATR buffer.

**Inputs:**

```typescript
{
  entryPrice: number;
  direction: "long" | "short";
  nearestZone: Zone;
  nearestLiquidityPool?: LiquidityPool;
  atr: number;
  spread: number;
}
```

**Outputs:**

```typescript
{
  conservative: {
    // beyond liquidity pool + ATR buffer (safest)
    price: number;
    distancePips: number;
    reason: string;
  }
  standard: {
    // beyond zone + ATR buffer
    price: number;
    distancePips: number;
    reason: string;
  }
  aggressive: {
    // just beyond zone edge (tightest, riskier)
    price: number;
    distancePips: number;
    reason: string;
  }
  recommended: "conservative" | "standard" | "aggressive";
  spreadAdjusted: boolean; // SL accounts for spread
}
```

**Key insight:** If there's a liquidity pool (equal lows) just below the zone, smart money WILL sweep those stops before reversing. Place SL below the liquidity pool, not the zone. The `conservative` placement accounts for this.

**Spread adjustment:** For a long trade, effective SL is wider by the spread amount. Always account for this.

---

#### I2. `CalculateTPTargets`

**Purpose:** Set multiple take-profit levels based on realistic path analysis.

**Inputs:**

```typescript
{
  entryPrice: number;
  stopLoss: number;
  direction: "long" | "short";
  zones: Zone[];
  institutionalLevels: Level[];
  fibExtensions: FibLevel[];
  blockers: Blocker[];     // from MapZoneBlockers
}
```

**Outputs:**

```typescript
{
  tp1: {
    price: number;
    distancePips: number;
    rr: number;
    target: string;        // "first supply zone" or "PDH" or "fib 1.272"
    reachProbability: number;  // estimated % based on blockers
  };
  tp2: {
    price: number;
    distancePips: number;
    rr: number;
    target: string;
    reachProbability: number;
  };
  tp3: {
    price: number;
    distancePips: number;
    rr: number;
    target: string;
    reachProbability: number;
  };
  valid: boolean;          // at least TP1 has RR >= 1:1.5
  invalidReason?: string;
}
```

**Hard rule:** TP1 must be INSIDE the first opposing zone (conservative), not at the far edge. If the first blocker is closer than 1:1 RR from entry → trade is INVALID.

---

#### I3. `CalculateRiskReward`

**Purpose:** Compute RR ratio with slippage adjustment.

**Inputs:**

```typescript
{
  entry: number;
  stopLoss: number;
  takeProfit: number;
  estimatedSlippage: number; // pips (based on spread + volatility)
  spread: number;
}
```

**Outputs:**

```typescript
{
  rawRR: number; // without adjustments
  adjustedRR: number; // accounting for spread + slippage
  riskPips: number;
  rewardPips: number;
  effectiveEntry: number; // entry + slippage
  valid: boolean; // adjustedRR >= 1:2
  breakEvenWinRate: number; // what win rate you need to be profitable at this RR
}
```

**Hard rules:**

- adjustedRR < 1:2 → BLOCK
- adjustedRR < 1:1.5 → BLOCK even for A+ setups
- Include slippage estimation: typically 0.5-2 pips depending on volatility and pair

---

#### I4. `CalculatePositionSize`

**Purpose:** Calculate lot size from account balance, risk %, and SL distance.

**Inputs:**

```typescript
{
  accountBalance: number;
  riskPercent: number; // default: 1%
  stopLossPips: number;
  symbol: string;
  pipValue: number; // value per pip per lot
  existingExposurePercent: number; // risk already at play
}
```

**Outputs:**

```typescript
{
  lotSize: number;
  riskAmount: number;            // dollar amount at risk
  percentOfBalance: number;
  totalExposureAfter: number;    // existing + this trade
  reducedSize: boolean;          // true if reduced due to existing exposure
  reason?: string;
}
```

**Key rule:** If existing exposure is 1% and max is 3%, this trade can only risk 2% (not another full 2%). Total portfolio risk must be capped.

---

#### I5. `CheckMaxOpenExposure`

**Purpose:** Check total risk across all open positions.

**Inputs:**

```typescript
{
  openPositions: Array<{
    symbol: string;
    direction: "long" | "short";
    riskAmount: number;
    riskPercent: number;
  }>;
  proposedTrade: {
    symbol: string;
    direction: "long" | "short";
    riskPercent: number;
  }
  maxTotalRiskPercent: number; // default: 5%
  maxPerSymbol: number; // default: 1 (one position per symbol)
}
```

**Outputs:**

```typescript
{
  canTrade: boolean;
  currentTotalRisk: number;
  riskAfterTrade: number;
  sameSymbolConflict: boolean;  // already have a position on this symbol
  reasons: string[];
}
```

---

### CATEGORY J — Execution Safety (2 tools)

Last-millisecond checks before the order goes to the broker.

---

#### J1. `MonitorSpread`

**Purpose:** Check if current spread is acceptable for trading.

**Inputs:**

```typescript
{
  symbol: string;
  currentSpread: number; // from broker
  averageSpread: number;
  slDistance: number; // SL distance in pips
}
```

**Outputs:**

```typescript
{
  acceptable: boolean;
  spreadPips: number;
  spreadToSLRatio: number;     // spread / SL distance as %
  spreadVsAverage: number;     // how much worse than normal
  reason?: string;
}
```

**Hard rule:** spreadToSLRatio > 15% → BLOCK. If spread is 3 pips and SL is 15 pips, you're paying 20% of your risk in spread. That destroys your edge.

---

#### J2. `CheckCorrelation`

**Purpose:** Detect correlated exposure across positions.

**Inputs:**

```typescript
{
  openPositions: Array<{ symbol: string; direction: "long" | "short" }>;
  proposedTrade: {
    symbol: string;
    direction: "long" | "short";
  }
}
```

**Outputs:**

```typescript
{
  canTrade: boolean;
  correlatedPositions: Array<{
    existingSymbol: string;
    correlation: number;         // -1 to +1
    effectiveExposure: "doubling" | "hedging" | "independent";
    sameDirection: boolean;
  }>;
  totalCorrelatedExposure: number;
  reason?: string;
}
```

**Key pairs:**

- EUR/USD ↔ GBP/USD: ~0.85 correlation (long both = ~1.7x USD short)
- EUR/USD ↔ USD/CHF: ~-0.90 correlation (long EURUSD + short USDCHF = same trade)
- Gold ↔ USD: ~-0.80 (inverse)
- If totalCorrelatedExposure > 2.5x a single position → BLOCK

---

### CATEGORY K — Conflict Resolution & Scoring (5 tools)

The final gate before execution. Does everything add up?

---

#### K1. `ResolveConflicts`

**Purpose:** When signals disagree, determine the overall bias using weighted priority. **THIS IS THE ONE TOOL WHERE THE LLM REASONS.**

**Inputs:**

```typescript
{
  signals: Array<{
    source: string; // "trend", "zone", "pattern", "RSI", etc.
    direction: "bullish" | "bearish" | "neutral";
    weight: number; // 1-10 (structure=10, zone=8, pattern=6, indicator=3)
    confidence: number; // 0-100
    timeframe: string;
  }>;
}
```

**Outputs:**

```typescript
{
  resolvedBias: "bullish" | "bearish" | "no_trade";
  bullishScore: number;
  bearishScore: number;
  gap: number;                   // absolute difference
  confidence: number;            // 0-100
  conflictingSignals: Signal[];  // signals that disagree with the resolved bias
  resolution: string;            // human-readable explanation
  unanimous: boolean;            // all signals agree
}
```

**HARD RULES (non-negotiable, even for LLM):**

1. Structure (trend/BOS) ALWAYS beats pattern (engulfing/pinbar)
2. HTF ALWAYS beats LTF (1H bearish > 5m bullish)
3. If gap < 20% → NO TRADE (too close to call)
4. If >2 high-weight signals conflict → NO TRADE
5. LLM can only weigh edge cases within these rules, never override them

---

#### K2. `ScoreSetup`

**Purpose:** Score a trade setup 0-10 with both positive and NEGATIVE factors.

**Inputs:**

```typescript
{
  // Positive factors
  trendAlignment: boolean;
  trendMaturity: string;
  zoneStrength: number;
  patternGrade: string; // "A+", "A", "B", "C"
  confluenceCount: number;
  volumeConfirmed: boolean;
  rrRatio: number;
  sessionQuality: string;
  inDiscountOrPremium: boolean;

  // Negative factors (deductions)
  noVolume: boolean;
  wrongLocation: boolean; // buying in premium
  newsNear: boolean; // news within 30 min
  zoneMitigated: boolean; // zone already tested
  divergenceAgainst: boolean; // divergence opposing the trade
  trendExhausting: boolean;
  overextended: boolean;
  wideSLRatio: boolean; // spread:SL ratio high
  pathBlocked: boolean; // blocker before TP1
}
```

**Outputs:**

```typescript
{
  score: number; // 0-10
  breakdown: {
    trend: number; // 0-2
    zone: number; // 0-2
    pattern: number; // 0-2
    confluence: number; // 0-1.5
    volume: number; // 0-1
    RR: number; // 0-1
    session: number; // 0-0.5
    // Deductions
    deductions: number; // 0 to -5
    deductionDetails: Array<{ factor: string; penalty: number }>;
  }
  verdict: "TAKE" | "OPTIONAL" | "SKIP" | "BLOCKED";
}
```

**Thresholds:**

- ≥ 7.5 → **TAKE** (high confidence)
- 6.5-7.4 → **OPTIONAL** (only if nothing better available)
- 5.0-6.4 → **SKIP** (edge too thin)
- < 5.0 → **BLOCKED** (no trade)
- ANY single deduction of -3 or more → **BLOCKED** regardless of score

**Deduction schedule:**
| Factor | Penalty |
|--------|---------|
| No volume confirmation | -1.5 |
| Wrong location (premium for long) | -3 (auto-block) |
| News within 30 min | -5 (auto-block) |
| Zone already mitigated 2+ times | -1.5 |
| Divergence against trade direction | -2 |
| Trend exhausting | -2 |
| Price overextended | -2 |
| Spread:SL ratio > 12% | -1 |
| Path blocked before 1:1 RR | -3 (auto-block) |

---

#### K3. `PreEntryChecklist`

**Purpose:** Binary pass/fail gate across ALL categories before order placement.

**Inputs:**

```typescript
{
  // Results from all prior tools
  dataFresh: boolean;
  dataIntegral: boolean;
  accountHealthy: boolean;
  noAbnormalVol: boolean;
  noNews: boolean;
  inSession: boolean;
  drawdownOk: boolean;
  consecutiveLossesOk: boolean;
  trendClear: boolean;
  zoneValid: boolean;
  patternConfirmed: boolean;
  candleClosed: boolean;
  locationCorrect: boolean; // discount for long, premium for short
  volumeOk: boolean;
  rrValid: boolean;
  exposureOk: boolean;
  correlationOk: boolean;
  spreadOk: boolean;
  scoreAboveThreshold: boolean;
  noConflicts: boolean;
  rangeNotExhausted: boolean;
}
```

**Outputs:**

```typescript
{
  pass: boolean;
  failures: Array<{
    check: string;
    reason: string;
    severity: "blocking" | "warning";
  }>;
  blockingCount: number;
  warningCount: number;
}
```

**HARD RULE:** ANY single blocking failure = NO TRADE. No override. No exception. This is the last line of defense.

---

#### K4. `GenerateTradeNarrative`

**Purpose:** Produce human-readable trade rationale for audit trail and debugging.

**Inputs:**

```typescript
{
  symbol: string;
  direction: "long" | "short";
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  score: number;
  factors: SetupFactors;      // all positive/negative factors
  confluenceDetails: string[];
  sessionInfo: SessionResult;
}
```

**Outputs:**

```typescript
{
  narrative: string;
  // Example: "LONG EUR/USD @ 1.0847 | SL: 1.0830 (17 pips) | TP1: 1.0870 (23 pips, 1:1.35) | TP2: 1.0895 (48 pips, 1:2.8)
  //   BIAS: 1H bullish BOS, mid-maturity trend, 4H alignment confirmed
  //   ZONE: Fresh demand zone 1.0843-1.0850, strength 8/10, with OB at 1.0844
  //   ENTRY: Bullish engulfing (A+) after liquidity sweep of 1.0835 equal lows
  //   CONFLUENCE: 5 factors (demand zone + OB + OTE 0.705 + sweep + hidden divergence)
  //   VOLUME: 2.5x average, confirmed
  //   LOCATION: 35% (discount), OTE zone
  //   SESSION: London-NY overlap (prime)
  //   SCORE: 8.7/10 | No deductions
  //   RISK: 1% account ($100) | 0.59 lots"
  timestamp: string;
  setupId: string;
}
```

**Why essential:** When ReplayLoss runs post-mortem on a losing trade, it needs to know exactly WHY the system entered. Without this, debugging is impossible.

---

#### K5. `SaveEntrySnapshot`

**Purpose:** Capture the complete state of all tool outputs at the exact moment of entry.

**Inputs:**

```typescript
{
  setupId: string;
  allToolResults: Map<string, any>; // every tool's output at entry time
}
```

**Outputs:**

```typescript
{
  snapshotId: string;
  setupId: string;
  timestamp: string;
  snapshot: {
    market: {
      /* trend, bias, phase, session */
    }
    zones: {
      /* all active zones */
    }
    signals: {
      /* all detected patterns */
    }
    volume: {
      /* volume state */
    }
    risk: {
      /* SL, TP, RR, position size */
    }
    score: {
      /* full score breakdown */
    }
    checklist: {
      /* pass/fail results */
    }
  }
  hash: string; // SHA-256 for integrity verification
}
```

**Why essential:** ReplayLoss needs the EXACT state at entry (not current state which has changed). This snapshot is immutable and hashed for anti-tampering.

---

### CATEGORY L — Trade Management (5 tools)

Everything that happens AFTER entry. Winners turning to losers is the silent killer.

---

#### L1. `ValidateSetup`

**Purpose:** Continuous check — is the setup still valid?

**Inputs:**

```typescript
{
  setupId: string;
  currentPrice: number;
  activeZones: Zone[];
  currentTrend: TrendResult;
  currentBOS: BOSResult;
}
```

**Outputs:**

```typescript
{
  valid: boolean;
  structureIntact: boolean;
  zoneIntact: boolean;
  rrStillValid: boolean;
  expired: boolean;
  priceInRange: boolean;      // price still within expected range
  reason?: string;
  action: "hold" | "tighten_sl" | "exit_immediately";
}
```

**Run frequency:** Every 2-5 seconds while in a trade. If structure breaks → all dependent setups invalidated INSTANTLY.

---

#### L2. `ManageBreakeven`

**Purpose:** Move SL to breakeven (+spread buffer) after price reaches 1R.

**Inputs:**

```typescript
{
  entryPrice: number;
  direction: "long" | "short";
  currentPrice: number;
  stopLoss: number;
  spread: number;
  oneR: number; // distance equal to original SL (risk)
}
```

**Outputs:**

```typescript
{
  moveToBreakeven: boolean;
  newSL: number; // entry ± spread + 1 pip buffer
  reason: string;
  profitLocked: number; // pips locked in (should be ≥ 0)
}
```

**Key rule:** NOT exactly entry price. For a long: newSL = entry + spread + 1 pip. Moving to exact entry = getting stopped by spread on a retest.

---

#### L3. `TrailStopLoss`

**Purpose:** Trail SL behind structure (swing lows in uptrend).

**Inputs:**

```typescript
{
  direction: "long" | "short";
  currentSL: number;
  currentPrice: number;
  ltfSwingPoints: SwingPoint[];   // recent LTF structure
  atr: number;
}
```

**Outputs:**

```typescript
{
  trail: boolean;
  newSL: number;
  trailingBehind: string; // "5m swing low at 1.0863"
  profitLocked: number;
  distanceToSL: number;
}
```

**Key rule:** Trail behind the LAST significant LTF swing (not a fixed pip distance). A fixed trail gets hit by noise. Structure-based trail only breaks when structure breaks = legitimate exit.

---

#### L4. `ManagePartialClose`

**Purpose:** Close portions of the position at TP levels.

**Inputs:**

```typescript
{
  currentPrice: number;
  tp1: number;
  tp2: number;
  tp3: number;
  positionSize: number;
  partialStrategy: "50_50" | "33_33_33" | "70_30";
}
```

**Outputs:**

```typescript
{
  action: "hold" | "close_partial";
  closePercent: number;
  closeLots: number;
  remainingLots: number;
  tpLevel: "tp1" | "tp2" | "tp3";
  profitBanked: number;
}
```

---

#### L5. `DetectTradeExitSignal`

**Purpose:** While in a trade, detect opposing signals that warrant early exit.

**Inputs:**

```typescript
{
  direction: "long" | "short";
  candles: OHLC[];
  currentTrend: TrendResult;
  opposingPatterns: Pattern[];
  divergences: Divergence[];
}
```

**Outputs:**

```typescript
{
  exitSignal: boolean;
  urgency: "immediate" | "next_candle_close" | "tighten_sl";
  signals: Array<{
    type: string; // "opposing_BOS", "bearish_engulfing_at_resistance", "RSI_divergence"
    severity: "critical" | "warning";
    details: string;
  }>;
  recommendation: "exit_now" | "tighten_sl" | "move_to_breakeven" | "hold";
}
```

---

### CATEGORY M — State & Lifecycle Management (7 tools)

Redis-backed persistence. Zones and setups are living entities with lifecycles.

---

#### M1. `StoreStructure`

**Purpose:** Save a detected structure/zone to Redis.

**Inputs:** `{ type, data, timeframe, symbol }`
**Outputs:** `{ id, stored: boolean, hash: string }`

---

#### M2. `GetActiveStructures`

**Purpose:** Retrieve all ACTIVE structures/zones for a symbol.

**Inputs:** `{ symbol, type? }`
**Outputs:** `[{ id, type, data, status, strength, age }]`

---

#### M3. `UpdateZoneStatus`

**Purpose:** Transition zone lifecycle.

**Inputs:** `{ zoneId, newStatus, reason }`
**Outputs:** `{ updated: boolean, oldStatus, newStatus }`

**Lifecycle:** ACTIVE → WEAKENED → BROKEN → ARCHIVED

---

#### M4. `CreateSetup`

**Purpose:** Register a new trade setup with hash for anti-tampering.

**Inputs:** `{ setupData }`
**Outputs:** `{ setupId, hash, status: "CREATED" }`

---

#### M5. `InvalidateSetup`

**Purpose:** Mark setup as invalid with reason.

**Inputs:** `{ setupId, reason }`
**Outputs:** `{ invalidated: boolean, reason }`

---

#### M6. `GetActiveSetups`

**Purpose:** List all ACTIVE/CREATED setups.

**Inputs:** `{ symbol? }`
**Outputs:** `[{ setupId, symbol, direction, score, status, age }]`

---

#### M7. `LogTradeEvent`

**Purpose:** Append-only immutable event log (audit trail).

**Inputs:** `{ event, setupId?, data }`
**Outputs:** `{ logged: boolean, eventId, timestamp }`

**Security:** Append-only. Cannot modify or delete. SHA-256 hash chain to detect tampering.

---

### CATEGORY N — Multi-Symbol Intelligence (3 tools)

Don't stare at one chart. Trade the BEST opportunity across your watchlist.

---

#### N1. `ScanSymbols`

**Purpose:** Quick multi-symbol scan for setup proximity.

**Inputs:** `{ watchlist: string[], quickCheckDepth: number }`
**Outputs:** `[{ symbol, trend, nearZone: boolean, setupPotential: "high"|"medium"|"low" }]`

---

#### N2. `RankSetupsByQuality`

**Purpose:** Compare setups across symbols, pick the best.

**Inputs:** `{ setups: Setup[] }`
**Outputs:** `[{ setupId, symbol, score, rank, recommendation }]`

**Rule:** ALWAYS trade the best setup, never the first one you find.

---

#### N3. `GetCorrelatedAssetBias`

**Purpose:** Check master correlated asset direction.

**Inputs:** `{ symbol, assetClass: "forex"|"crypto"|"stocks" }`
**Outputs:**

```typescript
{
  correlatedAsset: string; // "DXY" for forex, "BTC" for altcoins, "SPX" for stocks
  assetBias: "bullish" | "bearish" | "neutral";
  correlation: number;
  implication: string; // "DXY bullish → EUR/USD likely bearish"
  alignsWithTrade: boolean;
}
```

---

### CATEGORY O — Post-Trade Learning (4 tools)

The system that makes every loss an investment in future accuracy.

---

#### O1. `LogCompletedTrade`

**Purpose:** Full trade journal record.

**Inputs:**

```typescript
{
  setupId: string;
  entryPrice: number;
  exitPrice: number;
  direction: string;
  outcome: "win" | "loss" | "breakeven";
  entryTime: string;
  exitTime: string;
  holdDuration: number;         // minutes
  maxFavorableExcursion: number; // MFE: max profit during trade (pips)
  maxAdverseExcursion: number;   // MAE: max drawdown during trade (pips)
  managementActions: string[];   // ["breakeven at +15 pips", "partial close at TP1"]
  setupType: string;
  score: number;
  narrative: string;
}
```

**Outputs:** `{ tradeId, logged: boolean }`

**MFE/MAE are KEY metrics:**

- High MFE but exit at loss = management failure (should have taken profit)
- Low MAE on wins = entry timing is good
- High MAE on wins = SL needs to be wider (getting almost stopped out)

---

#### O2. `ReplayLoss`

**Purpose:** Automated post-mortem on every losing trade.

**Inputs:**

```typescript
{
  tradeId: string;
  entrySnapshot: EntrySnapshot; // from SaveEntrySnapshot
  exitData: ExitData;
}
```

**Outputs:**

```typescript
{
  postMortem: {
    whatWentWrong: string;
    wasEntryScoreMarginal: boolean;   // score was 7.0-7.5 (borderline)
    missedSignals: string[];           // signals present at entry that should have warned
    checklistOverrides: string[];      // if any checklist items were marginal
    categoryOfFailure: "structure_invalidated" | "news_event" | "bad_zone" |
                       "false_pattern" | "bad_timing" | "market_regime_shift" |
                       "execution_error" | "unknown";
    recommendation: string;            // "Increase minimum zone strength to 7" etc.
    adjustToRules: Array<{
      rule: string;
      currentValue: any;
      suggestedValue: any;
    }>;
  };
}
```

---

#### O3. `CalculatePerformanceStats`

**Purpose:** Running statistics across all trades.

**Inputs:** `{ trades: CompletedTrade[], period?: string }`
**Outputs:**

```typescript
{
  totalTrades: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number; // gross profit / gross loss
  expectancy: number; // (winRate × avgWin) - (lossRate × avgLoss)
  sharpeRatio: number;
  maxDrawdown: number;
  avgHoldTime: number;
  bestSetupType: string;
  worstSetupType: string;
  bestSession: string;
  worstSession: string;
  byCategory: Map<string, Stats>;
}
```

**Critical metric:** If expectancy is negative → the strategy doesn't work. Full stop. Re-evaluate before taking another trade.

---

#### O4. `AnalyzeSetupEffectiveness`

**Purpose:** Identify which setup types, sessions, and pairs actually work.

**Inputs:** `{ trades: CompletedTrade[], minSampleSize: number }`
**Outputs:**

```typescript
{
  bySetupType: Array<{
    type: string;
    sampleSize: number;
    winRate: number;
    expectancy: number;
    trend: "improving" | "stable" | "deteriorating";
    recommendation: "keep" | "reduce_size" | "stop_trading";
  }>;
  bySession: Array<{ session: string; winRate: number; bestTypes: string[] }>;
  bySymbol: Array<{ symbol: string; winRate: number; bestTypes: string[] }>;
  alerts: string[];   // "B&R setups degraded from +4.2 to -1.1 expectancy this month"
}
```

---

## 3. The 9-Gate Pre-Entry Kill Chain

Every potential trade must pass through ALL 9 gates sequentially. ONE failure at any gate = NO TRADE.

```
╔══════════════════════════════════════════════════════════════════════╗
║  GATE 0: DATA & SYSTEM HEALTH                                      ║
║  ├── A1. ValidateDataFreshness     → data current?                  ║
║  ├── A2. ValidateDataIntegrity     → data clean? no anomalies?      ║
║  ├── A3. CheckAccountHealth        → margin ok? balance ok?         ║
║  └── A4. DetectAbnormalVolatility  → no flash crash/news spike?     ║
║  ❌ ANY FAIL → ABORT (don't even look at the chart)                 ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 1: MARKET CONTEXT                                             ║
║  ├── B4. CheckNewsCalendar         → no high-impact ± 30 min?       ║
║  ├── B3. CheckSessionFilter        → in kill zone? not rollover?    ║
║  ├── C20. DetectSessionContext      → prime/acceptable session?      ║
║  ├── C20. GetMarketPhase           → trending/ranging? (not chaos)  ║
║  ├── A5. CalculateDailyRangeRemaining → fuel left for the day?      ║
║  ├── B1. CheckDrawdownLimit        → daily loss < -2%?              ║
║  └── B2. CheckConsecutiveLosses    → < 3 consecutive losses?        ║
║  ❌ ANY FAIL → ABORT (market isn't ready)                           ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 2: DIRECTIONAL BIAS (1H + 4H)                                ║
║  ├── C12. FetchMultiTFSnapshot     → get all timeframe data         ║
║  ├── C1.  IdentifySwingPoints      → map structure skeleton         ║
║  ├── C2.  DetectTrend              → clear direction? maturity?     ║
║  ├── C3.  DetectBOS                → structure confirms direction?  ║
║  ├── C4.  DetectCHoCH              → no reversal warning?           ║
║  ├── C5.  GetHTFBias               → HTF aligned? not overextended? ║
║  ├── C6.  DetectTrendExhaustion    → momentum still alive?          ║
║  ├── N3.  GetCorrelatedAssetBias   → DXY/BTC alignment?             ║
║  └── C8.  DetectOverextension      → not chasing?                   ║
║  ❌ ANY FAIL → ABORT (no clear direction)                           ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 3: KEY LEVELS & ZONES (15m + 1H)                              ║
║  ├── D1. DetectSupportResistance   → horizontal zones mapped        ║
║  ├── D2. DetectSupplyDemand        → S/D zones with freshness       ║
║  ├── D3. DetectOrderBlocks         → institutional zones marked     ║
║  ├── D4. ClassifyZoneStrength      → zones scored                   ║
║  ├── D5. GetKeyInstitutionalLevels → PDH/PDL/PWH/PWL/rounds        ║
║  ├── D6. ProjectHTFZoneToLTF       → refine for precision entry     ║
║  ├── D7. DetectMitigationBlock     → flipped zones identified       ║
║  ├── D8. MapZoneBlockers           → obstacles to TP mapped         ║
║  ├── G16. DetectTrendline          → diagonal structure             ║
║  ├── G16. DetectChannelPattern     → channels identified            ║
║  ├── G16. DetectTriangleWedge      → wedges/triangles mapped        ║
║  └── C7. DetectRangeExtreme        → if ranging: at extreme?        ║
║  ❌ NO CLEAN ZONE → ABORT (nowhere to trade from)                   ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 4: IMBALANCE & LIQUIDITY                                      ║
║  ├── E1. DetectFVG                 → FVGs mapped (targets + zones)  ║
║  ├── E2. DetectLiquidityPools      → stop clusters identified       ║
║  ├── E3. DetectLiquiditySweep      → recent sweep events?           ║
║  ├── E4. DetectInducement          → is this signal a trap?         ║
║  └── E5. DetectStopHuntPattern     → institutional hunt behavior?   ║
║  ⚠️  Informational gate (enriches context, doesn't block alone)     ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 5: VOLUME & MOMENTUM CONFIRMATION                             ║
║  ├── F1.  AnalyzeVolume            → volume confirms the signal?    ║
║  ├── F2.  DetectVolumeDivergence   → no exhaustion divergence?      ║
║  ├── F3.  CalculateVWAP            → (equities/crypto only)         ║
║  ├── F4.  DetectVolumeClusters     → (if data available)            ║
║  ├── F5.  CalculateATR             → volatility measured            ║
║  ├── F6.  DetectVolatilityRegime   → regime classified              ║
║  ├── F7.  DetectGap                → no gap invalidating zones?     ║
║  ├── F8.  DetectRSIDivergence      → no opposing divergence?        ║
║  ├── F9.  DetectMomentumShift      → momentum supports direction?   ║
║  └── F10. CalculateRSI             → OB/OS context                  ║
║  ❌ NO VOLUME + OPPOSING DIVERGENCE → ABORT                         ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 6: ENTRY SIGNAL (5m)                                          ║
║  ├── G1. DetectEngulfing           → engulfing at zone?             ║
║  ├── G2. DetectPinBar              → pin bar rejection at zone?     ║
║  ├── G3. DetectInsideBar           → compression before break?      ║
║  ├── G4. DetectDojiStar            → indecision at level?           ║
║  ├── G5. DetectBreakAndRetest      → B&R confirmed?                 ║
║  ├── G6. DetectFailedBreakout      → failed break = reversal?       ║
║  ├── H1. WaitForCandleClose        → ⚠️ CANDLE MUST BE CLOSED      ║
║  └── H2. DetectRecoveryCandle      → if sweep: strong recovery?     ║
║  ❌ NO CONFIRMED PATTERN → ABORT (no entry trigger)                 ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 7: LOCATION QUALITY                                           ║
║  ├── H3. CalculatePremiumDiscount  → in discount (long)/premium?    ║
║  ├── H4. CalculateFibonacciLevels  → at OTE zone (0.618-0.786)?    ║
║  └── H5. FindConfluence            → ≥ 3 factors at same level?     ║
║  ❌ WRONG LOCATION OR < 3 CONFLUENCE → ABORT                        ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 8: RISK VALIDATION                                            ║
║  ├── I1. CalculateSLPlacement      → SL behind liquidity + ATR      ║
║  ├── I2. CalculateTPTargets        → realistic TPs using blockers   ║
║  ├── I3. CalculateRiskReward       → adjusted RR ≥ 1:2?             ║
║  ├── I4. CalculatePositionSize     → risk ≤ 1-2% of account?        ║
║  ├── I5. CheckMaxOpenExposure      → total portfolio risk < 5%?     ║
║  ├── J2. CheckCorrelation          → not doubling on correlated?    ║
║  └── J1. MonitorSpread             → spread:SL < 15%?               ║
║  ❌ MATH DOESN'T WORK → ABORT (bad RR, too much risk)               ║
╠══════════════════════════════════════════════════════════════════════╣
║  GATE 9: FINAL VERDICT                                               ║
║  ├── K1. ResolveConflicts          → signals aligned?                ║
║  ├── K2. ScoreSetup                → score ≥ 7.5 after deductions?   ║
║  ├── K3. PreEntryChecklist         → ALL binary checks passed?       ║
║  ├── K4. GenerateTradeNarrative    → human-readable trade rationale  ║
║  └── K5. SaveEntrySnapshot         → freeze tool state for audit     ║
║  ❌ SCORE < 7.5 OR CHECKLIST FAIL → NO TRADE                        ║
╠══════════════════════════════════════════════════════════════════════╣
║                                                                      ║
║  ✅✅✅ ALL 9 GATES PASSED → EXECUTE TRADE ✅✅✅                  ║
║                                                                      ║
╚══════════════════════════════════════════════════════════════════════╝
```

---

## 4. Post-Entry Management Loop

Runs continuously while any trade is open.

```
EVERY 2-5 SECONDS:
├── L1. ValidateSetup            → is the setup still valid?
│   ├── Structure broken? → EXIT IMMEDIATELY
│   ├── Zone broken? → EXIT or TIGHTEN SL
│   └── Expired? → EXIT
│
├── L5. DetectTradeExitSignal    → opposing signals appeared?
│   ├── Opposing BOS? → EXIT (critical)
│   ├── Opposing engulfing at resistance? → TIGHTEN SL
│   └── RSI divergence against? → MOVE TO BREAKEVEN
│
EVERY CANDLE CLOSE:
├── L2. ManageBreakeven          → price reached +1R? → move SL to BE
├── L3. TrailStopLoss            → trail behind LTF structure
└── L4. ManagePartialClose       → price hit TP1/TP2? → close partial
```

---

## 5. Post-Trade Learning Loop

After every trade close.

```
AFTER EVERY TRADE:
├── O1. LogCompletedTrade        → full journal entry with MFE/MAE
├── O3. CalculatePerformanceStats → update running statistics
│
AFTER EVERY LOSS:
├── O2. ReplayLoss               → automated post-mortem
│   ├── What went wrong?
│   ├── Was the entry score marginal?
│   ├── What signals were missed?
│   └── Rule adjustment suggestions
│
WEEKLY:
├── O4. AnalyzeSetupEffectiveness → which setups still working?
│   ├── Deteriorating setups → reduce size or stop
│   ├── Improving setups → increase allocation
│   └── Best session/symbol combinations → focus there
```

---

## 6. Tool Interaction Map

Shows which tools depend on outputs from other tools.

```
FetchMultiTFSnapshot
 ├── ValidateDataFreshness (checks data age)
 ├── ValidateDataIntegrity (checks data quality)
 └── ALL downstream tools (provides raw OHLC)

IdentifySwingPoints
 ├── DetectTrend (needs swings to classify)
 ├── DetectBOS (needs swings to find breakout levels)
 ├── DetectCHoCH (needs swings for reversal detection)
 ├── DetectSupportResistance (swing reactions form zones)
 ├── DetectLiquidityPools (equal swings = liquidity)
 └── TrailStopLoss (trails behind swing structure)

DetectTrend
 ├── GetHTFBias (combines with 4H trend)
 ├── DetectTrendExhaustion (analyzes trend health)
 ├── DetectOverextension (pulse since pullback)
 ├── CalculatePremiumDiscount (needs swing extremes)
 └── CalculateFibonacciLevels (needs swing extremes)

Zone Detection (D1-D4)
 ├── ProjectHTFZoneToLTF (refines HTF zone)
 ├── ClassifyZoneStrength (scores all zones)
 ├── MapZoneBlockers (maps obstacles)
 └── FindConfluence (combines with fib, OB, levels)

Pattern Detection (G1-G6)
 ├── WaitForCandleClose (holds until confirmed)
 └── ScoreSetup (pattern grade feeds scoring)

CalculateATR
 ├── CalculateSLPlacement (ATR buffer)
 ├── DetectAbnormalVolatility (threshold)
 ├── DetectOverextension (ATR multiples)
 └── DetectVolatilityRegime (ATR trend)

ScoreSetup
 ├── PreEntryChecklist (score feeds pass/fail)
 ├── GenerateTradeNarrative (score in narrative)
 └── SaveEntrySnapshot (score in snapshot)
```

---

## 7. Key Modifications & Design Notes

### Tools that were MERGED (to avoid redundancy):

1. **DetectImbalance** → merged into **DetectFVG** (same concept, different names)
2. **DetectOptimalTradeEntry** → merged into **FindConfluence** (OTE is a confluence factor)
3. **GetDXYBias** → renamed to **GetCorrelatedAssetBias** (generic for any asset class)
4. **GetMarketPhase** → renamed to **DetectMarketRegime** (clearer name, same function)
5. **DetectTradeManagementTrigger** → functionality distributed across L1-L5 management tools

### Critical Design Decisions:

1. **Candle close rule:** WaitForCandleClose is a HARD gate. No mid-candle entries ever. This alone prevents ~20% of false entries.

2. **Score deductions:** Negative scoring is as important as positive. A setup can score 10 on positives but -5 on deductions = 5 = SKIP. This catches "great setup, terrible context."

3. **Zone freshness:** Zones get WEAKER with touches, not stronger. This is counter-intuitive but critical. A zone tested 6 times has almost no resting orders left.

4. **BOS volume requirement:** A BOS without volume is a TRAP. This integration between C3 (DetectBOS) and F1 (AnalyzeVolume) is non-negotiable.

5. **SL beyond liquidity:** Place SL below the liquidity pool, not just below the zone. Smart money sweeps the obvious stops, then goes your direction. You must survive the sweep.

6. **TP based on blockers:** TP is not "2× SL." TP is "the first realistic target considering all obstacles." MapZoneBlockers makes this concrete.

7. **Immutable audit trail:** Every trade event is hashed and append-only. The LLM can read state but NEVER modify it. Only the rule engine writes.

8. **Correlation limits:** Total correlated exposure > 2.5× a single position = BLOCKED. Going long EURUSD + long GBPUSD = ~1.7× USD short risk.

---

## 8. Implementation Priority

### Phase 1: Foundation (Build first — nothing works without these)

**Total: 19 tools**

Category A (Data Quality): A1-A5 (5 tools)
Category C (Structure): C1-C8 (8 tools)
Category F (Core): F5 CalculateATR, F1 AnalyzeVolume (2 tools)
Category M (State): M1-M7 (7 tools) — but simplified initially

→ After Phase 1: You can identify trends, swings, and zones with data validation

### Phase 2: Zones & Liquidity (Trade-from locations)

**Total: 13 tools**

Category D (Zones): D1-D8 (8 tools)
Category E (Liquidity): E1-E5 (5 tools)

→ After Phase 2: You can map the full battlefield (zones, liquidity, obstacles)

### Phase 3: Signals & Confirmation (Entry triggers)

**Total: 16 tools**

Category G (Patterns): G1-G6 (6 tools)
Category H (Confirmation): H1-H5 (5 tools)
Category F (Remaining): F2, F6, F7, F8, F9, F10 (6 tools)
— F3 (VWAP) and F4 (VolumeClusters) deferred (conditional on data)

→ After Phase 3: You can detect entries and confirm them

### Phase 4: Risk & Safety (Don't blow up)

**Total: 15 tools**

Category B (Circuit Breakers): B1-B4 (4 tools)
Category I (Risk Calc): I1-I5 (5 tools)
Category J (Execution Safety): J1-J2 (2 tools)
Category K (Scoring): K1-K5 (5 tools) — but K1 ResolveConflicts simplified initially

→ After Phase 4: Full pre-entry pipeline operational. Paper trading can begin.

### Phase 5: Trade Management (Don't waste wins)

**Total: 5 tools**

Category L (Management): L1-L5 (5 tools)

→ After Phase 5: In-trade management operational.

### Phase 6: Intelligence & Learning (Get better over time)

**Total: 9 tools**

Category N (Multi-Symbol): N1-N3 (3 tools)
Category O (Learning): O1-O4 (4 tools)
Category F (Optional): F3 CalculateVWAP, F4 DetectVolumeClusters (2 tools)

→ After Phase 6: Full system with learning loop.

---

## Summary Statistics

| Metric                    | Value                                                   |
| ------------------------- | ------------------------------------------------------- |
| **Total tools**           | **83**                                                  |
| **Categories**            | **15** (A through O)                                    |
| **Pre-entry gates**       | **9** (sequential, all must pass)                       |
| **Deterministic tools**   | **82** (pure code, no LLM)                              |
| **LLM-involved tools**    | **1** (ResolveConflicts — and even this has hard rules) |
| **Hard-blocking tools**   | **~25** (any single failure = no trade)                 |
| **Implementation phases** | **6**                                                   |
| **Failure modes covered** | **Every identified way a trade can fail**               |

---

_Document version: 1.0_
_Generated: April 19, 2026_
_System: Claude Code Trading Agent_
_Methodology: Structure-based price action + Smart Money Concepts (ICT)_
_No room for error._
