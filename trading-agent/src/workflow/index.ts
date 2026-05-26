/**
 * Trading Agent Workflow — Main Entry Point
 * 
 * Exports the complete workflow system:
 * - runPipeline(): Execute the full 15-step analysis pipeline
 * - runSingleStep(): Execute one step at a time (interactive mode)
 * - getAllSteps(): Get the step registry (for display/inspection)
 * - executeStep15_TradeManagement(): Run trade management loop
 * 
 * Usage:
 * ```ts
 * import { runPipeline } from "./workflow/index.js";
 * 
 * const result = runPipeline({
 *   symbol: "EUR/USD",
 *   entryTimeframe: "15min",
 *   htfTimeframes: ["1h", "4h"],
 *   candleCount: 50,
 *   accountBalance: 10000,
 *   riskPercent: 1.0,
 *   // ... other config
 *   entryCandles: candles15m,
 *   htfCandleMap: { "1h": candles1h, "4h": candles4h },
 * });
 * 
 * if (result.finalVerdict === "TRADE") {
 *   console.log(result.summary.narrative);
 * }
 * ```
 */

export { runPipeline, runSingleStep, getStepInfo, getAllSteps, PIPELINE_STEPS } from "./orchestrator.js";
export { executeStep0_MultiSymbolScan } from "./steps/step00-multi-symbol-scan.js";
// Phase 0 / Stage 0.4a (2026-05-17): step15/step16 deleted (the in-memory
// trade-management + post-trade flow was superseded by the deterministic
// outcomeJob + postmortemJob pipeline). Exports removed to unblock tsc.
export type {
  PipelineConfig,
  PipelineState,
  PipelineResult,
  PipelineSummary,
  StepResult,
  StepDefinition,
  StepStatus,
  Timeframe,
  OpenPosition,
  RecentTrade,
  NewsEvent,
} from "./types.js";
export type { MultiSymbolScanInput } from "./steps/step00-multi-symbol-scan.js";
