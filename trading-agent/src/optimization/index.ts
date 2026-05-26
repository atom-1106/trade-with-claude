/**
 * Optimization Module — Public API
 * 
 * Exports all optimization tools for registration in the MCP server.
 */

// ── Candle Cache ──
export {
  cacheCandles,
  cacheCandlesBulk,
  getCachedCandles,
  resolveCandles,
  listCache,
  clearCache,
} from "./candleCache.js";

// ── Output Formatting ──
export {
  formatResult,
  setOutputMode,
  getOutputMode,
  stepSummary,
  pipelineSummary,
  type OutputMode,
} from "./compactOutput.js";

// ── Bulk Step Tools ──
export {
  resetSession,
  getSessionState,
  bulkDataValidation,
  bulkPreFlight,
  bulkFoundation,
  bulkMarketStructure,
  bulkAdvancedStructure,
  bulkZoneDetection,
  bulkLiquidity,
  bulkVolumeMomentum,
  bulkEntrySignals,
  bulkEntryConfirmation,
  bulkRiskCalculation,
  bulkExecutionSafety,
  bulkScoringVerdict,
  // bulkTradeExecution removed in Stage 0.4a — see bulkTools.ts.
  bulkRunSteps,
} from "./bulkTools.js";

// ── Pipeline Mega-Tool ──
export { runFullAnalysis, runMarketScan } from "./megaTool.js";

// ── Profiles, Tool Windows, Window Resolver, Tiered Fetch, Freshness Decay ──
export * from "./profiles.js";
export * from "./toolWindows.js";
export * from "./windowResolver.js";
export * from "./tieredFetch.js";
export * from "./freshnessDecay.js";
