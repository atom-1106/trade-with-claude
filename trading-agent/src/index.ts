#!/usr/bin/env node
/**
 * Trading Agent MCP Server — 83 tools, 9 gates, zero room for error.
 *
 * Registers all trading analysis tools as MCP callable tools.
 * Runs on stdio transport for integration with Claude Code / any MCP client.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ── Local-data accessors (PG + Redis) — replaces the twelvedata MCP server ──
import { getCandles as pgGetCandles, getLatestCandleTs } from "./db/timescale.js";
import { getCandleTail } from "./db/redis.js";

// ── Data Quality (A1-A5) ──
import { validateDataFreshness } from "./tools/data-quality/validateDataFreshness.js";
import { validateDataIntegrity } from "./tools/data-quality/validateDataIntegrity.js";
import { checkAccountHealth } from "./tools/data-quality/checkAccountHealth.js";
import { detectAbnormalVolatility } from "./tools/data-quality/detectAbnormalVolatility.js";
import { calculateDailyRangeRemaining } from "./tools/data-quality/calculateDailyRangeRemaining.js";

// ── Circuit Breakers (B1-B4) ──
import {
  checkDrawdownLimit,
  checkConsecutiveLosses,
  checkSessionFilter,
  checkNewsCalendar,
} from "./tools/circuit-breakers/index.js";

// ── Market Structure (C1-C8) ──
import { identifySwingPoints } from "./tools/structure/identifySwingPoints.js";
import { detectTrend } from "./tools/structure/detectTrend.js";
import { detectBOS } from "./tools/structure/detectBOS.js";
import { detectCHoCH } from "./tools/structure/detectCHoCH.js";
import { getHTFBias } from "./tools/structure/getHTFBias.js";
import { detectTrendExhaustion } from "./tools/structure/detectTrendExhaustion.js";
import { detectRangeExtreme } from "./tools/structure/detectRangeExtreme.js";
import { detectOverextension } from "./tools/structure/detectOverextension.js";

// ── Zones (D1-D8) ──
import { detectSupportResistance } from "./tools/zones/detectSupportResistance.js";
import { detectSupplyDemand } from "./tools/zones/detectSupplyDemand.js";
import { detectOrderBlocks } from "./tools/zones/detectOrderBlocks.js";
import { classifyZoneStrength } from "./tools/zones/classifyZoneStrength.js";
import { getKeyInstitutionalLevels } from "./tools/zones/getKeyInstitutionalLevels.js";
import { projectHTFZoneToLTF } from "./tools/zones/projectHTFZoneToLTF.js";
import { detectMitigationBlock } from "./tools/zones/detectMitigationBlock.js";
import { mapZoneBlockers } from "./tools/zones/mapZoneBlockers.js";

// ── Imbalance & Liquidity (E1-E5) ──
import { detectFVG } from "./tools/imbalance/detectFVG.js";
import { detectLiquidityPools } from "./tools/imbalance/detectLiquidityPools.js";
import { detectLiquiditySweep } from "./tools/imbalance/detectLiquiditySweep.js";
import { detectInducement } from "./tools/imbalance/detectInducement.js";
import { detectStopHuntPattern } from "./tools/imbalance/detectStopHuntPattern.js";

// ── Volume & Momentum (F1-F10) ──
import { analyzeVolume } from "./tools/momentum/analyzeVolume.js";
import { detectVolumeDivergence } from "./tools/momentum/detectVolumeDivergence.js";
import { calculateVWAP } from "./tools/momentum/calculateVWAP.js";
import { detectVolumeClusters } from "./tools/momentum/detectVolumeClusters.js";
import { calculateATR } from "./tools/momentum/calculateATR.js";
import { detectVolatilityRegime } from "./tools/momentum/detectVolatilityRegime.js";
import { detectGap } from "./tools/momentum/detectGap.js";
import { detectRSIDivergence } from "./tools/momentum/detectRSIDivergence.js";
import { detectMomentumShift } from "./tools/momentum/detectMomentumShift.js";
import { calculateRSI } from "./tools/momentum/calculateRSI.js";

// ── Entry Signals (G1-G6) ──
import { detectEngulfing } from "./tools/entry-signals/detectEngulfing.js";
import { detectPinBar } from "./tools/entry-signals/detectPinBar.js";
import { detectInsideBar } from "./tools/entry-signals/detectInsideBar.js";
import { detectDojiStar } from "./tools/entry-signals/detectDojiStar.js";
import { detectBreakAndRetest } from "./tools/entry-signals/detectBreakAndRetest.js";
import { detectFailedBreakout } from "./tools/entry-signals/detectFailedBreakout.js";

// ── Entry Confirmation (H1-H5) ──
import { waitForCandleClose } from "./tools/entry-confirm/waitForCandleClose.js";
import { detectRecoveryCandle } from "./tools/entry-confirm/detectRecoveryCandle.js";
import { calculatePremiumDiscount } from "./tools/entry-confirm/calculatePremiumDiscount.js";
import { calculateFibonacciLevels } from "./tools/entry-confirm/calculateFibonacciLevels.js";
import { findConfluence } from "./tools/entry-confirm/findConfluence.js";

// ── Risk (I1-I5) ──
import { calculateSLPlacement } from "./tools/risk/calculateSLPlacement.js";
import { calculateTPTargets } from "./tools/risk/calculateTPTargets.js";
import { calculateRiskReward } from "./tools/risk/calculateRiskReward.js";
import { calculatePositionSize } from "./tools/risk/calculatePositionSize.js";
import { checkMaxOpenExposure } from "./tools/risk/checkMaxOpenExposure.js";

// ── Execution Safety (J1-J2) ──
import { monitorSpread } from "./tools/execution/monitorSpread.js";
import { checkCorrelation } from "./tools/execution/checkCorrelation.js";

// ── Scoring (K1-K5) ──
import { resolveConflicts } from "./tools/scoring/resolveConflicts.js";
import { scoreSetup } from "./tools/scoring/scoreSetup.js";
import { preEntryChecklist } from "./tools/scoring/preEntryChecklist.js";
import { generateTradeNarrative } from "./tools/scoring/generateTradeNarrative.js";
import { saveEntrySnapshot } from "./tools/scoring/saveEntrySnapshot.js";

// ── Trade Management (L1-L5) ──
import { validateSetup } from "./tools/management/validateSetup.js";
import { manageBreakeven } from "./tools/management/manageBreakeven.js";
import { trailStopLoss } from "./tools/management/trailStopLoss.js";
import { managePartialClose } from "./tools/management/managePartialClose.js";
import { detectTradeExitSignal } from "./tools/management/detectTradeExitSignal.js";

// ── Setup proposal / mutation (M8-M9 — Phase 0 / Stage 0.3, 2026-05-17) ──
// Tool-based replacements for the envelope's armedSetups[]/setupMutations[]
// path. Wraps `runGateChain()` + insertSetup/publish/lineage.
//
// History: previously M1–M7 in-memory state CRUD tools occupied slots 1–7;
// these were removed in Stage 0.4a (2026-05-17) as dead code — the live
// worker (`worker/tick.ts → workflow/orchestrator.ts`) only invokes steps
// 1–9 and never wrote to those in-memory Maps. Setup state of record lives
// in Postgres `setups` + `setup_lineage`; the new M8/M9 below operate on it.
import { proposeSetup, mutateSetup } from "./tools/setup/proposeMutate.js";

// ── Multi-Symbol (N1-N3) ──
import { scanSymbols, rankSetupsByQuality, getCorrelatedAssetBias } from "./tools/multi-symbol/index.js";

// ── Post-Trade (O1-O4) ──
import {
  logCompletedTrade,
  replayLoss,
  calculatePerformanceStats,
  analyzeSetupEffectiveness,
} from "./tools/post-trade/index.js";

// ── Optimization Layer ──
import {
  cacheCandles,
  cacheCandlesBulk,
  listCache,
  clearCache,
  setOutputMode,
  getOutputMode,
  formatResult,
  resetSession,
  bulkDataValidation,
  bulkPreFlight,
  bulkFoundation,
  bulkMarketStructure,
  bulkAdvancedStructure,
  bulkZoneDetection,
  bulkLiquidity,
  bulkVolumeMomentum,
  bulkEntrySignals,
  bulkEntryConfirmation,
  bulkRiskCalculation,
  bulkExecutionSafety,
  bulkScoringVerdict,
  // bulkTradeExecution removed in Stage 0.4a (depended on deleted step 14).
  bulkRunSteps,
  runFullAnalysis,
  runMarketScan,
} from "./optimization/index.js";

// ───────────────────────────────────────────────────────────────────────────
// Shared Zod schemas
// ───────────────────────────────────────────────────────────────────────────

const OHLCSchema = z.object({
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().nullable(),
  timestamp: z.string(),
  index: z.number(),
});

const SwingPointSchema = z.object({
  type: z.string(),
  price: z.number(),
  index: z.number(),
  timestamp: z.string(),
  label: z.string().optional(),
  strength: z.number().optional(),
  classification: z.string().optional(),
});

const ZoneSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  high: z.number(),
  low: z.number(),
  mid: z.number().optional(),
  strength: z.number().optional(),
  status: z.string().optional(),
  timeframe: z.string().optional(),
  symbol: z.string().optional(),
  freshness: z.string().optional(),
  touches: z.number().optional(),
  touchType: z.string().optional(),
  firstTouch: z.string().optional(),
  lastTouch: z.string().optional(),
  createdAt: z.string().optional(),
  origin: z.string().optional(),
  impulseMagnitude: z.number().optional(),
  departureSpeed: z.string().optional(),
  fresh: z.boolean().optional(),
  mitigationCount: z.number().optional(),
  lastMitigation: z.string().nullable().optional(),
  brokeBOS: z.boolean().optional(),
  refinedOB: z.boolean().optional(),
  overlapsOpposingOB: z.boolean().optional(),
});

const LiquidityPoolSchema = z.object({
  type: z.string(),
  level: z.number(),
  equalPoints: z.number().optional(),
  estimatedStopVolume: z.string().optional(),
  swept: z.boolean().optional(),
  distanceFromCurrent: z.number().optional(),
  trendlineLiquidity: z.boolean().optional(),
});

const BlockerSchema = z.object({
  level: z.number(),
  type: z.string(),
  strength: z.number(),
  distance: z.number().optional(),
  likelyToPause: z.boolean().optional(),
  likelyToReverse: z.boolean().optional(),
});

const InstitutionalLevelSchema = z.object({
  type: z.string(),
  price: z.number(),
  distanceFromCurrent: z.number().optional(),
  asResistance: z.boolean().optional(),
  asSupport: z.boolean().optional(),
  significance: z.string().optional(),
});

// ───────────────────────────────────────────────────────────────────────────
// Server Setup
// ───────────────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "trading-agent",
  version: "1.0.0",
});

// Helper to register a tool with JSON passthrough. Handlers may be sync or async.
function registerTool(name: string, description: string, schema: Record<string, any>, handler: (args: any) => any) {
  server.tool(name, description, schema, async (args) => {
    try {
      const result = await Promise.resolve(handler(args));
      // If result is already a string (from bulk/mega tools), use directly
      const text = typeof result === "string" ? result : formatResult(result);
      return { content: [{ type: "text" as const, text }] };
    } catch (err: any) {
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }) }], isError: true };
    }
  });
}

// ── Allowed timeframes (must match worker ingest) ──
const TF_ENUM = z.enum(["1min", "5min", "15min", "30min", "1h", "2h", "4h", "1day", "1week", "1month"]);
type TfArg = z.infer<typeof TF_ENUM>;

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY A — Data Quality
// ───────────────────────────────────────────────────────────────────────────

registerTool("A1_ValidateDataFreshness", "Check if market data is current enough to trade on", {
  symbol: z.string(),
  timeframe: z.string(),
  lastCandleTime: z.string(),
}, validateDataFreshness);

registerTool("A2_ValidateDataIntegrity", "Run 6 integrity checks on OHLC data", {
  candles: z.array(OHLCSchema),
  symbol: z.string(),
  timeframe: z.string(),
}, validateDataIntegrity);

registerTool("A3_CheckAccountHealth", "Check margin, drawdown, equity health", {
  brokerId: z.string(),
  balance: z.number().optional(),
  equity: z.number().optional(),
  marginUsed: z.number().optional(),
  marginAvailable: z.number().optional(),
  openPositionCount: z.number().optional(),
  dailyPnL: z.number().optional(),
  maxOpenPositions: z.number().optional(),
}, checkAccountHealth);

registerTool("A4_DetectAbnormalVolatility", "Detect news spikes, flash crashes, liquidity voids", {
  candles: z.array(OHLCSchema),
  symbol: z.string(),
  timeframe: z.string(),
  atr: z.number(),
}, detectAbnormalVolatility);

registerTool("A5_CalculateDailyRangeRemaining", "Calculate remaining ADR fuel for the day", {
  symbol: z.string(),
  todayHigh: z.number(),
  todayLow: z.number(),
  adrPeriod: z.number().optional(),
  dailyRanges: z.array(z.number()).optional(),
}, calculateDailyRangeRemaining);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY B — Circuit Breakers
// ───────────────────────────────────────────────────────────────────────────

registerTool("B1_CheckDrawdownLimit", "Check daily/weekly drawdown limits", {
  dailyPnL: z.number(),
  dailyPnLPercent: z.number(),
  dailyLossLimitPercent: z.number(),
  weeklyLossLimitPercent: z.number(),
  weeklyPnLPercent: z.number(),
}, checkDrawdownLimit);

registerTool("B2_CheckConsecutiveLosses", "Escalation ladder for consecutive losses", {
  recentTrades: z.array(z.object({ outcome: z.enum(["win", "loss"]), timestamp: z.string() })),
  maxConsecutiveLosses: z.number(),
}, checkConsecutiveLosses);

registerTool("B3_CheckSessionFilter", "Full session quality and kill zone analysis", {
  symbol: z.string(),
  currentTimeUTC: z.string(),
  tradingDay: z.string(),
}, checkSessionFilter);

registerTool("B4_CheckNewsCalendar", "Check high/medium impact news proximity", {
  events: z.array(z.object({
    name: z.string(),
    time: z.string(),
    currency: z.string(),
    impact: z.enum(["high", "medium", "low"]),
  })),
  currentTimeUTC: z.string(),
  symbol: z.string(),
  lookAheadMinutes: z.number().optional(),
  lookBehindMinutes: z.number().optional(),
}, checkNewsCalendar);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY C — Market Structure
// ───────────────────────────────────────────────────────────────────────────

registerTool("C1_IdentifySwingPoints", "Map fractal swing highs/lows with HH/HL/LH/LL labeling", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  strength: z.number(),
  classifySwingType: z.boolean().optional(),
}, identifySwingPoints);

registerTool("C2_DetectTrend", "Determine trend direction, maturity, reliability from swings", {
  swingPoints: z.array(SwingPointSchema),
  timeframe: z.string(),
  symbol: z.string(),
}, detectTrend);

registerTool("C3_DetectBOS", "Detect Break of Structure with volume/strength analysis", {
  swingPoints: z.array(SwingPointSchema),
  candles: z.array(OHLCSchema),
  currentTrend: z.enum(["bullish", "bearish"]),
  symbol: z.string().optional(),
}, detectBOS);

registerTool("C4_DetectCHoCH", "Detect Change of Character (internal/external)", {
  swingPoints: z.array(SwingPointSchema),
  candles: z.array(OHLCSchema),
  currentTrend: z.enum(["bullish", "bearish"]),
}, detectCHoCH);

registerTool("C5_GetHTFBias", "Synthesize 4H + 1H structure into unified bias", {
  h4Candles: z.array(OHLCSchema),
  h1Candles: z.array(OHLCSchema),
  symbol: z.string().optional(),
}, getHTFBias);

registerTool("C6_DetectTrendExhaustion", "6 weighted exhaustion signs, confidence 0-100", {
  candles: z.array(OHLCSchema),
  swingPoints: z.array(SwingPointSchema),
  trend: z.enum(["bullish", "bearish"]),
  rsiValues: z.array(z.number()).optional(),
}, detectTrendExhaustion);

registerTool("C7_DetectRangeExtreme", "Position within range detection", {
  candles: z.array(OHLCSchema),
  rangeHigh: z.number(),
  rangeLow: z.number(),
  currentPrice: z.number(),
}, detectRangeExtreme);

registerTool("C8_DetectOverextension", "Overextension from mean detection", {
  candles: z.array(OHLCSchema),
  swingPoints: z.array(z.object({ type: z.string(), price: z.number(), index: z.number(), timestamp: z.string() })),
  trend: z.enum(["bullish", "bearish"]),
  atr: z.number(),
  symbol: z.string().optional(),
}, detectOverextension);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY D — Zones
// ───────────────────────────────────────────────────────────────────────────

registerTool("D1_DetectSupportResistance", "Detect horizontal S/R zones from clustered swing reactions", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  symbol: z.string(),
  lookback: z.number().optional(),
  minTouches: z.number().optional(),
  zoneTolerance: z.number().optional(),
}, detectSupportResistance);

registerTool("D2_DetectSupplyDemand", "Detect S/D zones from impulsive move origins", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  symbol: z.string(),
  lookback: z.number().optional(),
  minImpulseMultiple: z.number().optional(),
}, detectSupplyDemand);

registerTool("D3_DetectOrderBlocks", "Detect institutional order blocks", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  symbol: z.string(),
  lookback: z.number().optional(),
  requireBOS: z.boolean().optional(),
  swingPoints: z.array(SwingPointSchema).optional(),
}, detectOrderBlocks);

registerTool("D4_ClassifyZoneStrength", "Score any zone 0-10 with multiple factors", {
  zone: ZoneSchema,
  currentPrice: z.number(),
  htfZoneAlignment: z.boolean(),
  atRoundNumber: z.boolean(),
  failedBreakAttempts: z.number(),
  timeInPlay: z.number(),
}, classifyZoneStrength);

registerTool("D5_GetKeyInstitutionalLevels", "PDH/PDL/PWH/PWL/opens/round numbers", {
  symbol: z.string(),
  currentPrice: z.number(),
  previousDayHigh: z.number().optional(),
  previousDayLow: z.number().optional(),
  previousDayClose: z.number().optional(),
  previousWeekHigh: z.number().optional(),
  previousWeekLow: z.number().optional(),
  previousMonthHigh: z.number().optional(),
  previousMonthLow: z.number().optional(),
  dailyOpen: z.number().optional(),
  weeklyOpen: z.number().optional(),
  monthlyOpen: z.number().optional(),
}, getKeyInstitutionalLevels);

registerTool("D6_ProjectHTFZoneToLTF", "Refine wide HTF zone on LTF candles", {
  htfZone: ZoneSchema,
  ltfCandles: z.array(OHLCSchema),
  ltfTimeframe: z.string(),
  symbol: z.string(),
}, projectHTFZoneToLTF);

registerTool("D7_DetectMitigationBlock", "Detect broken S→R or R→S flips", {
  brokenZone: ZoneSchema,
  candles: z.array(OHLCSchema),
  breakDirection: z.enum(["bullish", "bearish"]),
}, detectMitigationBlock);

registerTool("D8_MapZoneBlockers", "Map all obstacles between entry and TP", {
  entryPrice: z.number(),
  direction: z.enum(["long", "short"]),
  symbol: z.string(),
  zones: z.array(ZoneSchema),
  institutionalLevels: z.array(InstitutionalLevelSchema),
  liquidityPools: z.array(LiquidityPoolSchema),
  fvgLevels: z.array(z.object({ high: z.number(), low: z.number(), type: z.string() })).optional(),
}, mapZoneBlockers);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY E — Imbalance & Liquidity
// ───────────────────────────────────────────────────────────────────────────

registerTool("E1_DetectFVG", "Detect Fair Value Gaps (3-candle imbalances)", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  symbol: z.string(),
  lookback: z.number().optional(),
  minGapSize: z.number().optional(),
}, detectFVG);

registerTool("E2_DetectLiquidityPools", "Detect equal highs/lows stop clusters", {
  candles: z.array(OHLCSchema),
  swingPoints: z.array(SwingPointSchema),
  timeframe: z.string(),
  symbol: z.string(),
  tolerance: z.number().optional(),
  currentPrice: z.number().optional(),
}, detectLiquidityPools);

registerTool("E3_DetectLiquiditySweep", "Detect actual stop hunt events", {
  candles: z.array(OHLCSchema),
  liquidityPools: z.array(LiquidityPoolSchema),
  timeframe: z.string(),
  symbol: z.string(),
}, detectLiquiditySweep);

registerTool("E4_DetectInducement", "Detect fake breakouts/traps", {
  candles: z.array(OHLCSchema),
  swingPoints: z.array(SwingPointSchema),
  currentTrend: z.enum(["bullish", "bearish"]),
  symbol: z.string(),
  nearbyZones: z.array(ZoneSchema),
}, detectInducement);

registerTool("E5_DetectStopHuntPattern", "Detect Judas swing, false break patterns", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  symbol: z.string(),
  sessionOpenPrice: z.number().optional(),
  liquidityPools: z.array(LiquidityPoolSchema),
}, detectStopHuntPattern);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY F — Volume & Momentum
// ───────────────────────────────────────────────────────────────────────────

registerTool("F1_AnalyzeVolume", "Volume analysis with climax/dryup detection", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  lookbackAvg: z.number(),
}, analyzeVolume);

registerTool("F2_DetectVolumeDivergence", "Price vs volume divergence at swings", {
  candles: z.array(OHLCSchema),
  swingPoints: z.array(SwingPointSchema),
  direction: z.enum(["bullish", "bearish"]),
}, detectVolumeDivergence);

registerTool("F3_CalculateVWAP", "VWAP with standard deviation bands", {
  candles: z.array(OHLCSchema),
  showBands: z.boolean().optional(),
}, calculateVWAP);

registerTool("F4_DetectVolumeClusters", "Volume profile lite — POC, Value Area, nodes", {
  candles: z.array(OHLCSchema),
  symbol: z.string(),
  resolution: z.number().optional(),
}, detectVolumeClusters);

registerTool("F5_CalculateATR", "Wilder's smoothed ATR", {
  candles: z.array(OHLCSchema),
  period: z.number().optional(),
}, calculateATR);

registerTool("F6_DetectVolatilityRegime", "Bollinger bandwidth percentile regime classification", {
  candles: z.array(OHLCSchema),
  atr: z.number(),
  bollingerPeriod: z.number().optional(),
  bollingerStdDev: z.number().optional(),
}, detectVolatilityRegime);

registerTool("F7_DetectGap", "Session/weekend/news/intraday gap detection", {
  candles: z.array(OHLCSchema),
  symbol: z.string(),
  timeframe: z.string(),
}, detectGap);

registerTool("F8_DetectRSIDivergence", "Regular vs hidden RSI divergence", {
  candles: z.array(OHLCSchema),
  swingPoints: z.array(SwingPointSchema),
  rsiPeriod: z.number().optional(),
}, detectRSIDivergence);

registerTool("F9_DetectMomentumShift", "Momentum score -100 to +100 with fading detection", {
  candles: z.array(OHLCSchema),
  lookback: z.number().optional(),
}, detectMomentumShift);

registerTool("F10_CalculateRSI", "Wilder's smoothed RSI with zones", {
  candles: z.array(OHLCSchema),
  period: z.number().optional(),
}, calculateRSI);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY G — Entry Signals
// ───────────────────────────────────────────────────────────────────────────

registerTool("G1_DetectEngulfing", "Bullish/bearish engulfing with zone + volume grading", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  lookback: z.number().optional(),
  contextZones: z.array(ZoneSchema).optional(),
  liquiditySweeps: z.array(z.object({ type: z.string(), price: z.number() })).optional(),
}, detectEngulfing);

registerTool("G2_DetectPinBar", "Long-wick rejection candles at zones", {
  candles: z.array(OHLCSchema),
  timeframe: z.string(),
  lookback: z.number().optional(),
  minWickBodyRatio: z.number().optional(),
  contextZones: z.array(ZoneSchema).optional(),
}, detectPinBar);

registerTool("G3_DetectInsideBar", "Consolidation before expansion (supplementary)", {
  candles: z.array(OHLCSchema),
  lookback: z.number().optional(),
  biasDirection: z.enum(["bullish", "bearish", "neutral"]).optional(),
}, detectInsideBar);

registerTool("G4_DetectDojiStar", "Indecision at key levels", {
  candles: z.array(OHLCSchema),
  lookback: z.number().optional(),
  maxBodyPercent: z.number().optional(),
  contextZones: z.array(ZoneSchema).optional(),
}, detectDojiStar);

registerTool("G5_DetectBreakAndRetest", "Break + pullback + retest entry detection", {
  candles: z.array(OHLCSchema),
  levels: z.array(z.object({ price: z.number(), type: z.enum(["support", "resistance"]) })),
  lookback: z.number().optional(),
  retestTolerancePips: z.number().optional(),
  contextZones: z.array(ZoneSchema).optional(),
}, detectBreakAndRetest);

registerTool("G6_DetectFailedBreakout", "Failed breakout reversal detection", {
  candles: z.array(OHLCSchema),
  levels: z.array(z.object({ price: z.number(), type: z.enum(["support", "resistance"]) })),
  lookback: z.number().optional(),
  maxBreakCandles: z.number().optional(),
}, detectFailedBreakout);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY H — Entry Confirmation
// ───────────────────────────────────────────────────────────────────────────

registerTool("H1_WaitForCandleClose", "HARD GATE: never enter mid-candle", {
  symbol: z.string(),
  timeframe: z.string(),
  signalCandleIndex: z.number(),
  currentTime: z.string(),
  candleOpenTime: z.string(),
}, waitForCandleClose);

registerTool("H2_DetectRecoveryCandle", "Validate recovery strength after liquidity sweep", {
  sweepCandle: OHLCSchema,
  nextCandle: OHLCSchema,
  sweepDirection: z.enum(["bullish_sweep", "bearish_sweep"]),
  avgBodySize: z.number().optional(),
}, detectRecoveryCandle);

registerTool("H3_CalculatePremiumDiscount", "HARD RULE: never buy premium, never sell discount", {
  swingHigh: z.number(),
  swingLow: z.number(),
  currentPrice: z.number(),
}, calculatePremiumDiscount);

registerTool("H4_CalculateFibonacciLevels", "Fibonacci retracement/extension + OTE zone", {
  swingHigh: z.number(),
  swingLow: z.number(),
  direction: z.enum(["retracement", "extension"]),
  currentPrice: z.number().optional(),
}, calculateFibonacciLevels);

registerTool("H5_FindConfluence", "Multiple independent signals at same price area", {
  currentPrice: z.number(),
  factors: z.array(z.object({
    type: z.string(),
    exactLevel: z.number(),
    direction: z.enum(["bullish", "bearish", "neutral"]).optional(),
    weight: z.number(),
  })),
  tolerancePips: z.number().optional(),
}, findConfluence);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY I — Risk Calculation
// ───────────────────────────────────────────────────────────────────────────

registerTool("I1_CalculateSLPlacement", "Smart SL beyond structure + liquidity + ATR buffer", {
  entryPrice: z.number(),
  direction: z.enum(["long", "short"]),
  nearestZone: ZoneSchema,
  nearestLiquidityPool: LiquidityPoolSchema.optional(),
  atr: z.number(),
  spread: z.number(),
  symbol: z.string().optional(),
}, calculateSLPlacement);

registerTool("I2_CalculateTPTargets", "Multiple TP levels based on blockers", {
  entryPrice: z.number(),
  stopLoss: z.number(),
  direction: z.enum(["long", "short"]),
  targets: z.array(z.object({ price: z.number(), label: z.string() })),
  blockers: z.array(BlockerSchema),
  symbol: z.string().optional(),
}, calculateTPTargets);

registerTool("I3_CalculateRiskReward", "RR with slippage + spread adjustment", {
  entry: z.number(),
  stopLoss: z.number(),
  takeProfit: z.number(),
  estimatedSlippage: z.number(),
  spread: z.number(),
}, calculateRiskReward);

registerTool("I4_CalculatePositionSize", "Lot size from balance, risk %, SL distance", {
  accountBalance: z.number(),
  riskPercent: z.number(),
  stopLossPips: z.number(),
  symbol: z.string(),
  pipValue: z.number(),
  existingExposurePercent: z.number(),
  maxTotalRiskPercent: z.number().optional(),
}, calculatePositionSize);

registerTool("I5_CheckMaxOpenExposure", "Total risk across all open positions", {
  openPositions: z.array(z.object({
    symbol: z.string(),
    direction: z.enum(["long", "short"]),
    riskAmount: z.number(),
    riskPercent: z.number(),
  })),
  proposedTrade: z.object({
    symbol: z.string(),
    direction: z.enum(["long", "short"]),
    riskPercent: z.number(),
  }),
  maxTotalRiskPercent: z.number().optional(),
  maxPerSymbol: z.number().optional(),
}, checkMaxOpenExposure);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY J — Execution Safety
// ───────────────────────────────────────────────────────────────────────────

registerTool("J1_MonitorSpread", "Check if spread is acceptable (>15% of SL → BLOCK)", {
  symbol: z.string(),
  currentSpread: z.number(),
  averageSpread: z.number(),
  slDistance: z.number(),
}, monitorSpread);

registerTool("J2_CheckCorrelation", "Detect correlated exposure across positions", {
  openPositions: z.array(z.object({ symbol: z.string(), direction: z.enum(["long", "short"]) })),
  proposedTrade: z.object({ symbol: z.string(), direction: z.enum(["long", "short"]) }),
}, checkCorrelation);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY K — Scoring & Verdict
// ───────────────────────────────────────────────────────────────────────────

registerTool("K1_ResolveConflicts", "Weighted signal conflict resolution", {
  signals: z.array(z.object({
    source: z.string(),
    direction: z.enum(["bullish", "bearish", "neutral"]),
    weight: z.number(),
    confidence: z.number(),
    timeframe: z.string(),
  })),
}, resolveConflicts);

registerTool("K2_ScoreSetup", "Score setup 0-10 with negative deductions", {
  trendAlignment: z.boolean(),
  trendMaturity: z.string(),
  zoneStrength: z.number(),
  patternGrade: z.string(),
  confluenceCount: z.number(),
  volumeConfirmed: z.boolean(),
  rrRatio: z.number(),
  sessionQuality: z.string(),
  inDiscountOrPremium: z.boolean(),
  noVolume: z.boolean(),
  wrongLocation: z.boolean(),
  newsNear: z.boolean(),
  zoneMitigated: z.boolean(),
  divergenceAgainst: z.boolean(),
  trendExhausting: z.boolean(),
  overextended: z.boolean(),
  wideSLRatio: z.boolean(),
  pathBlocked: z.boolean(),
}, scoreSetup);

registerTool("K3_PreEntryChecklist", "Binary pass/fail gate — ANY blocking failure = NO TRADE", {
  dataFresh: z.boolean(),
  dataIntegral: z.boolean(),
  accountHealthy: z.boolean(),
  noAbnormalVol: z.boolean(),
  noNews: z.boolean(),
  inSession: z.boolean(),
  drawdownOk: z.boolean(),
  consecutiveLossesOk: z.boolean(),
  trendClear: z.boolean(),
  zoneValid: z.boolean(),
  patternConfirmed: z.boolean(),
  candleClosed: z.boolean(),
  locationCorrect: z.boolean(),
  volumeOk: z.boolean(),
  rrValid: z.boolean(),
  exposureOk: z.boolean(),
  correlationOk: z.boolean(),
  spreadOk: z.boolean(),
  scoreAboveThreshold: z.boolean(),
  noConflicts: z.boolean(),
  rangeNotExhausted: z.boolean(),
}, preEntryChecklist);

registerTool("K4_GenerateTradeNarrative", "Human-readable trade rationale for audit trail", {
  symbol: z.string(),
  direction: z.enum(["long", "short"]),
  entry: z.number(),
  stopLoss: z.number(),
  takeProfit1: z.number(),
  takeProfit2: z.number().optional(),
  score: z.number(),
  bias: z.string(),
  zoneDescription: z.string(),
  entryTrigger: z.string(),
  confluenceDetails: z.array(z.string()),
  volumeNote: z.string(),
  location: z.string(),
  session: z.string(),
  riskNote: z.string(),
  deductions: z.array(z.string()),
}, generateTradeNarrative);

registerTool("K5_SaveEntrySnapshot", "Immutable capture of all tool outputs at entry", {
  setupId: z.string(),
  allToolResults: z.record(z.unknown()),
}, saveEntrySnapshot);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY L — Trade Management
// ───────────────────────────────────────────────────────────────────────────

registerTool("L1_ValidateSetup", "Continuous check: is the setup still valid?", {
  setupId: z.string(),
  direction: z.enum(["long", "short"]),
  entryPrice: z.number(),
  stopLoss: z.number(),
  takeProfit: z.number(),
  currentPrice: z.number(),
  activeZones: z.array(ZoneSchema),
  currentTrend: z.object({ direction: z.string(), maturity: z.string().optional() }),
  entryZoneId: z.string().optional(),
}, validateSetup);

registerTool("L2_ManageBreakeven", "Move SL to breakeven + spread buffer after 1R", {
  entryPrice: z.number(),
  direction: z.enum(["long", "short"]),
  currentPrice: z.number(),
  stopLoss: z.number(),
  spread: z.number(),
  oneR: z.number(),
  symbol: z.string().optional(),
}, manageBreakeven);

registerTool("L3_TrailStopLoss", "Trail SL behind structure (not fixed pips)", {
  direction: z.enum(["long", "short"]),
  currentSL: z.number(),
  currentPrice: z.number(),
  ltfSwingPoints: z.array(z.object({ type: z.string(), price: z.number(), index: z.number(), timestamp: z.string() })),
  atr: z.number(),
  symbol: z.string().optional(),
}, trailStopLoss);

registerTool("L4_ManagePartialClose", "Close portions at TP levels", {
  currentPrice: z.number(),
  direction: z.enum(["long", "short"]),
  tp1: z.number(),
  tp2: z.number(),
  tp3: z.number(),
  positionSize: z.number(),
  partialStrategy: z.enum(["50_50", "33_33_33", "70_30"]),
  tp1Hit: z.boolean().optional(),
  tp2Hit: z.boolean().optional(),
}, managePartialClose);

registerTool("L5_DetectTradeExitSignal", "Detect opposing signals while in a trade", {
  direction: z.enum(["long", "short"]),
  candles: z.array(OHLCSchema),
  currentTrend: z.object({ direction: z.string() }),
  hasBOSAgainst: z.boolean(),
  hasCHoCHAgainst: z.boolean(),
  hasOpposingEngulfing: z.boolean(),
  hasDivergenceAgainst: z.boolean(),
}, detectTradeExitSignal);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY M — Setup proposal / mutation (M8-M9, Phase 0 / Stage 0.3)
//
// NOTE: legacy in-memory state tools M1_StoreStructure / M2_GetActiveStructures
// / M3_UpdateZoneStatus / M4_CreateSetup / M5_InvalidateSetup /
// M6_GetActiveSetups / M7_LogTradeEvent were REMOVED in Stage 0.4a
// (2026-05-17) — they were never reached by the live worker tick path
// and the setup state-of-record lives in Postgres. M8/M9 are the
// supported tool surface for setup creation/mutation going forward.
// ───────────────────────────────────────────────────────────────────────────

// Replaces the envelope-based armedSetups[]/setupMutations[] path with
// direct tool calls. Each invocation runs `runGateChain()` and returns a
// uniform { ok, ... } response so the LLM can revise on rejection.
// Active under ATLAS prompt v3.0 when env AGENT_SETUP_INTERFACE="tools".

registerTool(
  "M8_ProposeSetup",
  "Propose a new armed trade setup. Runs the full gate chain (session lockout, htf_ambiguous, duplicate, RR floor with auto-stretch/deepen, stop-too-tight, entry-too-far, direction-conflict). On accept: inserts the row, publishes the dashboard event, appends lineage. On reject: returns {ok:false, reason, terminal, suggestion} so you can revise (terminal=false) or pivot to M9_MutateSetup an existing one (terminal=true).",
  {
    symbol: z.string().min(1),
    direction: z.enum(["long", "short"]),
    entry: z.number().finite().positive(),
    stopLoss: z.number().finite().positive(),
    takeProfit: z.number().finite().positive(),
    riskRewardR: z.number().finite().positive(),
    rationale: z.string().min(20).max(280).describe("Free-text justification. MUST be ≥20 chars AND ≥3 distinct word-tokens — one-word/dummy strings (test/ok/tbd/...) are rejected at runtime. Cite the zone/level/sweep/imbalance you're trading and the invalidation level for your stop."),
    expiresAt: z.string().datetime(),
    clientSetupId: z.string().min(1).max(40).optional(),
    sizeHint: z.number().finite().positive().optional(),
    premiseVerb: z.string().max(40).optional(),
    confluenceCount: z.number().int().nonnegative().optional(),
    evidenceIds: z.array(z.string()).min(1).describe("Required. ≥1 bundle row id (zone/OB/FVG/swing/sweep/vwap/...). Empty arrays are rejected — every M8 proposal must cite at least the entry zone and the invalidation level."),
    contradictingEvidence: z.string().max(280).optional().describe("REQUIRED to arm (unless REQUIRE_CONTRA_EVIDENCE=false): the strongest factor(s) arguing AGAINST this trade — opposing pool/level, conflicting HTF/MTF, momentum against, unswept liquidity in the path — and why support outweighs it. ≥3 word-tokens. If contradiction ≥ support, do NOT arm."),
    htfAmbiguous: z.boolean().optional().describe("Self-flag: HTF bias is ambiguous. With htfBias+confluenceCount supplied, fires N1 conditional (terminal) only when against-bias + confluence<3."),
    htfBias: z.enum(["long", "short", "neutral"]).optional().describe("Resolved HTF bias direction for the symbol this tick. Enables N1 conditional htf_ambiguous gate (Phase 2.7)."),
    trendMatureLate: z.boolean().optional().describe("Self-flag: trend is late/exhausted. With htfBias supplied, fires N10 conditional (non-terminal) when continuation direction + no freshHtfFvgId."),
    freshHtfFvgId: z.string().min(1).max(64).optional().describe("Evidence id of fresh HTF FVG justifying a late-trend continuation entry. Required to clear N10 when trendMatureLate=true and direction matches htfBias."),
    eventWindowOk: z.boolean().optional().describe("Override session-open lockout window (news days)."),
    overrideHtfAmbiguousReason: z.string().max(280).optional().describe("Justification for proposing through an htf_ambiguous self-flag. Suppresses the P2 block."),
    ltfMssInsideOb: z.boolean().optional(),
    divergenceConfirmed: z.boolean().optional(),
    runId: z.string().optional(),
    analysisId: z.number().int().positive().optional(),
  },
  proposeSetup,
);

registerTool(
  "M9_MutateSetup",
  "Update or cancel an existing armed/triggered setup. Returns {ok:false, reason:'setup_not_mutable', currentStatus} if the setup has already closed/cancelled/expired — closes the silent-fail audit gap. For action='cancel' the lineage records the cancellation with your reason. For action='update' the patch + reason are appended; the L3 trail executor honours trailAnchorTf on the next pass.",
  {
    targetId: z.string().min(1).max(64).describe("DB setup id as string. Get this from the M8_ProposeSetup response or from a recent envelope-mode armed setup."),
    action: z.enum(["update", "cancel"]),
    reason: z.string().min(20).max(280).describe("Free-text justification. MUST be ≥20 chars AND ≥3 distinct word-tokens — single-word reasons (fix/cancel/test) are rejected at runtime. Describe what level/structure invalidated the prior plan and what the patch is meant to achieve."),
    patch: z.object({
      entry: z.number().finite().positive().optional(),
      stopLoss: z.number().finite().positive().optional(),
      takeProfit: z.number().finite().positive().optional(),
      riskRewardR: z.number().finite().positive().optional(),
      expiresAt: z.string().datetime().optional(),
      sizeHint: z.number().finite().positive().optional(),
    }).optional(),
    trailAnchorTf: z.string().optional(),
    runId: z.string().optional(),
  },
  mutateSetup,
);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY N — Multi-Symbol
// ───────────────────────────────────────────────────────────────────────────

registerTool("N1_ScanSymbols", "Quick multi-symbol scan for setup proximity", {
  watchlist: z.array(z.string()),
  trendData: z.record(z.object({ direction: z.string(), nearZone: z.boolean() })),
}, scanSymbols);

registerTool("N2_RankSetupsByQuality", "Compare setups across symbols, pick the best", {
  setups: z.array(z.object({
    setupId: z.string(),
    symbol: z.string(),
    score: z.number(),
    rrRatio: z.number(),
    confluenceCount: z.number(),
  })),
}, (args: any) => rankSetupsByQuality(args.setups));

registerTool("N3_GetCorrelatedAssetBias", "Check master correlated asset direction", {
  symbol: z.string(),
  correlatedAssetBias: z.enum(["bullish", "bearish", "neutral"]),
  tradeDirection: z.enum(["long", "short"]),
}, getCorrelatedAssetBias);

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY O — Post-Trade Learning
// ───────────────────────────────────────────────────────────────────────────

registerTool("O1_LogCompletedTrade", "Full trade journal record with MFE/MAE", {
  setupId: z.string(),
  symbol: z.string().optional(),
  direction: z.string(),
  entryPrice: z.number(),
  exitPrice: z.number(),
  outcome: z.enum(["win", "loss", "breakeven"]),
  entryTime: z.string(),
  exitTime: z.string(),
  holdDuration: z.number(),
  maxFavorableExcursion: z.number(),
  maxAdverseExcursion: z.number(),
  managementActions: z.array(z.string()),
  setupType: z.string(),
  score: z.number(),
}, logCompletedTrade);

registerTool("O2_ReplayLoss", "Automated post-mortem on losing trades", {
  tradeId: z.string(),
  entrySnapshot: z.record(z.unknown()),
  wasScoreMarginal: z.boolean(),
  missedSignals: z.array(z.string()),
}, replayLoss);

registerTool("O3_CalculatePerformanceStats", "Running performance statistics", {}, () => calculatePerformanceStats());

registerTool("O4_AnalyzeSetupEffectiveness", "Which setups/sessions/pairs work", {
  minSampleSize: z.number().optional(),
}, (args: any) => analyzeSetupEffectiveness(args.minSampleSize));

// ───────────────────────────────────────────────────────────────────────────
// OPTIMIZATION TOOLS — Token-efficient bulk operations
// ───────────────────────────────────────────────────────────────────────────

// ── Cache Tools (eliminates re-sending candle arrays) ──

registerTool("X_CacheCandles", "Store candles server-side, get back a short cacheId. Use this FIRST, then pass cacheId to all subsequent tools instead of raw candle arrays. Saves ~60K tokens per pipeline.", {
  symbol: z.string(),
  timeframe: z.string(),
  candles: z.array(OHLCSchema),
  ttlMs: z.number().optional().describe("Cache TTL in ms (default: 5min)"),
}, cacheCandles);

registerTool("X_CacheCandlesBulk", "Cache multiple timeframes at once. Returns a map of timeframe→cacheId.", {
  symbol: z.string(),
  datasets: z.array(z.object({
    timeframe: z.string(),
    candles: z.array(OHLCSchema),
  })),
  ttlMs: z.number().optional(),
}, cacheCandlesBulk);

registerTool("X_ListCache", "List all active cached datasets (for debugging)", {}, listCache);
registerTool("X_ClearCache", "Clear all cached candle data", {}, clearCache);

// ── Output Mode Control ──

registerTool("X_SetOutputMode", "Control output verbosity: 'full' (pretty JSON), 'compact' (minified, nulls stripped), 'summary' (verdict + counts only). Default: compact.", {
  mode: z.enum(["full", "compact", "summary"]),
}, (args: any) => {
  setOutputMode(args.mode);
  return { mode: args.mode, message: `Output mode set to '${args.mode}'` };
});

// ── Session State ──

registerTool("X_ResetSession", "Clear accumulated pipeline state between analysis runs", {}, resetSession);

// ── Bulk Step Tools (run entire pipeline steps in single calls) ──

const bulkConfigSchema = {
  symbol: z.string(),
  entryTimeframe: z.string().optional().describe("Default: 15min"),
  entryCacheId: z.string().optional().describe("cacheId from X_CacheCandles — use this instead of raw candles"),
  entryCandles: z.array(OHLCSchema).optional().describe("Raw candles (if no cacheId)"),
  htfCacheIds: z.record(z.string()).optional().describe("{ '1h': 'c_xxx', '4h': 'c_yyy' }"),
  htfCandleMap: z.record(z.array(OHLCSchema)).optional().describe("Raw HTF candles (if no cacheIds)"),
  accountBalance: z.number().optional(),
  riskPercent: z.number().optional(),
  maxDailyLossPercent: z.number().optional(),
  maxWeeklyLossPercent: z.number().optional(),
  maxConsecutiveLosses: z.number().optional(),
  maxOpenPositions: z.number().optional(),
  pipValue: z.number().optional(),
  currentSpread: z.number().optional(),
  averageSpread: z.number().optional(),
  dailyPnL: z.number().optional(),
  dailyPnLPercent: z.number().optional(),
  weeklyPnLPercent: z.number().optional(),
  existingExposurePercent: z.number().optional(),
  openPositions: z.array(z.object({ symbol: z.string(), direction: z.enum(["long", "short"]), riskAmount: z.number(), riskPercent: z.number() })).optional(),
  recentTrades: z.array(z.object({ outcome: z.enum(["win", "loss"]), timestamp: z.string() })).optional(),
  newsEvents: z.array(z.object({ name: z.string(), time: z.string(), currency: z.string(), impact: z.enum(["high", "medium", "low"]) })).optional(),
};

registerTool("BULK_Step1_DataValidation", "Run A1+A2 (data freshness + integrity) in one call", bulkConfigSchema, bulkDataValidation);
registerTool("BULK_Step2_PreFlight", "Run A3+B1-B4 (account health + circuit breakers) in one call", bulkConfigSchema, bulkPreFlight);
registerTool("BULK_Step3_Foundation", "Run C1+F5+F10 (swing points + ATR + RSI) in one call", bulkConfigSchema, bulkFoundation);
registerTool("BULK_Step4_MarketStructure", "Run C2-C5 (trend + BOS + CHoCH + HTF bias) in one call", bulkConfigSchema, bulkMarketStructure);
registerTool("BULK_Step5_AdvancedStructure", "Run C6-C8+A4+A5 (exhaustion + range + overextension + volatility) in one call", bulkConfigSchema, bulkAdvancedStructure);
registerTool("BULK_Step6_ZoneDetection", "Run D1-D7 (S/R + supply/demand + order blocks + institutional) in one call", bulkConfigSchema, bulkZoneDetection);
registerTool("BULK_Step7_Liquidity", "Run E1-E5 (FVG + pools + sweeps + inducement + stop hunts) in one call", bulkConfigSchema, bulkLiquidity);
registerTool("BULK_Step8_VolumeMomentum", "Run F1-F4+F6-F9 (volume + VWAP + clusters + momentum) in one call", bulkConfigSchema, bulkVolumeMomentum);
registerTool("BULK_Step9_EntrySignals", "Run G1-G6 (engulfing + pin bar + inside bar + doji + break/retest + failed breakout) in one call", bulkConfigSchema, bulkEntrySignals);
registerTool("BULK_Step10_EntryConfirmation", "Run H1-H5 (candle close + recovery + premium/discount + fib + confluence) in one call [GATE]", bulkConfigSchema, bulkEntryConfirmation);
registerTool("BULK_Step11_RiskCalculation", "Run D8+I1-I5 (blockers + SL + TP + RR + position size + exposure) in one call [GATE]", bulkConfigSchema, bulkRiskCalculation);
registerTool("BULK_Step12_ExecutionSafety", "Run J1+J2 (spread monitor + correlation check) in one call [GATE]", bulkConfigSchema, bulkExecutionSafety);
registerTool("BULK_Step13_ScoringVerdict", "Run K1-K3 (conflict resolution + score + checklist) in one call [GATE]", bulkConfigSchema, bulkScoringVerdict);
// BULK_Step14_TradeExecution removed in Stage 0.4a — it depended on the
// in-memory M4_CreateSetup / M7_LogTradeEvent tools which are also gone.
// Setup creation now flows through M8_ProposeSetup (LLM tools-mode) or the
// envelope path (worker writes to Postgres directly).

registerTool("BULK_RunSteps", "Run a custom range of steps (e.g. steps 3-8 for market analysis only)", {
  ...bulkConfigSchema,
  from: z.number().min(1).max(13).describe("First step to run (1-13; step 14 removed in Stage 0.4a)"),
  to: z.number().min(1).max(13).describe("Last step to run (1-13; step 14 removed in Stage 0.4a)"),
}, bulkRunSteps);

// ── Mega-Tools (entire pipeline in ONE call) ──

registerTool("MEGA_RunFullAnalysis", "Run the COMPLETE 14-step pipeline in ONE call. Returns full analysis with verdict. This is the most token-efficient way to run the trading agent. Pass cacheId or raw candles.", {
  ...bulkConfigSchema,
}, (args: any) => runFullAnalysis(args));

registerTool("MEGA_RunMarketScan", "Quick scan: runs steps 1-8 only (validation + structure + zones + liquidity + momentum). No entry/risk/execution. Good for watchlist scanning.", {
  ...bulkConfigSchema,
}, (args: any) => runMarketScan(args));

// ───────────────────────────────────────────────────────────────────────────
// CATEGORY Z — Local Data Access (replaces twelvedata MCP)
//
// All series/quote data lives in our own Postgres + Redis cache, populated
// by the worker's ingest loop using the multi-key TwelveData pool. These
// tools serve OHLC/quotes from the local store so the agent never has to
// hit an external API.
// ───────────────────────────────────────────────────────────────────────────

registerTool(
  "Z1_GetCandles",
  "Fetch OHLC candles from local Postgres for (symbol, timeframe). Returns the last `limit` bars in chronological (oldest→newest) order. This replaces twelvedata `time_series`.",
  {
    symbol: z.string().describe("e.g. EUR/USD, GBP/USD — must already be ingested by the worker"),
    timeframe: TF_ENUM,
    limit: z.number().int().min(1).max(5000).default(200),
  },
  async (args: { symbol: string; timeframe: TfArg; limit?: number }) => {
    const limit = args.limit ?? 200;
    const candles = await pgGetCandles(args.symbol, args.timeframe, limit);
    return {
      symbol: args.symbol,
      timeframe: args.timeframe,
      count: candles.length,
      candles,
    };
  },
);

registerTool(
  "Z2_GetCandleTail",
  "Fetch the latest N candles from the Redis hot tail (sub-millisecond, capped per-stream). Use this for real-time price action; falls back to Postgres only if you need deeper history (use Z1).",
  {
    symbol: z.string(),
    timeframe: TF_ENUM,
    n: z.number().int().min(1).max(500).default(50),
  },
  async (args: { symbol: string; timeframe: TfArg; n?: number }) => {
    const n = args.n ?? 50;
    const candles = await getCandleTail(args.symbol, args.timeframe, n);
    return {
      symbol: args.symbol,
      timeframe: args.timeframe,
      count: candles.length,
      source: "redis",
      candles,
    };
  },
);

registerTool(
  "Z3_GetLatestQuote",
  "Get the most recent close price + timestamp for a symbol/timeframe from local Postgres. Equivalent to twelvedata `quote` / `price`.",
  {
    symbol: z.string(),
    timeframe: TF_ENUM.default("1min"),
  },
  async (args: { symbol: string; timeframe?: TfArg }) => {
    const tf = (args.timeframe ?? "1min") as TfArg;
    const candles = await pgGetCandles(args.symbol, tf, 1);
    if (!candles.length) {
      return { symbol: args.symbol, timeframe: tf, available: false, reason: "no candles ingested yet" };
    }
    const c = candles[0];
    return {
      symbol: args.symbol,
      timeframe: tf,
      available: true,
      price: c.close,
      open: c.open,
      high: c.high,
      low: c.low,
      volume: c.volume,
      timestamp: c.timestamp,
    };
  },
);

registerTool(
  "Z4_GetDataFreshness",
  "Return the timestamp of the latest ingested bar per timeframe for a symbol. Use this to decide whether the local cache is fresh enough for the analysis you're about to run.",
  {
    symbol: z.string(),
    timeframes: z.array(TF_ENUM).default(["1min", "5min", "15min", "1h", "4h", "1day"]),
  },
  async (args: { symbol: string; timeframes?: TfArg[] }) => {
    const tfs = args.timeframes ?? (["1min", "5min", "15min", "1h", "4h", "1day"] as TfArg[]);
    const now = Date.now();
    const rows = await Promise.all(
      tfs.map(async (tf) => {
        const ts = await getLatestCandleTs(args.symbol, tf);
        return {
          timeframe: tf,
          latestTs: ts ? ts.toISOString() : null,
          ageSec: ts ? Math.round((now - ts.getTime()) / 1000) : null,
        };
      }),
    );
    return { symbol: args.symbol, asOf: new Date(now).toISOString(), timeframes: rows };
  },
);

// ───────────────────────────────────────────────────────────────────────────
// Start Server
// ───────────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Trading Agent MCP Server running — 78 granular + 21 optimized tools registered");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
