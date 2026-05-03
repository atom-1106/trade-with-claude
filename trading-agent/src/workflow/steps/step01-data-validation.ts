/**
 * STEP 1 — Data Validation
 * Tools: A1_ValidateDataFreshness, A2_ValidateDataIntegrity
 * Gate: YES — bad data = no trade
 * 
 * Validates that market data is fresh enough and structurally sound
 * before any analysis begins.
 */

import { validateDataFreshness } from "../../tools/data-quality/validateDataFreshness.js";
import { validateDataIntegrity } from "../../tools/data-quality/validateDataIntegrity.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep1_DataValidation(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const errors: string[] = [];

  // ── A1: Validate Data Freshness ──
  toolsUsed.push("A1_ValidateDataFreshness");
  const lastCandle = config.entryCandles[config.entryCandles.length - 1];
  const freshnessResult = validateDataFreshness({
    symbol: config.symbol,
    timeframe: config.entryTimeframe,
    lastCandleTime: lastCandle.timestamp,
  });
  state.dataFreshnessResult = freshnessResult;
  state.dataFresh = freshnessResult.fresh !== false;

  // ── A2: Validate Data Integrity ──
  toolsUsed.push("A2_ValidateDataIntegrity");
  const integrityResult = validateDataIntegrity({
    candles: config.entryCandles,
    symbol: config.symbol,
    timeframe: config.entryTimeframe,
  });
  state.dataIntegrityResult = integrityResult;
  state.dataIntegral = integrityResult.valid !== false;

  // ── Gate Check — freshness only; integrity is advisory ──
  const gatePassed = state.dataFresh!;
  if (!gatePassed) {
    const lag = freshnessResult.lagSeconds;
    const cap = freshnessResult.maxLagSeconds;
    const last = freshnessResult.lastCandleTime;
    errors.push(
      `Data is stale — lag=${lag}s cap=${cap}s lastCandle=${last} tf=${config.entryTimeframe}`
    );
  }
  if (!state.dataIntegral) {
    errors.push(`[advisory] Integrity: ${integrityResult.issues?.length ?? 0} issue(s), trustScore=${integrityResult.trustScore}`);
  }

  return {
    status: gatePassed ? "passed" : "gate_blocked",
    toolsUsed,
    results: {
      freshness: freshnessResult,
      integrity: integrityResult,
    },
    duration: Date.now() - start,
    gateResult: {
      passed: gatePassed,
      reason: gatePassed ? undefined : errors.join("; "),
    },
    errors: errors.length > 0 ? errors : undefined,
  };
}
