/**
 * STEP 9 — Entry Signal Detection
 * Tools: G1_DetectEngulfing, G2_DetectPinBar, G3_DetectInsideBar,
 *        G4_DetectDojiStar, G5_DetectBreakAndRetest, G6_DetectFailedBreakout
 * Gate: NO (but no signal = no trade in scoring)
 * 
 * Scans for actionable candlestick patterns and breakout/retest
 * setups. Grades each signal (A/B/C) based on zone context.
 */

import { detectEngulfing } from "../../tools/entry-signals/detectEngulfing.js";
import { detectPinBar } from "../../tools/entry-signals/detectPinBar.js";
import { detectInsideBar } from "../../tools/entry-signals/detectInsideBar.js";
import { detectDojiStar } from "../../tools/entry-signals/detectDojiStar.js";
import { detectBreakAndRetest } from "../../tools/entry-signals/detectBreakAndRetest.js";
import { detectFailedBreakout } from "../../tools/entry-signals/detectFailedBreakout.js";
import type { PipelineConfig, PipelineState, StepResult } from "../types.js";

export function executeStep9_EntrySignals(
  config: PipelineConfig,
  state: PipelineState
): StepResult {
  const start = Date.now();
  const toolsUsed: string[] = [];

  // Build D1-level S/R array for break-and-retest / failed breakout
  const srLevels = (state.supportResistanceZones ?? []).map(z => ({
    price: z.mid ?? z.high ?? z.price ?? 0,
    type: (z.type === "support" ? "support" : "resistance") as "support" | "resistance",
  }));

  // ── G1: Engulfing Pattern ──
  toolsUsed.push("G1_DetectEngulfing");
  const engulfResult = detectEngulfing({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    contextZones: state.allZones?.slice(0, 5),
    liquiditySweeps: state.liquiditySweeps as any,
  });
  state.engulfing = engulfResult;

  // ── G2: Pin Bar ──
  toolsUsed.push("G2_DetectPinBar");
  const pinResult = detectPinBar({
    candles: config.entryCandles,
    timeframe: config.entryTimeframe,
    contextZones: state.allZones?.slice(0, 5),
  });
  state.pinBar = pinResult;

  // ── G3: Inside Bar ──
  toolsUsed.push("G3_DetectInsideBar");
  const insideResult = detectInsideBar({
    candles: config.entryCandles,
    biasDirection: state.proposedDirection === "long" ? "bullish"
      : state.proposedDirection === "short" ? "bearish"
      : "neutral",
  });
  state.insideBar = insideResult;

  // ── G4: Doji Star ──
  toolsUsed.push("G4_DetectDojiStar");
  const dojiResult = detectDojiStar({
    candles: config.entryCandles,
    contextZones: state.allZones?.slice(0, 5),
  });
  state.dojiStar = dojiResult;

  // ── G5: Break and Retest ──
  toolsUsed.push("G5_DetectBreakAndRetest");
  const brtResult = detectBreakAndRetest({
    candles: config.entryCandles,
    levels: srLevels.slice(0, 5),
    contextZones: state.allZones?.slice(0, 5),
    ctx: state.marketContext,
  });
  state.breakAndRetest = brtResult;

  // ── G6: Failed Breakout ──
  toolsUsed.push("G6_DetectFailedBreakout");
  const fbResult = detectFailedBreakout({
    candles: config.entryCandles,
    levels: srLevels.slice(0, 5),
    ctx: state.marketContext,
  });
  state.failedBreakout = fbResult;

  // ── Select best entry signal ──
  const bestGrade = (patterns: Array<{ grade?: string }>) =>
    patterns[0]?.grade ?? "C";
  const hasPatterns = (result: { patterns?: any[] }) =>
    (result.patterns?.length ?? 0) > 0;

  const signals = [
    { name: "engulfing", result: engulfResult, grade: bestGrade(engulfResult.patterns) },
    { name: "pinBar", result: pinResult, grade: bestGrade(pinResult.patterns) },
    { name: "breakAndRetest", result: brtResult, grade: bestGrade(brtResult.patterns) },
    { name: "failedBreakout", result: fbResult, grade: bestGrade(fbResult.patterns) },
    { name: "insideBar", result: insideResult, grade: bestGrade(insideResult.patterns) },
    { name: "dojiStar", result: dojiResult, grade: bestGrade(dojiResult.patterns) },
  ].filter(s => hasPatterns(s.result));

  // Sort by grade: A > B > C
  const gradeOrder: Record<string, number> = { "A+": 4, A: 3, B: 2, C: 1 };
  signals.sort((a, b) => (gradeOrder[b.grade] ?? 0) - (gradeOrder[a.grade] ?? 0));
  state.bestEntrySignal = signals[0] ?? null;

  return {
    status: "passed",
    toolsUsed,
    results: {
      engulfing: engulfResult,
      pinBar: pinResult,
      insideBar: insideResult,
      dojiStar: dojiResult,
      breakAndRetest: brtResult,
      failedBreakout: fbResult,
      bestSignal: state.bestEntrySignal?.name ?? "none",
      signalGrade: state.bestEntrySignal?.grade ?? "none",
    },
    duration: Date.now() - start,
  };
}
