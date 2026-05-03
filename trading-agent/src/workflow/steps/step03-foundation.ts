/**
 * STEP 3 — Foundation Analysis
 * Tools: C1_IdentifySwingPoints, F5_CalculateATR, F10_CalculateRSI
 * Gate: NO (but critical foundation — everything depends on these)
 * 
 * Establishes the skeleton: swing points, ATR for volatility,
 * and RSI for momentum baseline. All downstream steps use these.
 */

import { identifySwingPoints } from "../../tools/structure/identifySwingPoints.js";
import { calculateATR } from "../../tools/momentum/calculateATR.js";
import { calculateRSI } from "../../tools/momentum/calculateRSI.js";
import { getPipSize } from "../../utils.js";
import type { MarketContext, VolatilityRegime } from "../../tools/context/marketContext.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep3_Foundation(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];

  // ── C1: Identify Swing Points ──
  toolsUsed.push("C1_IdentifySwingPoints");
  const swingResult = identifySwingPoints({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    strength: 3,
    classifySwingType: true,
  });
  state.swingPoints = swingResult.swings;
  state.majorSwings = swingResult.majorSwings;
  state.minorSwings = swingResult.minorSwings;

  // ── F5: Calculate ATR ──
  toolsUsed.push("F5_CalculateATR");
  const atrResult = calculateATR({
    candles: config.entryCandles,
    period: 14,
    symbol: config.symbol,
  });
  state.atrResult = atrResult;
  state.atr = atrResult.atr;

  // ── F10: Calculate RSI ──
  toolsUsed.push("F10_CalculateRSI");
  const rsiResult = calculateRSI({
    candles: config.entryCandles,
    period: 14,
  });
  state.rsiResult = rsiResult;
  state.rsiValues = rsiResult.values;
  state.rsiCurrent = rsiResult.rsi;

  // ── Build MarketContext (regime-adaptive parameter source) ──
  // Composed from atrResult to avoid recomputing ATR. Threaded through to
  // all downstream tools that accept `ctx?: MarketContext` so pip-distance
  // thresholds scale with the current volatility regime.
  const volatilityPercentile = atrResult.percentile;
  let regime: VolatilityRegime;
  if (volatilityPercentile <= 25) regime = "squeeze";
  else if (volatilityPercentile >= 75) regime = "expansion";
  else regime = "normal";

  const sessionQuality = state.sessionResult?.sessionQuality ?? "acceptable";
  const marketContext: MarketContext = {
    symbol: config.symbol,
    pipSize: getPipSize(config.symbol),
    atrPips: atrResult.atrPips,
    atr: atrResult.atr,
    volatilityPercentile,
    regime,
    sessionQuality,
  };
  state.marketContext = marketContext;

  return {
    status: "passed",
    toolsUsed,
    results: {
      swingPoints: swingResult,
      atr: atrResult,
      rsi: rsiResult,
      marketContext,
    },
    duration: Date.now() - start,
  };
}
