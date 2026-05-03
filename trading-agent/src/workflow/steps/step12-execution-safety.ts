/**
 * STEP 12 — Execution Safety
 * Tools: J1_MonitorSpread, J2_CheckCorrelation
 * Gate: YES — spread > 15% of SL = BLOCK
 * 
 * Final safety checks before the scoring verdict:
 * spread must be acceptable, correlation exposure must be safe.
 */

import { monitorSpread } from "../../tools/execution/monitorSpread.js";
import { checkCorrelation } from "../../tools/execution/checkCorrelation.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep12_ExecutionSafety(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const errors: string[] = [];

  // ── J1: Monitor Spread ──
  toolsUsed.push("J1_MonitorSpread");
  const slPips = state.slPlacement?.[state.slPlacement.recommended]?.distancePips ?? 20;
  const spreadResult = monitorSpread({
    symbol: config.symbol,
    currentSpread: config.currentSpread,
    averageSpread: config.averageSpread,
    slDistance: slPips,
  });
  state.spreadResult = spreadResult;
  state.spreadOk = spreadResult.acceptable !== false;

  // ── J2: Check Correlation ──
  toolsUsed.push("J2_CheckCorrelation");
  const correlationResult = checkCorrelation({
    openPositions: config.openPositions.map(p => ({
      symbol: p.symbol,
      direction: p.direction,
    })),
    proposedTrade: {
      symbol: config.symbol,
      direction: state.proposedDirection ?? "long",
    },
  });
  state.correlationResult = correlationResult;
  state.correlationOk = correlationResult.canTrade !== false;

  // ── Gate Check ──
  if (!state.spreadOk) errors.push(`Spread too wide: ${config.currentSpread} pips (${spreadResult.spreadToSLRatio?.toFixed(1)}% of SL)`);
  if (!state.correlationOk) errors.push(`High correlation risk: ${correlationResult.correlatedPositions?.map((p: any) => p.existingSymbol).join(", ")}`);

  const gatePassed = state.spreadOk && state.correlationOk;

  return {
    status: gatePassed ? "passed" : "gate_blocked",
    toolsUsed,
    results: {
      spread: spreadResult,
      correlation: correlationResult,
    },
    duration: Date.now() - start,
    gateResult: { passed: gatePassed, reason: gatePassed ? undefined : errors.join("; ") },
    errors: errors.length > 0 ? errors : undefined,
  };
}
