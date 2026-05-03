/**
 * STEP 5 — Advanced Structure Analysis
 * Tools: C6_DetectTrendExhaustion, C7_DetectRangeExtreme, C8_DetectOverextension,
 *        A4_DetectAbnormalVolatility, A5_CalculateDailyRangeRemaining
 * Gate: NO (warnings only — informs scoring later)
 * 
 * Deeper structural analysis: is the trend exhausting? Are we overextended?
 * Any abnormal volatility? How much daily range fuel remains?
 */

import { detectTrendExhaustion } from "../../tools/structure/detectTrendExhaustion.js";
import { detectRangeExtreme } from "../../tools/structure/detectRangeExtreme.js";
import { detectOverextension } from "../../tools/structure/detectOverextension.js";
import { detectAbnormalVolatility } from "../../tools/data-quality/detectAbnormalVolatility.js";
import { calculateDailyRangeRemaining } from "../../tools/data-quality/calculateDailyRangeRemaining.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep5_AdvancedStructure(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];

  // ── C6: Trend Exhaustion ──  (depends on C1, C2, F10)
  toolsUsed.push("C6_DetectTrendExhaustion");
  const trendDir = state.trend!.trend === "range" ? "bullish" as const : state.trend!.trend;
  const exhaustionResult = detectTrendExhaustion({
    candles: config.entryCandles,
    swingPoints: state.swingPoints!,
    trend: trendDir,
    rsiValues: state.rsiValues,
  });
  state.exhaustion = exhaustionResult;

  // ── C7: Range Extreme ──  (if range detected in C2)
  toolsUsed.push("C7_DetectRangeExtreme");
  const currentPrice = config.entryCandles[config.entryCandles.length - 1].close;
  const rangeBounds = state.trend?.rangeBounds;
  const rangeResult = detectRangeExtreme({
    candles: config.entryCandles,
    rangeHigh: rangeBounds?.high ?? state.majorSwings?.[0]?.price ?? currentPrice * 1.01,
    rangeLow: rangeBounds?.low ?? state.majorSwings?.[1]?.price ?? currentPrice * 0.99,
    currentPrice,
  });
  state.rangeExtreme = rangeResult;

  // ── C8: Overextension ──  (depends on C1, C2, F5)
  toolsUsed.push("C8_DetectOverextension");
  const overextResult = detectOverextension({
    candles: config.entryCandles,
    swingPoints: state.swingPoints!,
    trend: trendDir,
    atr: state.atr!,
    symbol: config.symbol,
    ctx: state.marketContext,
  });
  state.overextension = overextResult;

  // ── A4: Abnormal Volatility ──  (depends on F5 ATR)
  toolsUsed.push("A4_DetectAbnormalVolatility");
  const abnormalVolResult = detectAbnormalVolatility({
    candles: config.entryCandles,
    symbol: config.symbol,
    timeframe: config.entryTimeframe,
    atr: state.atr!,
    ctx: state.marketContext,
  });
  state.abnormalVolatility = abnormalVolResult;

  // ── A5: Daily Range Remaining ──
  toolsUsed.push("A5_CalculateDailyRangeRemaining");
  const adrResult = calculateDailyRangeRemaining({
    symbol: config.symbol,
    todayHigh: config.todayHigh ?? currentPrice,
    todayLow: config.todayLow ?? currentPrice,
    adrPeriod: 20,
    dailyRanges: config.dailyRanges,
  });
  state.dailyRangeRemaining = adrResult;

  return {
    status: "passed",
    toolsUsed,
    results: {
      exhaustion: exhaustionResult,
      rangeExtreme: rangeResult,
      overextension: overextResult,
      abnormalVolatility: abnormalVolResult,
      dailyRangeRemaining: adrResult,
    },
    duration: Date.now() - start,
  };
}
