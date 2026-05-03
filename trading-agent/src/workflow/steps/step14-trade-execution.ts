/**
 * STEP 14 — Trade Execution (Post-Verdict)
 * Tools: K4_GenerateTradeNarrative, K5_SaveEntrySnapshot,
 *        M4_CreateSetup, M7_LogTradeEvent, N3_GetCorrelatedAssetBias
 * Gate: NO (execution phase — only runs if K3 passed)
 * 
 * Generates the human-readable trade narrative, saves an immutable
 * snapshot of all analysis, creates the setup record, and logs the event.
 */

import { generateTradeNarrative } from "../../tools/scoring/generateTradeNarrative.js";
import { saveEntrySnapshot } from "../../tools/scoring/saveEntrySnapshot.js";
import {
  createSetup,
  logTradeEvent,
} from "../../tools/state/index.js";
import { getCorrelatedAssetBias } from "../../tools/multi-symbol/index.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep14_TradeExecution(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const direction = state.proposedDirection ?? "long";
  const entry = state.entryPrice ?? config.entryCandles[config.entryCandles.length - 1].close;

  // ── N3: Correlated Asset Bias (optional enrichment) ──
  toolsUsed.push("N3_GetCorrelatedAssetBias");
  const corrResult = getCorrelatedAssetBias({
    symbol: config.symbol,
    correlatedAssetBias: config.correlatedAssetBias ?? "neutral",
    tradeDirection: direction,
  });

  // ── K4: Generate Trade Narrative ──
  toolsUsed.push("K4_GenerateTradeNarrative");
  const sl = state.slPlacement?.[state.slPlacement.recommended]?.price ?? entry * (direction === "long" ? 0.99 : 1.01);
  const tp1 = state.tpTargets?.tp1?.price ?? entry * (direction === "long" ? 1.02 : 0.98);
  const tp2 = state.tpTargets?.tp2?.price;

  const narrativeResult = generateTradeNarrative({
    symbol: config.symbol,
    direction,
    entry,
    stopLoss: sl,
    takeProfit1: tp1,
    takeProfit2: tp2,
    score: state.setupScore?.score ?? 0,
    bias: state.conflictResolution?.resolvedDirection ?? direction,
    zoneDescription: `${(state.allZones ?? []).length} zones detected (${(state.supportResistanceZones ?? []).length} S/R, ${(state.supplyDemandZones ?? []).length} S/D, ${(state.orderBlocks ?? []).length} OBs)`,
    entryTrigger: state.bestEntrySignal?.name ?? "manual",
    confluenceDetails: [
      `Trend: ${state.trend?.trend} (${state.trend?.maturity})`,
      `HTF Bias: ${state.htfBias?.htfBias ?? "N/A"}`,
      `Confluence: ${state.confluence?.confluenceCount ?? 0} factors`,
      `Volume: ${state.volumeAnalysis?.volumeStatus ?? "N/A"}`,
      `RSI: ${state.rsiCurrent?.toFixed(1) ?? "N/A"}`,
      `Correlation: ${corrResult.alignsWithTrade ? "aligned" : "divergent"}`,
    ],
    volumeNote: state.volumeAnalysis?.climax ? "Volume climax detected" : "Normal volume",
    location: state.premiumDiscount?.location ?? "unknown",
    session: state.sessionResult?.sessionQuality ?? "unknown",
    riskNote: `SL: ${sl.toFixed(5)}, TP1: ${tp1.toFixed(5)}, RR: ${(state.riskReward?.adjustedRR ?? state.riskReward?.rawRR ?? 0).toFixed(2)}`,
    deductions: state.setupScore?.breakdown?.deductions ?? [],
  });
  state.tradeNarrative = narrativeResult;

  // ── K5: Save Entry Snapshot ──
  toolsUsed.push("K5_SaveEntrySnapshot");
  const snapshotResult = saveEntrySnapshot({
    setupId: `${config.symbol}_${Date.now()}`,
    allToolResults: { ...state },
  });
  state.entrySnapshot = snapshotResult;

  // ── M4: Create Setup Record ──
  toolsUsed.push("M4_CreateSetup");
  const setupResult = createSetup({
    setupData: {
      symbol: config.symbol,
      direction,
      entry,
      stopLoss: sl,
      takeProfit1: tp1,
      takeProfit2: tp2,
      score: state.setupScore?.score,
      narrative: narrativeResult.narrative,
      snapshotId: snapshotResult.snapshotId,
      timestamp: new Date().toISOString(),
    },
  });
  state.setupRecord = setupResult;

  // ── M7: Log Trade Event ──
  toolsUsed.push("M7_LogTradeEvent");
  const eventResult = logTradeEvent({
    event: "SETUP_CREATED",
    setupId: setupResult.setupId,
    data: {
      symbol: config.symbol,
      direction,
      entry,
      score: state.setupScore?.score,
      verdict: state.finalVerdict,
    },
  });
  state.tradeEvent = eventResult;

  return {
    status: "passed",
    toolsUsed,
    results: {
      narrative: narrativeResult,
      snapshot: snapshotResult,
      setup: setupResult,
      event: eventResult,
      correlatedBias: corrResult,
    },
    duration: Date.now() - start,
  };
}
