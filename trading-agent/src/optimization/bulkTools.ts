/**
 * Bulk Step Tools
 * 
 * Instead of 83 individual tool calls, these composite tools run entire
 * pipeline steps in a single MCP call. Each bulk tool:
 *   1. Accepts config with cacheId support (no re-sending candle arrays)
 *   2. Runs all tools in that step internally
 *   3. Returns results in compact format
 *   4. Accumulates state for downstream steps
 * 
 * Token savings: ~80% fewer round-trips (14 calls instead of 66+)
 * 
 * Usage pattern for LLM:
 *   1. cache_candles → cacheId
 *   2. bulk_data_validation({ cacheId, ... })
 *   3. bulk_market_structure({ cacheId, ... })
 *   ... or just: run_full_analysis({ cacheId, ... })
 */

import { resolveCandles, getCachedCandles } from "./candleCache.js";
import { formatResult, getOutputMode } from "./compactOutput.js";
import { getProfile, DEFAULT_PROFILE } from "./profiles.js";

import {
  executeStep1_DataValidation,
  executeStep2_PreFlight,
  executeStep3_Foundation,
  executeStep4_MarketStructure,
  executeStep5_AdvancedStructure,
  executeStep6_ZoneDetection,
  executeStep7_Liquidity,
  executeStep8_VolumeMomentum,
  executeStep9_EntrySignals,
  executeStep10_EntryConfirmation,
  executeStep11_RiskCalculation,
  executeStep12_ExecutionSafety,
  executeStep13_ScoringVerdict,
  executeStep14_TradeExecution,
} from "../workflow/steps/index.js";

import type { PipelineConfig, PipelineState } from "../workflow/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Shared pipeline state — persists across bulk step calls within a session
// ─────────────────────────────────────────────────────────────────────────────

let sessionState: PipelineState = {};
let sessionConfig: PipelineConfig | null = null;

export function resetSession(): { cleared: boolean } {
  sessionState = {};
  sessionConfig = null;
  return { cleared: true };
}

export function getSessionState(): PipelineState {
  return sessionState;
}

/** Build PipelineConfig from args, resolving cacheIds to actual candle arrays */
function buildConfig(args: any): PipelineConfig {
  // Resolve profile for candle window sizing
  const profile = args.profile ? getProfile(args.profile) : getProfile(DEFAULT_PROFILE);

  // Resolve candles — accept either cacheId string or raw array
  let entryCandles = resolveCandles(args.entryCandles ?? args.entryCacheId);

  // Slice to profile's entry candle count
  if (entryCandles.length > profile.entryCandleCount) {
    entryCandles = entryCandles.slice(-profile.entryCandleCount);
  }

  // Resolve HTF candles
  const htfCandleMap: Record<string, any[]> = {};
  if (args.htfCandleMap) {
    for (const [tf, data] of Object.entries(args.htfCandleMap)) {
      let candles = resolveCandles(data as any);
      const htfMax = profile.htfCandleCounts[tf];
      if (htfMax && candles.length > htfMax) candles = candles.slice(-htfMax);
      htfCandleMap[tf] = candles;
    }
  } else if (args.htfCacheIds) {
    for (const [tf, cacheId] of Object.entries(args.htfCacheIds)) {
      const cached = getCachedCandles(cacheId as string);
      if (!cached) throw new Error(`HTF cache miss: "${cacheId}" for ${tf}`);
      let candles = cached.candles;
      const htfMax = profile.htfCandleCounts[tf];
      if (htfMax && candles.length > htfMax) candles = candles.slice(-htfMax);
      htfCandleMap[tf] = candles;
    }
  }

  const config: PipelineConfig = {
    symbol: args.symbol,
    entryTimeframe: args.entryTimeframe ?? "15min",
    htfTimeframes: args.htfTimeframes ?? Object.keys(htfCandleMap),
    candleCount: entryCandles.length,
    accountBalance: args.accountBalance ?? 10000,
    riskPercent: args.riskPercent ?? 1.0,
    maxDailyLossPercent: args.maxDailyLossPercent ?? -5.0,
    maxWeeklyLossPercent: args.maxWeeklyLossPercent ?? -10.0,
    maxConsecutiveLosses: args.maxConsecutiveLosses ?? 5,
    maxOpenPositions: args.maxOpenPositions ?? 5,
    pipValue: args.pipValue ?? 10,
    currentSpread: args.currentSpread ?? 0.5,
    averageSpread: args.averageSpread ?? 0.8,
    dailyPnL: args.dailyPnL ?? 0,
    dailyPnLPercent: args.dailyPnLPercent ?? 0,
    weeklyPnLPercent: args.weeklyPnLPercent ?? 0,
    existingExposurePercent: args.existingExposurePercent ?? 0,
    openPositions: args.openPositions ?? [],
    recentTrades: args.recentTrades ?? [{ outcome: "win", timestamp: new Date().toISOString() }],
    entryCandles,
    htfCandleMap,
    newsEvents: args.newsEvents ?? [],
    dailyRanges: args.dailyRanges ?? Array(20).fill(0.008),
    todayHigh: args.todayHigh,
    todayLow: args.todayLow,
    previousDayHigh: args.previousDayHigh,
    previousDayLow: args.previousDayLow,
    previousDayClose: args.previousDayClose,
    previousWeekHigh: args.previousWeekHigh,
    previousWeekLow: args.previousWeekLow,
    previousMonthHigh: args.previousMonthHigh,
    previousMonthLow: args.previousMonthLow,
    dailyOpen: args.dailyOpen,
    weeklyOpen: args.weeklyOpen,
    monthlyOpen: args.monthlyOpen,
    sessionOpenPrice: args.sessionOpenPrice,
  };

  // Infer price levels from candles if not provided
  if (entryCandles.length > 0) {
    const prices = entryCandles.map((c: any) => c.close);
    const highs = entryCandles.map((c: any) => c.high);
    const lows = entryCandles.map((c: any) => c.low);
    const currentPrice = prices[prices.length - 1];
    
    config.todayHigh ??= Math.max(...highs);
    config.todayLow ??= Math.min(...lows);
    config.previousDayHigh ??= Math.max(...highs.slice(0, -10));
    config.previousDayLow ??= Math.min(...lows.slice(0, -10));
    config.previousDayClose ??= prices[Math.max(0, prices.length - 10)];
    config.previousWeekHigh ??= Math.max(...highs);
    config.previousWeekLow ??= Math.min(...lows);
    config.previousMonthHigh ??= Math.max(...highs);
    config.previousMonthLow ??= Math.min(...lows);
    config.dailyOpen ??= entryCandles[0].open;
    config.weeklyOpen ??= entryCandles[0].open;
    config.monthlyOpen ??= entryCandles[0].open;
    config.sessionOpenPrice ??= currentPrice;
  }

  sessionConfig = config;
  return config;
}

// ─────────────────────────────────────────────────────────────────────────────
// Individual Bulk Steps — each runs all tools in that phase
// ─────────────────────────────────────────────────────────────────────────────

export function bulkDataValidation(args: any) {
  const config = buildConfig(args);
  const result = executeStep1_DataValidation(config, sessionState);
  return formatResult({ step: "DataValidation", ...result });
}

export function bulkPreFlight(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep2_PreFlight(config, sessionState);
  return formatResult({ step: "PreFlight", ...result });
}

export function bulkFoundation(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep3_Foundation(config, sessionState);
  return formatResult({ step: "Foundation", ...result });
}

export function bulkMarketStructure(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep4_MarketStructure(config, sessionState);
  return formatResult({ step: "MarketStructure", ...result });
}

export function bulkAdvancedStructure(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep5_AdvancedStructure(config, sessionState);
  return formatResult({ step: "AdvancedStructure", ...result });
}

export function bulkZoneDetection(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep6_ZoneDetection(config, sessionState);
  return formatResult({ step: "ZoneDetection", ...result });
}

export function bulkLiquidity(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep7_Liquidity(config, sessionState);
  return formatResult({ step: "Liquidity", ...result });
}

export function bulkVolumeMomentum(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep8_VolumeMomentum(config, sessionState);
  return formatResult({ step: "VolumeMomentum", ...result });
}

export function bulkEntrySignals(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep9_EntrySignals(config, sessionState);
  return formatResult({ step: "EntrySignals", ...result });
}

export function bulkEntryConfirmation(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep10_EntryConfirmation(config, sessionState);
  return formatResult({ step: "EntryConfirmation", ...result });
}

export function bulkRiskCalculation(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep11_RiskCalculation(config, sessionState);
  return formatResult({ step: "RiskCalculation", ...result });
}

export function bulkExecutionSafety(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep12_ExecutionSafety(config, sessionState);
  return formatResult({ step: "ExecutionSafety", ...result });
}

export function bulkScoringVerdict(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep13_ScoringVerdict(config, sessionState);
  return formatResult({ step: "ScoringVerdict", ...result });
}

export function bulkTradeExecution(args: any) {
  const config = sessionConfig ?? buildConfig(args);
  const result = executeStep14_TradeExecution(config, sessionState);
  return formatResult({ step: "TradeExecution", ...result });
}

// ─────────────────────────────────────────────────────────────────────────────
// Run custom step range — e.g. steps 3-8 for just market analysis
// ─────────────────────────────────────────────────────────────────────────────

const STEP_MAP: Record<number, (config: PipelineConfig, state: PipelineState) => any> = {
  1: executeStep1_DataValidation,
  2: executeStep2_PreFlight,
  3: executeStep3_Foundation,
  4: executeStep4_MarketStructure,
  5: executeStep5_AdvancedStructure,
  6: executeStep6_ZoneDetection,
  7: executeStep7_Liquidity,
  8: executeStep8_VolumeMomentum,
  9: executeStep9_EntrySignals,
  10: executeStep10_EntryConfirmation,
  11: executeStep11_RiskCalculation,
  12: executeStep12_ExecutionSafety,
  13: executeStep13_ScoringVerdict,
  14: executeStep14_TradeExecution,
};

export function bulkRunSteps(args: { from: number; to: number } & Record<string, any>) {
  const config = sessionConfig ?? buildConfig(args);
  const results: Record<string, any> = {};

  for (let i = args.from; i <= args.to; i++) {
    const fn = STEP_MAP[i];
    if (!fn) continue;
    try {
      const r = fn(config, sessionState);
      results[`step${i}`] = { status: r.status, tools: r.toolsUsed?.length, duration: r.duration };
      if (r.gateResult && !r.gateResult.passed) {
        results[`step${i}`].gateBlocked = r.gateResult.reason;
        break;
      }
    } catch (e: any) {
      results[`step${i}`] = { status: "error", error: e.message };
      break;
    }
  }

  return formatResult({ stepsRun: `${args.from}-${args.to}`, results });
}
