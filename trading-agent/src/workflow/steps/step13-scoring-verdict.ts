/**
 * STEP 13 — Scoring & Verdict (FINAL GATE)
 * Tools: K1_ResolveConflicts, K2_ScoreSetup, K3_PreEntryChecklist
 * Gate: YES — K3 is the FINAL binary pass/fail gate
 * 
 * Resolves signal conflicts, scores the setup 0-10,
 * runs the 21-point pre-entry checklist. Score >= 7 required.
 */

import { resolveConflicts } from "../../tools/scoring/resolveConflicts.js";
import { scoreSetup } from "../../tools/scoring/scoreSetup.js";
import { scoreReversalSetup } from "../../tools/scoring/scoreReversalSetup.js";
import { preEntryChecklist } from "../../tools/scoring/preEntryChecklist.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep13_ScoringVerdict(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];
  const errors: string[] = [];

  // ── K1: Resolve Signal Conflicts ──
  toolsUsed.push("K1_ResolveConflicts");
  const signals: Array<{
    source: string;
    direction: "bullish" | "bearish" | "neutral";
    weight: number;
    confidence: number;
    timeframe: string;
  }> = [];

  // Add trend signal
  if (state.trend) {
    signals.push({
      source: "trend",
      direction: state.trend.trend === "range" ? "neutral" : state.trend.trend,
      weight: 3,
      confidence: state.trend.reliability === "strong" ? 90 : state.trend.reliability === "moderate" ? 70 : 50,
      timeframe: config.entryTimeframe,
    });
  }
  // Add BOS signal
  if (state.bos?.detected) {
    signals.push({
      source: "BOS",
      direction: state.bos.direction,
      weight: 2.5,
      confidence: state.bos.volumeConfirmed ? 85 : 65,
      timeframe: config.entryTimeframe,
    });
  }
  // Add CHoCH signal (contra-trend)
  if (state.choch?.detected) {
    signals.push({
      source: "CHoCH",
      direction: state.choch.direction === "bullish_to_bearish" ? "bearish" : state.choch.direction === "bearish_to_bullish" ? "bullish" : "neutral",
      weight: 3,
      confidence: state.choch.significance === "major" ? 90 : 70,
      timeframe: config.entryTimeframe,
    });
  }
  // Add HTF bias
  if (state.htfBias?.htfBias) {
    signals.push({
      source: "HTF_Bias",
      direction: state.htfBias.htfBias,
      weight: 2,
      confidence: state.htfBias.alignment === "aligned" ? 80 : 50,
      timeframe: "4h",
    });
  }
  // Add momentum
  if (state.momentumShift?.direction) {
    signals.push({
      source: "Momentum",
      direction: state.momentumShift.direction,
      weight: 1.5,
      confidence: Math.abs(state.momentumShift.momentumScore ?? 0),
      timeframe: config.entryTimeframe,
    });
  }
  // Add entry signal
  if (state.bestEntrySignal) {
    const sig = state.bestEntrySignal;
    signals.push({
      source: `Pattern_${sig.name}`,
      direction: sig.result?.direction ?? (state.proposedDirection === "long" ? "bullish" : "bearish"),
      weight: sig.grade === "A" ? 2.5 : sig.grade === "B" ? 1.5 : 1,
      confidence: sig.grade === "A" ? 90 : sig.grade === "B" ? 70 : 50,
      timeframe: config.entryTimeframe,
    });
  }

  // Ensure at least one signal
  if (signals.length === 0) {
    signals.push({ source: "none", direction: "neutral", weight: 0, confidence: 0, timeframe: config.entryTimeframe });
  }

  const conflictResult = resolveConflicts({ signals });
  state.conflictResolution = conflictResult;

  // ── K2: Score Setup (branches on tradeClass) ──
  toolsUsed.push("K2_ScoreSetup");
  const isReversal = state.tradeClass === "reversal";
  const dirIsLong = state.proposedDirection === "long";
  const scoreResult = isReversal
    ? scoreReversalSetup({
        ltfChoch: state.choch?.detected === true,
        htfExhaustion: config.htfContext?.exhaustion === true || state.exhaustion?.exhausted === true,
        liquiditySweep: (state.liquiditySweeps ?? []).some((s: any) => s.swept || s.detected),
        premiumDiscountInverted:
          (dirIsLong && state.premiumDiscount?.position === "discount") ||
          (!dirIsLong && state.premiumDiscount?.position === "premium"),
        patternGrade: state.bestEntrySignal?.grade ?? "C",
        zoneStrength: state.zoneStrengths?.values?.()?.next?.()?.value?.strength ?? 5,
        rrRatio: state.riskReward?.adjustedRR ?? state.riskReward?.rawRR ?? 0,
        volumeConfirmed: state.volumeAnalysis?.climax === true || state.volumeDivergence?.divergence === true,
        sessionQuality: state.sessionResult?.sessionQuality ?? "average",
        divergencePresent: state.rsiDivergence?.divergence === true,
        confluenceCount: state.confluence?.confluenceCount ?? 0,
        noVolume: state.volumeAnalysis?.dryup === true,
        newsNear: state.noNews === false,
        wideSLRatio: false,
        pathBlocked: (state.zoneBlockers?.blockers ?? []).some((b: any) => b.likelyToReverse),
        zoneMitigated: (state.mitigationBlocks ?? []).length > 0,
      })
    : scoreSetup({
        trendAlignment: state.proposedDirection === "long"
          ? state.trend?.trend === "bullish"
          : state.trend?.trend === "bearish",
        trendMaturity: state.trend?.maturity ?? "mid",
        zoneStrength: state.zoneStrengths?.values()?.next()?.value?.strength ?? 5,
        patternGrade: state.bestEntrySignal?.grade ?? "C",
        confluenceCount: state.confluence?.confluenceCount ?? 0,
        volumeConfirmed: state.volumeAnalysis?.climax === true || state.volumeDivergence?.divergence === true,
        rrRatio: state.riskReward?.adjustedRR ?? state.riskReward?.rawRR ?? 0,
        sessionQuality: state.sessionResult?.sessionQuality ?? "average",
        inDiscountOrPremium: state.premiumDiscount?.position === "discount" || state.premiumDiscount?.position === "premium",
        noVolume: state.volumeAnalysis?.dryup === true,
        wrongLocation: state.premiumDiscount?.position === "equilibrium",
        newsNear: state.noNews === false,
        zoneMitigated: (state.mitigationBlocks ?? []).length > 0,
        divergenceAgainst: state.rsiDivergence?.direction !== (state.proposedDirection === "long" ? "bullish" : "bearish") && state.rsiDivergence?.divergence === true,
        trendExhausting: state.exhaustion?.exhausted === true,
        overextended: state.overextension?.overextended === true,
        wideSLRatio: false,
        pathBlocked: (state.zoneBlockers?.blockers ?? []).some((b: any) => b.likelyToReverse),
      });
  state.setupScore = scoreResult;

  // ── K3: Pre-Entry Checklist (FINAL GATE) ──
  toolsUsed.push("K3_PreEntryChecklist");
  const checklistResult = preEntryChecklist({
    dataFresh: state.dataFresh ?? false,
    dataIntegral: state.dataIntegral ?? false,
    accountHealthy: state.accountHealthy ?? false,
    noAbnormalVol: state.abnormalVolatility?.abnormal !== true,
    noNews: state.noNews ?? false,
    inSession: state.inSession ?? false,
    drawdownOk: state.drawdownOk ?? false,
    consecutiveLossesOk: state.consecutiveLossesOk ?? false,
    trendClear: state.trend?.trend !== "range",
    zoneValid: (state.allZones ?? []).length > 0,
    patternConfirmed: state.bestEntrySignal !== null && state.bestEntrySignal !== undefined,
    candleClosed: state.candleClosed ?? false,
    locationCorrect: state.premiumDiscount?.position !== "equilibrium",
    volumeOk: state.volumeAnalysis?.dryup !== true,
    rrValid: (state.riskReward?.adjustedRR ?? state.riskReward?.rawRR ?? 0) >= 2.0,
    exposureOk: state.exposureCheck?.canTrade !== false,
    correlationOk: state.correlationOk ?? true,
    spreadOk: state.spreadOk ?? true,
    scoreAboveThreshold: (scoreResult.score ?? 0) >= 7,
    noConflicts: conflictResult.unanimous === true,
    rangeNotExhausted: state.rangeExtreme?.atExtreme !== true,
  });
  state.preEntryChecklist = checklistResult;
  state.finalVerdict = checklistResult.pass ? "TRADE" : "BLOCK";

  // ── Gate Check ──
  if (state.finalVerdict === "BLOCK") {
    const failReasons = checklistResult.failures?.map((f: any) => f.reason) ?? [];
    errors.push(`Pre-entry checklist BLOCKED: ${failReasons.join(", ") || "score below threshold"}`);
  }

  const gatePassed = state.finalVerdict === "TRADE";

  return {
    status: gatePassed ? "passed" : "gate_blocked",
    toolsUsed,
    results: {
      conflictResolution: conflictResult,
      setupScore: scoreResult,
      preEntryChecklist: checklistResult,
      finalVerdict: state.finalVerdict,
    },
    duration: Date.now() - start,
    gateResult: { passed: gatePassed, reason: gatePassed ? undefined : errors.join("; ") },
    errors: errors.length > 0 ? errors : undefined,
  };
}
