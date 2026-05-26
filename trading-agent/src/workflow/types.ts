/**
 * Workflow Pipeline Types
 * 
 * Defines the complete trading analysis pipeline as 15 sequential phases.
 * Each phase only receives the tools it needs, and passes results forward.
 */

import type { OHLC, SwingPoint, TrendResult, BOSResult, CHoCHResult } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline State — Accumulated results flowing through all phases
// ─────────────────────────────────────────────────────────────────────────────

export interface PipelineConfig {
  symbol: string;
  entryTimeframe: Timeframe;       // e.g. "15min" — the trading timeframe
  htfTimeframes: Timeframe[];      // e.g. ["1h", "4h"] — higher timeframes
  candleCount: number;             // candles to fetch per timeframe (default: 50)

  // Account settings
  accountBalance: number;
  riskPercent: number;             // e.g. 1.0 for 1%
  maxDailyLossPercent: number;     // e.g. 2.0
  maxWeeklyLossPercent: number;    // e.g. 5.0
  maxConsecutiveLosses: number;    // e.g. 3
  maxOpenPositions: number;        // e.g. 3
  pipValue: number;                // e.g. 10 for standard lot EUR/USD

  // Current state
  currentSpread: number;           // current spread in pips
  averageSpread: number;           // average spread in pips
  dailyPnL: number;
  dailyPnLPercent: number;
  weeklyPnLPercent: number;
  existingExposurePercent: number;
  openPositions: OpenPosition[];
  recentTrades: RecentTrade[];

  /**
   * M2 (audit-fix-plan-may26) — inputs for the B5_SessionRealizedRGate
   * preflight gate. Both are optional: when omitted, B5 is fail-open
   * (callers that haven't been updated still pass through). Populate
   * from `getSessionPnlForSymbol(symbol)`:
   *   sessionRealizedR        = pnl?.realizedR ?? null
   *   sessionClosedTradeCount = (pnl?.closedWins ?? 0) + (pnl?.closedLosses ?? 0)
   */
  sessionRealizedR?: number | null;
  sessionClosedTradeCount?: number;

  // Market data (provided externally from TwelveData)
  entryCandles: OHLC[];            // e.g. 50 candles on 15min
  htfCandleMap: Record<string, OHLC[]>;  // { "1h": [...], "4h": [...] }

  // Optional external data
  newsEvents?: NewsEvent[];
  dailyRanges?: number[];          // for ADR calculation
  todayHigh?: number;
  todayLow?: number;
  previousDayHigh?: number;
  previousDayLow?: number;
  previousDayClose?: number;
  previousWeekHigh?: number;
  previousWeekLow?: number;
  previousMonthHigh?: number;
  previousMonthLow?: number;
  dailyOpen?: number;
  weeklyOpen?: number;
  monthlyOpen?: number;
  sessionOpenPrice?: number;
  correlatedAssetBias?: "bullish" | "bearish" | "neutral";

  /**
   * Optional pre-computed HTF context. When provided, the pipeline skips
   * computing HTF bias inside Step 4 and uses this object as the single
   * source of truth for top-down decisions (Steps 6, 10, 13).
   * Built by `buildHTFContext` (workflow/htfContext.ts).
   */
  htfContext?: import("./htfContext.js").HTFContext;
}

export type Timeframe = "1min" | "5min" | "15min" | "30min" | "1h" | "2h" | "4h" | "1day" | "1week" | "1month";

export interface OpenPosition {
  symbol: string;
  direction: "long" | "short";
  riskAmount: number;
  riskPercent: number;
}

export interface RecentTrade {
  outcome: "win" | "loss";
  timestamp: string;
}

export interface NewsEvent {
  name: string;
  time: string;
  currency: string;
  impact: "high" | "medium" | "low";
}

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline State — Accumulated results from each phase
// ─────────────────────────────────────────────────────────────────────────────

export interface PipelineState {
  // Phase 1: Data Validation
  dataFresh?: boolean;
  dataFreshnessResult?: any;
  dataIntegral?: boolean;
  dataIntegrityResult?: any;

  // Phase 2: Pre-Flight (Circuit Breakers)
  accountHealthy?: boolean;
  accountHealthResult?: any;
  drawdownOk?: boolean;
  drawdownResult?: any;
  consecutiveLossesOk?: boolean;
  consecutiveLossesResult?: any;
  /** M2 (audit-fix-plan-may26) — B5_SessionRealizedRGate verdict. */
  sessionRealizedROk?: boolean;
  sessionRealizedRResult?: any;
  inSession?: boolean;
  sessionResult?: any;
  noNews?: boolean;
  newsResult?: any;

  // Phase 3: Foundation (Swing Points + ATR + RSI + MarketContext)
  swingPoints?: SwingPoint[];
  majorSwings?: SwingPoint[];
  minorSwings?: SwingPoint[];
  atr?: number;
  atrResult?: any;
  rsiValues?: number[];
  rsiCurrent?: number;
  rsiResult?: any;
  /** Regime-adaptive parameter source. Built from `atrResult` in Step 3 and
   *  threaded through to all downstream tools that accept `ctx?: MarketContext`
   *  so thresholds (BOS pip distance, FVG min size, SL buffer, etc.) scale
   *  with the current volatility regime instead of using hardcoded constants. */
  marketContext?: import("../tools/context/marketContext.js").MarketContext;

  // Phase 4: Market Structure
  trend?: TrendResult;
  bos?: BOSResult;
  choch?: CHoCHResult;
  htfBias?: any;

  // Phase 5: Advanced Structure
  exhaustion?: any;
  rangeExtreme?: any;
  overextension?: any;
  abnormalVolatility?: any;
  dailyRangeRemaining?: any;

  // Phase 6: Zone Detection
  supportResistanceZones?: any[];
  supplyDemandZones?: any[];
  orderBlocks?: any[];
  zoneStrengths?: Map<string, any>;
  institutionalLevels?: any[];
  htfProjectedZones?: any[];
  mitigationBlocks?: any[];
  allZones?: any[];  // combined from all zone tools

  // Phase 7: Liquidity
  fvgs?: any[];
  liquidityPools?: any[];
  liquiditySweeps?: any[];
  inducements?: any[];
  stopHunts?: any[];

  // Phase 8: Volume & Momentum
  volumeAnalysis?: any;
  volumeDivergence?: any;
  vwap?: any;
  volumeClusters?: any;
  volatilityRegime?: any;
  gaps?: any;
  rsiDivergence?: any;
  momentumShift?: any;

  // Phase 9: Entry Signals
  engulfing?: any;
  pinBar?: any;
  insideBar?: any;
  dojiStar?: any;
  breakAndRetest?: any;
  failedBreakout?: any;
  bestEntrySignal?: any;

  // Phase 10: Entry Confirmation
  candleClosed?: boolean;
  candleCloseResult?: any;
  recoveryCandle?: any;
  premiumDiscount?: any;
  fibLevels?: any;
  confluence?: any;

  // Phase 11: Risk Calculation
  slPlacement?: any;
  tpTargets?: any;
  riskReward?: any;
  positionSize?: any;
  exposureCheck?: any;
  zoneBlockers?: any;

  // Phase 12: Execution Safety
  spreadOk?: boolean;
  spreadResult?: any;
  correlationOk?: boolean;
  correlationResult?: any;

  // Phase 13: Scoring & Verdict
  conflictResolution?: any;
  setupScore?: any;
  preEntryChecklist?: any;
  finalVerdict?: "TRADE" | "BLOCK";

  // Phase 14: Trade Execution
  tradeNarrative?: any;
  entrySnapshot?: any;
  setupRecord?: any;
  tradeEvent?: any;

  // Direction decided during analysis
  proposedDirection?: "long" | "short";
  entryPrice?: number;

  // Top-down classification (set by Step 10 from htfContext)
  tradeClass?: "continuation" | "reversal";
  htfAlignment?: { aligned: boolean; reason: string };
}

// ─────────────────────────────────────────────────────────────────────────────
// Step Definition
// ─────────────────────────────────────────────────────────────────────────────

export type StepStatus = "pending" | "running" | "passed" | "failed" | "skipped" | "gate_blocked";

export interface StepResult {
  status: StepStatus;
  toolsUsed: string[];
  results: Record<string, any>;
  duration: number;        // ms
  gateResult?: {
    passed: boolean;
    reason?: string;
  };
  errors?: string[];
}

export interface StepDefinition {
  id: number;
  name: string;
  phase: string;
  description: string;
  tools: string[];           // Tool IDs used in this step
  isGate: boolean;           // If true, failure aborts pipeline
  dependsOn: number[];       // Step IDs that must complete first
  execute: (config: PipelineConfig, state: PipelineState) => StepResult;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline Result
// ─────────────────────────────────────────────────────────────────────────────

export interface PipelineResult {
  symbol: string;
  timeframe: string;
  startTime: string;
  endTime: string;
  totalDuration: number;
  stepsCompleted: number;
  totalSteps: number;
  finalVerdict: "TRADE" | "BLOCK" | "ABORTED";
  abortedAt?: string;        // step name where pipeline was aborted
  abortReason?: string;
  state: PipelineState;
  stepResults: StepResult[];
  summary: PipelineSummary;
  /** Critic correlation id (set only when CRITIC_ENABLED). */
  runId?: string;
}

export interface PipelineSummary {
  direction: "long" | "short" | "none";
  entry?: number;
  stopLoss?: number;
  takeProfit1?: number;
  takeProfit2?: number;
  riskRewardRatio?: number;
  positionSize?: number;
  setupScore?: number;
  confluenceCount?: number;
  trend?: string;
  htfBias?: string;
  narrative?: string;
  gatesFailed: string[];
  warnings: string[];
}
