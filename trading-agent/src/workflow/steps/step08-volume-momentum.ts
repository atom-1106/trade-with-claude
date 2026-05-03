/**
 * STEP 8 — Volume & Momentum
 * Tools: F1_AnalyzeVolume, F2_DetectVolumeDivergence, F3_CalculateVWAP,
 *        F4_DetectVolumeClusters, F6_DetectVolatilityRegime, F7_DetectGap,
 *        F8_DetectRSIDivergence, F9_DetectMomentumShift
 * Gate: NO (feeds into scoring and entry confirmation)
 * 
 * Comprehensive volume and momentum analysis. Detects climaxes,
 * divergences, VWAP levels, volume profiles, volatility regime,
 * gaps, RSI divergence, and momentum shifts.
 */

import { analyzeVolume } from "../../tools/momentum/analyzeVolume.js";
import { detectVolumeDivergence } from "../../tools/momentum/detectVolumeDivergence.js";
import { calculateVWAP } from "../../tools/momentum/calculateVWAP.js";
import { detectVolumeClusters } from "../../tools/momentum/detectVolumeClusters.js";
import { detectVolatilityRegime } from "../../tools/momentum/detectVolatilityRegime.js";
import { detectGap } from "../../tools/momentum/detectGap.js";
import { detectRSIDivergence } from "../../tools/momentum/detectRSIDivergence.js";
import { detectMomentumShift } from "../../tools/momentum/detectMomentumShift.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep8_VolumeMomentum(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];

  // ── F1: Volume Analysis ──
  toolsUsed.push("F1_AnalyzeVolume");
  const volumeResult = analyzeVolume({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    lookbackAvg: 20,
    ctx: state.marketContext,
  });
  state.volumeAnalysis = volumeResult;

  // ── F2: Volume Divergence ──  (depends on C1 swings)
  toolsUsed.push("F2_DetectVolumeDivergence");
  const volDivResult = detectVolumeDivergence({
    candles: config.entryCandles,
    swingPoints: state.swingPoints!,
    direction: state.proposedDirection === "long" ? "bullish" : "bearish",
  });
  state.volumeDivergence = volDivResult;

  // ── F3: VWAP ──
  toolsUsed.push("F3_CalculateVWAP");
  const vwapResult = calculateVWAP({
    candles: config.entryCandles,
    showBands: true,
  });
  state.vwap = vwapResult;

  // ── F4: Volume Clusters ──
  toolsUsed.push("F4_DetectVolumeClusters");
  const clusterResult = detectVolumeClusters({
    candles: config.entryCandles,
    symbol: config.symbol,
  });
  state.volumeClusters = clusterResult;

  // ── F6: Volatility Regime ──  (depends on F5 ATR)
  toolsUsed.push("F6_DetectVolatilityRegime");
  const regimeResult = detectVolatilityRegime({
    candles: config.entryCandles,
    atr: state.atr!,
  });
  state.volatilityRegime = regimeResult;

  // ── F7: Gap Detection ──
  toolsUsed.push("F7_DetectGap");
  const gapResult = detectGap({
    candles: config.entryCandles,
    symbol: config.symbol,
    timeframe: config.entryTimeframe,
  });
  state.gaps = gapResult;

  // ── F8: RSI Divergence ──  (depends on C1 swings)
  toolsUsed.push("F8_DetectRSIDivergence");
  const rsiDivResult = detectRSIDivergence({
    candles: config.entryCandles,
    swingPoints: state.swingPoints!,
    rsiPeriod: 14,
  });
  state.rsiDivergence = rsiDivResult;

  // ── F9: Momentum Shift ──
  toolsUsed.push("F9_DetectMomentumShift");
  const momentumResult = detectMomentumShift({
    candles: config.entryCandles,
  });
  state.momentumShift = momentumResult;

  return {
    status: "passed",
    toolsUsed,
    results: {
      volume: volumeResult,
      volumeDivergence: volDivResult,
      vwap: vwapResult,
      volumeClusters: clusterResult,
      volatilityRegime: regimeResult,
      gaps: gapResult,
      rsiDivergence: rsiDivResult,
      momentumShift: momentumResult,
    },
    duration: Date.now() - start,
  };
}
