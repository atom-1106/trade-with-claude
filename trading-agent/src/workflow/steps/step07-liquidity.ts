/**
 * STEP 7 — Liquidity Analysis
 * Tools: E1_DetectFVG, E2_DetectLiquidityPools, E3_DetectLiquiditySweep,
 *        E4_DetectInducement, E5_DetectStopHuntPattern
 * Gate: NO (informs entry timing and SL placement)
 * 
 * Maps all imbalances (FVGs), liquidity pools (equal highs/lows),
 * sweep events, inducement traps, and stop hunt patterns.
 */

import { detectFVG } from "../../tools/imbalance/detectFVG.js";
import { detectLiquidityPools } from "../../tools/imbalance/detectLiquidityPools.js";
import { detectLiquiditySweep } from "../../tools/imbalance/detectLiquiditySweep.js";
import { detectInducement } from "../../tools/imbalance/detectInducement.js";
import { detectStopHuntPattern } from "../../tools/imbalance/detectStopHuntPattern.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep7_Liquidity(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const currentPrice = config.entryCandles[config.entryCandles.length - 1].close;

  // ── E1: Detect FVGs (Fair Value Gaps) ──
  toolsUsed.push("E1_DetectFVG");
  const fvgResult = detectFVG({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
    ctx: state.marketContext,
  });
  state.fvgs = fvgResult.fvgs ?? [fvgResult];

  // ── E2: Detect Liquidity Pools ──  (depends on C1 swings)
  toolsUsed.push("E2_DetectLiquidityPools");
  const poolsResult = detectLiquidityPools({
    candles: config.entryCandles,
    swingPoints: state.swingPoints!,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
    currentPrice,
    ctx: state.marketContext,
  });
  state.liquidityPools = poolsResult.pools ?? [poolsResult];

  // ── E3: Detect Liquidity Sweeps ──  (depends on E2 pools)
  toolsUsed.push("E3_DetectLiquiditySweep");
  const sweepResult = detectLiquiditySweep({
    candles: config.entryCandles,
    liquidityPools: state.liquidityPools!,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
  });
  state.liquiditySweeps = sweepResult.sweeps ?? [sweepResult];

  // ── E4: Detect Inducement ──  (depends on C1, C2, D1/D2/D3)
  toolsUsed.push("E4_DetectInducement");
  const inducementResult = detectInducement({
    candles: config.entryCandles,
    swingPoints: state.swingPoints!,
    currentTrend: state.trend!.trend === "range" ? "bullish" as const : state.trend!.trend,
    symbol: config.symbol,
    nearbyZones: state.allZones?.slice(0, 5) ?? [],
    ctx: state.marketContext,
  });
  state.inducements = inducementResult.inducements ?? [inducementResult];

  // ── E5: Detect Stop Hunt Pattern ──  (depends on E2 pools)
  toolsUsed.push("E5_DetectStopHuntPattern");
  const stopHuntResult = detectStopHuntPattern({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    symbol: config.symbol,
    liquidityPools: state.liquidityPools!,
    sessionOpenPrice: config.sessionOpenPrice,
    ctx: state.marketContext,
  });
  state.stopHunts = stopHuntResult.patterns ?? [stopHuntResult];

  return {
    status: "passed",
    toolsUsed,
    results: {
      fvgs: fvgResult,
      liquidityPools: poolsResult,
      liquiditySweeps: sweepResult,
      inducements: inducementResult,
      stopHunts: stopHuntResult,
    },
    duration: Date.now() - start,
  };
}
