/**
 * Tiered Fetch — Only fetches full candles if gates pass
 *
 * 1. Run gate checks (B1-B4) with just metadata (no candles)
 * 2. If all pass, fetch full candles and run analysis
 * 3. If any fail, abort early (save tokens)
 */

import { executeStep2_PreFlight } from "../workflow/steps/index.js";
import type { PipelineConfig, PipelineState } from "../workflow/types.js";

export interface GateCheckResult {
  passed: boolean;
  failedStep?: string;
  reason?: string;
}

/**
 * Run gate checks with minimal config (no candles)
 */
export function runGateChecks(config: Partial<PipelineConfig>, state: PipelineState): GateCheckResult {
  // Only run Step 2 (Pre-Flight) — B1-B4
  try {
    const result = executeStep2_PreFlight(config as PipelineConfig, state);
    if (result.status === "passed" && (!result.gateResult || result.gateResult.passed)) {
      return { passed: true };
    }
    return { passed: false, failedStep: "PreFlight", reason: result.gateResult?.reason || "Unknown" };
  } catch (e: any) {
    return { passed: false, failedStep: "PreFlight", reason: e.message };
  }
}
