/**
 * Trading Agent Workflow Orchestrator
 * 
 * Runs the complete 15-step trading analysis pipeline.
 * Each step only uses the tools it needs. Results flow forward
 * through accumulated state. Gate steps can abort the pipeline.
 * 
 * ┌─────────────────────────────────────────────────────────────────┐
 * │                    PIPELINE FLOW (83 Tools)                     │
 * ├─────────────────────────────────────────────────────────────────┤
 * │                                                                 │
 * │  Step 1:  DATA VALIDATION ─────────── A1, A2          [GATE]   │
 * │     ↓                                                           │
 * │  Step 2:  PRE-FLIGHT ─────────────── A3, B1-B4        [GATE]   │
 * │     ↓                                                           │
 * │  Step 3:  FOUNDATION ─────────────── C1, F5, F10               │
 * │     ↓                                                           │
 * │  Step 4:  MARKET STRUCTURE ───────── C2, C3, C4, C5            │
 * │     ↓                                                           │
 * │  Step 5:  ADVANCED STRUCTURE ─────── C6-C8, A4, A5             │
 * │     ↓                                                           │
 * │  Step 6:  ZONE DETECTION ────────── D1-D7                      │
 * │     ↓                                                           │
 * │  Step 7:  LIQUIDITY ─────────────── E1-E5                      │
 * │     ↓                                                           │
 * │  Step 8:  VOLUME & MOMENTUM ──────── F1-F4, F6-F9             │
 * │     ↓                                                           │
 * │  Step 9:  ENTRY SIGNALS ─────────── G1-G6                      │
 * │     ↓                                                           │
 * │  Step 10: ENTRY CONFIRMATION ─────── H1-H5            [GATE]   │
 * │     ↓                                                           │
 * │  Step 11: RISK CALCULATION ───────── D8, I1-I5        [GATE]   │
 * │     ↓                                                           │
 * │  Step 12: EXECUTION SAFETY ───────── J1, J2           [GATE]   │
 * │     ↓                                                           │
 * │  Step 13: SCORING & VERDICT ──────── K1-K3            [GATE]   │
 * │     ↓                                                           │
 * │  Step 14: TRADE EXECUTION ────────── K4, K5, M4, M7, N3       │
 * │     ↓                                                           │
 * │  Step 15: TRADE MANAGEMENT ───────── L1-L5, M2, M3   [LOOP]   │
 * │                                                                 │
 * └─────────────────────────────────────────────────────────────────┘
 * 
 * Total: 83 tools across 15 steps
 * Gates: Steps 1, 2, 10, 11, 12, 13 (any gate failure = ABORT)
 */

import type {
  PipelineConfig,
  PipelineState,
  PipelineResult,
  PipelineSummary,
  StepResult,
} from "./types.js";

import { isCriticEnabled } from "../critic/enabled.js";
import {
  newRunId,
  tapPipelineStart,
  tapPipelineEnd,
  tapStepStart,
  tapStepEnd,
  tapSnapshot,
} from "../critic/tap.js";

import {
  executeStep1_DataValidation,
  executeStep2_PreFlight,
  executeStep3_Foundation,
  executeStep4_MarketStructure,
  executeStep5_AdvancedStructure,
  executeStep6_ZoneDetection,
  executeStep7_Liquidity,
  executeStep8_VolumeMomentum,
  executeStep9_EntrySignals,
} from "./steps/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Step Registry
// ─────────────────────────────────────────────────────────────────────────────

interface StepEntry {
  id: number;
  name: string;
  phase: string;
  tools: string[];
  isGate: boolean;
  execute: (config: PipelineConfig, state: PipelineState) => StepResult;
}

const PIPELINE_STEPS: StepEntry[] = [
  {
    id: 1, name: "Data Validation", phase: "VALIDATE",
    tools: ["A1_ValidateDataFreshness", "A2_ValidateDataIntegrity"],
    isGate: true, execute: executeStep1_DataValidation,
  },
  {
    id: 2, name: "Pre-Flight Checks", phase: "PRE_FLIGHT",
    tools: ["A3_CheckAccountHealth", "B1_CheckDrawdownLimit", "B2_CheckConsecutiveLosses", "B3_CheckSessionFilter", "B4_CheckNewsCalendar"],
    isGate: true, execute: executeStep2_PreFlight,
  },
  {
    id: 3, name: "Foundation Analysis", phase: "FOUNDATION",
    tools: ["C1_IdentifySwingPoints", "F5_CalculateATR", "F10_CalculateRSI"],
    isGate: false, execute: executeStep3_Foundation,
  },
  {
    id: 4, name: "Market Structure", phase: "STRUCTURE",
    tools: ["C2_DetectTrend", "C3_DetectBOS", "C4_DetectCHoCH", "C5_GetHTFBias"],
    isGate: false, execute: executeStep4_MarketStructure,
  },
  {
    id: 5, name: "Advanced Structure", phase: "ADVANCED",
    tools: ["C6_DetectTrendExhaustion", "C7_DetectRangeExtreme", "C8_DetectOverextension", "A4_DetectAbnormalVolatility", "A5_CalculateDailyRangeRemaining"],
    isGate: false, execute: executeStep5_AdvancedStructure,
  },
  {
    id: 6, name: "Zone Detection", phase: "ZONES",
    tools: ["D1_DetectSupportResistance", "D2_DetectSupplyDemand", "D3_DetectOrderBlocks", "D4_ClassifyZoneStrength", "D5_GetKeyInstitutionalLevels", "D6_ProjectHTFZoneToLTF", "D7_DetectMitigationBlock"],
    isGate: false, execute: executeStep6_ZoneDetection,
  },
  {
    id: 7, name: "Liquidity Analysis", phase: "LIQUIDITY",
    tools: ["E1_DetectFVG", "E2_DetectLiquidityPools", "E3_DetectLiquiditySweep", "E4_DetectInducement", "E5_DetectStopHuntPattern"],
    isGate: false, execute: executeStep7_Liquidity,
  },
  {
    id: 8, name: "Volume & Momentum", phase: "MOMENTUM",
    tools: ["F1_AnalyzeVolume", "F2_DetectVolumeDivergence", "F3_CalculateVWAP", "F4_DetectVolumeClusters", "F6_DetectVolatilityRegime", "F7_DetectGap", "F8_DetectRSIDivergence", "F9_DetectMomentumShift"],
    isGate: false, execute: executeStep8_VolumeMomentum,
  },
  {
    id: 9, name: "Entry Signals", phase: "SIGNALS",
    tools: ["G1_DetectEngulfing", "G2_DetectPinBar", "G3_DetectInsideBar", "G4_DetectDojiStar", "G5_DetectBreakAndRetest", "G6_DetectFailedBreakout"],
    isGate: false, execute: executeStep9_EntrySignals,
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Orchestrator
// ─────────────────────────────────────────────────────────────────────────────

export function runPipeline(config: PipelineConfig): PipelineResult {
  const startTime = new Date().toISOString();
  const pipelineStart = Date.now();
  const state: PipelineState = {};
  const stepResults: StepResult[] = [];
  const gatesFailed: string[] = [];
  const warnings: string[] = [];
  let abortedAt: string | undefined;
  let abortReason: string | undefined;

  const criticOn = isCriticEnabled();
  const runId = newRunId();
  if (criticOn) {
    tapPipelineStart({
      runId,
      symbol: config.symbol,
      profile: (config as { profile?: string }).profile ?? "unknown",
      entryTimeframe: config.entryTimeframe,
      htfTimeframes: config.htfTimeframes,
      candleCount: config.candleCount,
    });
  }

  console.log(`\n${"═".repeat(70)}`);
  console.log(`  TRADING PIPELINE: ${config.symbol} @ ${config.entryTimeframe}`);
  console.log(`  ${new Date().toISOString()}`);
  console.log(`${"═".repeat(70)}\n`);

  for (const step of PIPELINE_STEPS) {
    console.log(`  [${"▶"}] Step ${step.id}/${PIPELINE_STEPS.length}: ${step.name}`);
    console.log(`      Tools: ${step.tools.join(", ")}`);

    if (criticOn) {
      tapStepStart({
        runId,
        symbol: config.symbol,
        stepId: step.id,
        stepName: step.name,
        phase: step.phase,
        isGate: step.isGate,
      });
    }

    try {
      const result = step.execute(config, state);
      stepResults.push(result);

      const statusIcon = result.status === "passed" ? "✓"
        : result.status === "gate_blocked" ? "✗"
        : "⚠";

      console.log(`      ${statusIcon} ${result.status.toUpperCase()} (${result.duration}ms)`);

      if (criticOn) {
        tapStepEnd({
          runId,
          symbol: config.symbol,
          stepId: step.id,
          status: result.status as "passed" | "warned" | "gate_blocked" | "failed",
          durationMs: result.duration,
          errors: result.errors,
          gateReason: result.gateResult?.passed === false ? result.gateResult.reason : undefined,
        });
      }

      // Gate check — abort pipeline on gate failure
      if (step.isGate && result.gateResult && !result.gateResult.passed) {
        gatesFailed.push(step.name);
        abortedAt = step.name;
        abortReason = result.gateResult.reason;

        console.log(`\n  ${"✗"} PIPELINE ABORTED at Step ${step.id}: ${step.name}`);
        console.log(`      Reason: ${abortReason}\n`);
        break;
      }

      // Collect warnings from non-gate steps
      if (result.errors && !step.isGate) {
        warnings.push(...result.errors);
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.log(`      ✗ ERROR: ${errorMsg}`);

      stepResults.push({
        status: "failed",
        toolsUsed: step.tools,
        results: {},
        duration: 0,
        errors: [errorMsg],
      });

      if (criticOn) {
        tapStepEnd({
          runId,
          symbol: config.symbol,
          stepId: step.id,
          status: "failed",
          durationMs: 0,
          errors: [errorMsg],
        });
      }

      if (step.isGate) {
        gatesFailed.push(step.name);
        abortedAt = step.name;
        abortReason = `Step threw error: ${errorMsg}`;
        break;
      }
    }
  }

  const endTime = new Date().toISOString();
  const totalDuration = Date.now() - pipelineStart;

  // Build summary
  const summary: PipelineSummary = {
    direction: state.proposedDirection ?? "none",
    entry: state.entryPrice,
    stopLoss: state.slPlacement?.slPrice ?? state.slPlacement?.stopLoss,
    takeProfit1: state.tpTargets?.tp1 ?? state.tpTargets?.recommendedTP,
    takeProfit2: state.tpTargets?.tp2,
    riskRewardRatio: state.riskReward?.adjustedRR ?? state.riskReward?.rawRR,
    positionSize: state.positionSize?.lotSize,
    setupScore: state.setupScore?.score,
    confluenceCount: state.confluence?.confluenceCount,
    trend: state.trend ? `${state.trend.trend} (${state.trend.maturity})` : undefined,
    htfBias: state.htfBias?.htfBias,
    narrative: state.tradeNarrative?.narrative,
    gatesFailed,
    warnings,
  };

  // Pipeline now runs only gates (1-2) + analysis (3-9). No verdict step.
  // If gates pass and no abort, classify as TRADE so the agent receives the rich analysis context.
  const finalVerdict: "TRADE" | "BLOCK" | "ABORTED" =
    abortedAt ? "ABORTED"
    : state.finalVerdict === "BLOCK" ? "BLOCK"
    : "TRADE";

  // Print final summary
  console.log(`\n${"═".repeat(70)}`);
  console.log(`  VERDICT: ${finalVerdict}`);
  console.log(`  Steps: ${stepResults.length}/${PIPELINE_STEPS.length} completed in ${totalDuration}ms`);
  if (finalVerdict === "TRADE") {
    console.log(`  Direction: ${summary.direction}`);
    console.log(`  Entry: ${summary.entry?.toFixed(5)}`);
    console.log(`  SL: ${summary.stopLoss?.toFixed(5)}`);
    console.log(`  TP1: ${summary.takeProfit1?.toFixed(5)}`);
    console.log(`  RR: ${summary.riskRewardRatio?.toFixed(2)}`);
    console.log(`  Size: ${summary.positionSize?.toFixed(2)} lots`);
    console.log(`  Score: ${summary.setupScore}/10`);
  } else if (abortedAt) {
    console.log(`  Aborted at: ${abortedAt}`);
    console.log(`  Reason: ${abortReason}`);
  }
  if (warnings.length > 0) {
    console.log(`  Warnings: ${warnings.length}`);
  }
  console.log(`${"═".repeat(70)}\n`);

  return {
    symbol: config.symbol,
    timeframe: config.entryTimeframe,
    startTime,
    endTime,
    totalDuration,
    stepsCompleted: stepResults.length,
    totalSteps: PIPELINE_STEPS.length,
    finalVerdict,
    abortedAt,
    abortReason,
    state,
    stepResults,
    summary,
    runId: criticOn ? runId : undefined,
  } as PipelineResult;
}

/** Emit always-on snapshot + pipeline_end. Caller awaits if it cares. */
export async function emitCriticPostPipeline(args: {
  result: PipelineResult;
  config: PipelineConfig;
  entryCandlesTail: unknown[];
  htfCandlesTail: Record<string, unknown[]>;
  htfContext?: Record<string, unknown>;
}): Promise<void> {
  if (!isCriticEnabled()) return;
  const runId = args.result.runId;
  if (!runId) return;
  const outcome: "executed" | "skipped" | "aborted" =
    args.result.finalVerdict === "TRADE" ? "executed"
    : args.result.finalVerdict === "ABORTED" ? "aborted"
    : "skipped";
  const snap = await tapSnapshot({
    runId,
    symbol: args.config.symbol,
    profile: (args.config as { profile?: string }).profile ?? "unknown",
    entryTimeframe: args.config.entryTimeframe,
    outcome,
    entryCandles: args.entryCandlesTail,
    htfCandles: args.htfCandlesTail,
    htfContext: args.htfContext,
    state: args.result.state as Record<string, unknown>,
    reason: args.result.abortReason,
  });
  tapPipelineEnd({
    runId,
    symbol: args.config.symbol,
    finalVerdict: args.result.finalVerdict as "TRADE" | "BLOCK" | "ABORTED",
    abortedAt: args.result.abortedAt,
    abortReason: args.result.abortReason,
    durationMs: args.result.totalDuration,
    stepsCompleted: args.result.stepsCompleted,
    snapshotPath: snap?.path,
    summary: args.result.summary as unknown as Record<string, unknown> | undefined,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Step-by-step mode (for interactive use)
// ─────────────────────────────────────────────────────────────────────────────

export function getStepInfo(stepId: number): StepEntry | undefined {
  return PIPELINE_STEPS.find(s => s.id === stepId);
}

export function runSingleStep(
  stepId: number,
  config: PipelineConfig,
  state: PipelineState
): StepResult | null {
  const step = PIPELINE_STEPS.find(s => s.id === stepId);
  if (!step) return null;
  return step.execute(config, state);
}

export function getAllSteps(): Array<{ id: number; name: string; phase: string; tools: string[]; isGate: boolean }> {
  return PIPELINE_STEPS.map(s => ({
    id: s.id, name: s.name, phase: s.phase, tools: s.tools, isGate: s.isGate,
  }));
}

export { PIPELINE_STEPS };
