/**
 * STEP 16 — Post-Trade Analysis
 * Tools: O1_LogCompletedTrade, O2_ReplayLoss, O3_CalculatePerformanceStats,
 *        O4_AnalyzeSetupEffectiveness, M5_InvalidateSetup
 * Gate: NO (learning phase — runs after trade is closed)
 * 
 * Records the completed trade, runs post-mortem on losses,
 * calculates running statistics, and analyzes setup effectiveness.
 */

import {
  logCompletedTrade,
  replayLoss,
  calculatePerformanceStats,
  analyzeSetupEffectiveness,
} from "../../tools/post-trade/index.js";
import { invalidateSetup } from "../../tools/state/index.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export interface PostTradeInput {
  setupId: string;
  exitPrice: number;
  exitTime: string;
  outcome: "win" | "loss" | "breakeven";
  holdDuration: number;         // seconds
  maxFavorableExcursion: number;  // pips
  maxAdverseExcursion: number;    // pips
  managementActions: string[];    // e.g. ["moved_to_breakeven", "trailed_SL"]
  missedSignals?: string[];
}

export function executeStep16_PostTrade(
  config: PipelineConfig,
  state: PipelineState,
  postInput: PostTradeInput
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const direction = state.proposedDirection ?? "long";
  const entry = state.entryPrice ?? config.entryCandles[config.entryCandles.length - 1].close;

  // ── O1: Log Completed Trade ──
  toolsUsed.push("O1_LogCompletedTrade");
  const logResult = logCompletedTrade({
    setupId: postInput.setupId,
    symbol: config.symbol,
    direction,
    entryPrice: entry,
    exitPrice: postInput.exitPrice,
    outcome: postInput.outcome,
    entryTime: state.entrySnapshot?.timestamp ?? new Date().toISOString(),
    exitTime: postInput.exitTime,
    holdDuration: postInput.holdDuration,
    maxFavorableExcursion: postInput.maxFavorableExcursion,
    maxAdverseExcursion: postInput.maxAdverseExcursion,
    managementActions: postInput.managementActions,
    setupType: state.bestEntrySignal?.name ?? "manual",
    score: state.setupScore?.score ?? 0,
  });

  // ── O2: Replay Loss (only for losing trades) ──
  let replayResult = null;
  if (postInput.outcome === "loss") {
    toolsUsed.push("O2_ReplayLoss");
    replayResult = replayLoss({
      tradeId: logResult.tradeId ?? postInput.setupId,
      entrySnapshot: state.entrySnapshot ?? {},
      wasScoreMarginal: (state.setupScore?.score ?? 10) < 8,
      missedSignals: postInput.missedSignals ?? [],
    });
  }

  // ── O3: Performance Stats ──
  toolsUsed.push("O3_CalculatePerformanceStats");
  const statsResult = calculatePerformanceStats();

  // ── O4: Setup Effectiveness ──
  toolsUsed.push("O4_AnalyzeSetupEffectiveness");
  const effectivenessResult = analyzeSetupEffectiveness();

  // ── M5: Invalidate Setup (mark as completed) ──
  toolsUsed.push("M5_InvalidateSetup");
  invalidateSetup({
    setupId: postInput.setupId,
    reason: `Trade closed: ${postInput.outcome} at ${postInput.exitPrice}`,
  });

  return {
    status: "passed",
    toolsUsed,
    results: {
      tradeLog: logResult,
      lossReplay: replayResult,
      performanceStats: statsResult,
      setupEffectiveness: effectivenessResult,
      outcome: postInput.outcome,
    },
    duration: Date.now() - start,
  };
}
