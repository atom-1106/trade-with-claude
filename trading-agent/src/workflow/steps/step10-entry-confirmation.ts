/**
 * STEP 10 — Entry Confirmation (Hard Gates)
 * Tools: H1_WaitForCandleClose, H2_DetectRecoveryCandle,
 *        H3_CalculatePremiumDiscount, H4_CalculateFibonacciLevels,
 *        H5_FindConfluence
 * Gate: YES — H3 location must be correct (never buy premium, never sell discount)
 * 
 * Validates entry conditions: candle closure, recovery strength,
 * correct market location, Fibonacci OTE, and multi-factor confluence.
 */

import { waitForCandleClose } from "../../tools/entry-confirm/waitForCandleClose.js";
import { detectRecoveryCandle } from "../../tools/entry-confirm/detectRecoveryCandle.js";
import { calculatePremiumDiscount } from "../../tools/entry-confirm/calculatePremiumDiscount.js";
import { calculateFibonacciLevels } from "../../tools/entry-confirm/calculateFibonacciLevels.js";
import { findConfluence } from "../../tools/entry-confirm/findConfluence.js";
import { classifyEntryAgainstHTF } from "../htfContext.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep10_EntryConfirmation(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const errors: string[] = [];
  const candles = config.entryCandles;
  const currentPrice = candles[candles.length - 1].close;
  const lastCandle = candles[candles.length - 1];
  const prevCandle = candles[candles.length - 2];
  const now = new Date().toISOString();

  // ── H1: Wait For Candle Close ──
  toolsUsed.push("H1_WaitForCandleClose");
  const candleCloseResult = waitForCandleClose({
    symbol: config.symbol,
    timeframe: config.entryTimeframe,
    signalCandleIndex: candles.length - 1,
    currentTime: now,
    candleOpenTime: lastCandle.timestamp,
  });
  state.candleCloseResult = candleCloseResult;
  state.candleClosed = candleCloseResult.candleClosed !== false;

  // ── H2: Recovery Candle ──  (if there was a liquidity sweep)
  toolsUsed.push("H2_DetectRecoveryCandle");
  const hasSweep = (state.liquiditySweeps ?? []).some(s => s.swept || s.detected);
  const recoveryResult = detectRecoveryCandle({
    sweepCandle: prevCandle,
    nextCandle: lastCandle,
    sweepDirection: state.proposedDirection === "long" ? "bullish_sweep" : "bearish_sweep",
    avgBodySize: state.atr ? state.atr * 0.5 : undefined,
  });
  state.recoveryCandle = recoveryResult;

  // ── H3: Premium/Discount ── HARD RULE
  toolsUsed.push("H3_CalculatePremiumDiscount");
  const swingHigh = state.trend?.lastSwingHigh?.price
    ?? state.majorSwings?.[0]?.price
    ?? currentPrice * 1.01;
  const swingLow = state.trend?.lastSwingLow?.price
    ?? state.majorSwings?.[1]?.price
    ?? currentPrice * 0.99;
  const pdResult = calculatePremiumDiscount({
    swingHigh,
    swingLow,
    currentPrice,
  });
  state.premiumDiscount = pdResult;

  // HARD GATE: Long must be in discount, Short must be in premium
  const locationCorrect =
    (state.proposedDirection === "long" && pdResult.position !== "premium") ||
    (state.proposedDirection === "short" && pdResult.position !== "discount") ||
    !state.proposedDirection;

  // ── H4: Fibonacci Levels ──
  toolsUsed.push("H4_CalculateFibonacciLevels");
  const fibResult = calculateFibonacciLevels({
    swingHigh,
    swingLow,
    direction: "retracement",
    currentPrice,
  });
  state.fibLevels = fibResult;

  // ── H5: Find Confluence ──
  toolsUsed.push("H5_FindConfluence");
  const confluenceFactors: Array<{ type: string; exactLevel: number; direction?: "bullish" | "bearish" | "neutral"; weight: number }> = [];

  // Add S/R zones near current price
  for (const zone of (state.supportResistanceZones ?? []).slice(0, 3)) {
    confluenceFactors.push({
      type: "support_resistance",
      exactLevel: zone.mid ?? zone.high ?? zone.price ?? currentPrice,
      weight: 2,
    });
  }
  // Add institutional levels
  for (const level of (state.institutionalLevels ?? []).slice(0, 3)) {
    confluenceFactors.push({
      type: "institutional_level",
      exactLevel: level.price ?? level.level ?? currentPrice,
      weight: 1.5,
    });
  }
  // Add Fibonacci OTE zone
  if (fibResult.levels) {
    confluenceFactors.push({
      type: "fibonacci_ote",
      exactLevel: fibResult.levels?.["0.618"] ?? fibResult.oteZone?.high ?? currentPrice,
      weight: 2,
    });
  }
  // Add VWAP
  if (state.vwap?.vwap) {
    confluenceFactors.push({
      type: "vwap",
      exactLevel: state.vwap.vwap,
      weight: 1,
    });
  }

  // Add HTF bias as a confluence factor (Step 0 / Step 4 result).
  // Aligned HTF → +1.5 weight at currentPrice. Conflicting → -1 (will lower grade).
  if (config.htfContext) {
    const dir = state.proposedDirection;
    const bias = config.htfContext.bias;
    if (dir && bias !== "neutral") {
      const aligned = (dir === "long" && bias === "bullish") || (dir === "short" && bias === "bearish");
      confluenceFactors.push({
        type: aligned ? "htf_aligned" : "htf_conflict",
        exactLevel: currentPrice,
        direction: bias,
        weight: aligned ? 1.5 : -1,
      });
    }
  }

  const confluenceResult = findConfluence({
    currentPrice,
    factors: confluenceFactors.length > 0 ? confluenceFactors : [{ type: "none", exactLevel: currentPrice, weight: 0 }],
    ctx: state.marketContext,
  });
  state.confluence = confluenceResult;

  // ── Top-Down HTF Gate (balanced variant) ──
  // If config.htfContext is provided, enforce HTF alignment with a single
  // documented exception: HTF exhaustion + LTF CHoCH ⇒ tradeClass="reversal".
  let htfGatePassed = true;
  let htfReason = "no htf context";
  if (config.htfContext) {
    const ltfChoch = state.choch?.detected === true;
    const cls = classifyEntryAgainstHTF({
      htfContext: config.htfContext,
      proposedDirection: state.proposedDirection,
      ltfChoch,
    });
    state.htfAlignment = { aligned: cls.aligned, reason: cls.reason };
    if (cls.tradeClass === "blocked") {
      htfGatePassed = false;
      errors.push(`HTF_CONFLICT: ${cls.reason}`);
    } else {
      state.tradeClass = cls.tradeClass;
    }
    htfReason = cls.reason;
  } else {
    // Fallback: keep behaviour backwards-compatible — no enforcement.
    state.tradeClass = "continuation";
  }

  // ── Gate Check ──
  if (!locationCorrect) {
    errors.push(`Wrong location: ${state.proposedDirection} in ${pdResult.position} zone`);
  }

  const gatePassed = locationCorrect && htfGatePassed;

  return {
    status: gatePassed ? "passed" : "gate_blocked",
    toolsUsed,
    results: {
      candleClose: candleCloseResult,
      recoveryCandle: recoveryResult,
      premiumDiscount: pdResult,
      fibonacci: fibResult,
      confluence: confluenceResult,
      locationCorrect,
      htfGatePassed,
      htfReason,
      tradeClass: state.tradeClass,
    },
    duration: Date.now() - start,
    gateResult: { passed: gatePassed, reason: gatePassed ? undefined : errors.join("; ") },
    errors: errors.length > 0 ? errors : undefined,
  };
}
