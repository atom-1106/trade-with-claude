/**
 * STEP 4 — Market Structure
 * Tools: C2_DetectTrend, C3_DetectBOS, C4_DetectCHoCH, C5_GetHTFBias
 * Gate: NO (but trend direction drives all subsequent decisions)
 * 
 * Reads the swing skeleton from Step 3 and determines:
 * trend direction, structural breaks, reversals, and HTF alignment.
 */

import { detectTrend } from "../../tools/structure/detectTrend.js";
import { detectBOS } from "../../tools/structure/detectBOS.js";
import { detectCHoCH } from "../../tools/structure/detectCHoCH.js";
import { getHTFBias } from "../../tools/structure/getHTFBias.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep4_MarketStructure(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];

  // ── C2: Detect Trend ──  (depends on C1 swing points)
  toolsUsed.push("C2_DetectTrend");
  const trendResult = detectTrend({
    swingPoints: state.swingPoints!,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
  });
  state.trend = trendResult;

  // ── C3: Detect BOS ──  (depends on C1 swings + C2 trend)
  toolsUsed.push("C3_DetectBOS");
  const trendForStructure = trendResult.trend === "range" ? "bullish" as const : trendResult.trend;
  const bosResult = detectBOS({
    swingPoints: state.swingPoints!,
    candles: config.entryCandles,
    currentTrend: trendForStructure,
    symbol: config.symbol,
    ctx: state.marketContext,
  });
  state.bos = bosResult;

  // ── C4: Detect CHoCH ──  (depends on C1 swings + C2 trend)
  toolsUsed.push("C4_DetectCHoCH");
  const chochResult = detectCHoCH({
    swingPoints: state.swingPoints!,
    candles: config.entryCandles,
    currentTrend: trendForStructure,
  });
  state.choch = chochResult;

  // ── C5: Get HTF Bias ──  (uses 4H + 1H candles)
  toolsUsed.push("C5_GetHTFBias");
  const h4Candles = config.htfCandleMap["4h"] ?? config.htfCandleMap["4H"] ?? [];
  const h1Candles = config.htfCandleMap["1h"] ?? config.htfCandleMap["1H"] ?? [];
  const htfBiasResult = getHTFBias({
    h4Candles: h4Candles.length > 0 ? h4Candles : config.entryCandles,
    h1Candles: h1Candles.length > 0 ? h1Candles : config.entryCandles,
    symbol: config.symbol,
  });
  state.htfBias = htfBiasResult;

  // ── Determine proposed direction from structure ──
  if (trendResult.trend === "bullish") {
    state.proposedDirection = "long";
  } else if (trendResult.trend === "bearish") {
    state.proposedDirection = "short";
  }
  // If range, direction will be decided from zone analysis later

  return {
    status: "passed",
    toolsUsed,
    results: {
      trend: trendResult,
      bos: bosResult,
      choch: chochResult,
      htfBias: htfBiasResult,
    },
    duration: Date.now() - start,
  };
}
