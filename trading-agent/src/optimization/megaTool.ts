/**
 * Pipeline Mega-Tool
 * 
 * The ultimate token optimizer: ONE tool call runs the entire 14-step
 * analysis pipeline and returns a compact verdict.
 * 
 * Token savings vs 83 individual calls:
 *   - Schema overhead: 83 tools × ~200 tokens each = ~16K → 1 tool = ~400 tokens
 *   - Round-trips: 66 calls × ~500 tokens overhead = ~33K → 1 call = ~500 tokens
 *   - Candle re-sending: 20+ arrays × ~3K = ~60K → 0 (internal)
 *   - Total savings: ~100K+ tokens per pipeline run
 * 
 * Usage:
 *   run_full_analysis({
 *     symbol: "EUR/USD",
 *     entryCacheId: "c_abc123",     // or entryCandles: [...]
 *     htfCacheIds: { "1h": "c_def456", "4h": "c_ghi789" },
 *     accountBalance: 10000,
 *     riskPercent: 1.0
 *   })
 * 
 * Returns: Compact verdict with score, direction, key levels, risk params
 */

import { resolveCandles, getCachedCandles } from "./candleCache.js";
import { formatResult, getOutputMode, pipelineSummary } from "./compactOutput.js";
import { runPipeline } from "../workflow/orchestrator.js";
import { bulkRunSteps } from "./bulkTools.js";
import { runGateChecks } from "./tieredFetch.js";
import type { PipelineConfig } from "../workflow/types.js";

export function runFullAnalysis(args: any): string {
  // ── Tier 1: Gate Checks (no candles needed) ──
  const gateConfig = {
    symbol: args.symbol,
    accountBalance: args.accountBalance ?? 10000,
    dailyPnL: args.dailyPnL ?? 0,
    dailyPnLPercent: args.dailyPnLPercent ?? 0,
    weeklyPnLPercent: args.weeklyPnLPercent ?? 0,
    maxDailyLossPercent: args.maxDailyLossPercent ?? -5.0,
    maxWeeklyLossPercent: args.maxWeeklyLossPercent ?? -10.0,
    maxConsecutiveLosses: args.maxConsecutiveLosses ?? 5,
    maxOpenPositions: args.maxOpenPositions ?? 5,
    openPositions: args.openPositions ?? [],
    recentTrades: args.recentTrades ?? [{ outcome: "win" as const, timestamp: new Date().toISOString() }],
    existingExposurePercent: args.existingExposurePercent ?? 0,
    newsEvents: args.newsEvents ?? [],
    entryTimeframe: args.entryTimeframe ?? "15min",
    entryCandles: [], // not needed for gate checks
  };

  const gateResult = runGateChecks(gateConfig as any, {});
  if (!gateResult.passed) {
    return JSON.stringify({
      aborted: true,
      reason: gateResult.reason ?? "Gate check failed",
      failedStep: gateResult.failedStep,
      verdict: "NO_TRADE",
    });
  }

  // ── Tier 2: Full Analysis ──
  // Resolve candles from cache or raw
  const entryCandles = resolveCandles(args.entryCandles ?? args.entryCacheId);

  const htfCandleMap: Record<string, any[]> = {};
  if (args.htfCandleMap) {
    for (const [tf, data] of Object.entries(args.htfCandleMap)) {
      htfCandleMap[tf] = resolveCandles(data as any);
    }
  } else if (args.htfCacheIds) {
    for (const [tf, cacheId] of Object.entries(args.htfCacheIds)) {
      const cached = getCachedCandles(cacheId as string);
      if (!cached) throw new Error(`HTF cache miss: "${cacheId}" for ${tf}`);
      htfCandleMap[tf] = cached.candles;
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
    recentTrades: args.recentTrades ?? [{ outcome: "win" as const, timestamp: new Date().toISOString() }],
    entryCandles,
    htfCandleMap,
    newsEvents: args.newsEvents ?? [],
    dailyRanges: args.dailyRanges ?? Array(20).fill(0.008),
    todayHigh: args.todayHigh ?? Math.max(...entryCandles.map((c: any) => c.high)),
    todayLow: args.todayLow ?? Math.min(...entryCandles.map((c: any) => c.low)),
    previousDayHigh: args.previousDayHigh ?? Math.max(...entryCandles.map((c: any) => c.high)),
    previousDayLow: args.previousDayLow ?? Math.min(...entryCandles.map((c: any) => c.low)),
    previousDayClose: args.previousDayClose ?? entryCandles[entryCandles.length - 1]?.close,
    previousWeekHigh: args.previousWeekHigh ?? Math.max(...entryCandles.map((c: any) => c.high)),
    previousWeekLow: args.previousWeekLow ?? Math.min(...entryCandles.map((c: any) => c.low)),
    previousMonthHigh: args.previousMonthHigh ?? Math.max(...entryCandles.map((c: any) => c.high)),
    previousMonthLow: args.previousMonthLow ?? Math.min(...entryCandles.map((c: any) => c.low)),
    dailyOpen: args.dailyOpen ?? entryCandles[0]?.open,
    weeklyOpen: args.weeklyOpen ?? entryCandles[0]?.open,
    monthlyOpen: args.monthlyOpen ?? entryCandles[0]?.open,
    sessionOpenPrice: args.sessionOpenPrice ?? entryCandles[entryCandles.length - 1]?.close,
  };

  const result = runPipeline(config);

  // In summary mode, return just the verdict
  if (getOutputMode() === "summary") {
    return formatResult(result, pipelineSummary);
  }

  return formatResult(result);
}

/** Quick market scan — runs only steps 1-8 (no entry/risk/execution) */
export function runMarketScan(args: any): string {
  const entryCandles = resolveCandles(args.entryCandles ?? args.entryCacheId);

  const htfCandleMap: Record<string, any[]> = {};
  if (args.htfCacheIds) {
    for (const [tf, cacheId] of Object.entries(args.htfCacheIds)) {
      const cached = getCachedCandles(cacheId as string);
      if (cached) htfCandleMap[tf] = cached.candles;
    }
  } else if (args.htfCandleMap) {
    for (const [tf, data] of Object.entries(args.htfCandleMap)) {
      htfCandleMap[tf] = resolveCandles(data as any);
    }
  }

  // Import bulk tools to run step range
  return bulkRunSteps({
    ...args,
    entryCandles,
    htfCandleMap,
    from: 1,
    to: 8,
  });
}
