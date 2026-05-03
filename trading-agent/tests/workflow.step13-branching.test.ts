import { describe, it, expect } from "vitest";
import { executeStep13_ScoringVerdict } from "../src/workflow/steps/step13-scoring-verdict.js";
import type { PipelineConfig, PipelineState } from "../src/workflow/types.js";
import { candle } from "./fixtures.js";

function baseConfig(): PipelineConfig {
  const c = Array.from({ length: 10 }, (_, i) => candle(1.10, 1.11, 1.09, 1.10, 1000, undefined, i));
  return {
    symbol: "EUR/USD",
    entryTimeframe: "15min",
    htfTimeframes: ["1h", "4h"],
    candleCount: 50,
    accountBalance: 10_000, riskPercent: 1,
    maxDailyLossPercent: 2, maxWeeklyLossPercent: 5, maxConsecutiveLosses: 3, maxOpenPositions: 3,
    pipValue: 10,
    currentSpread: 1, averageSpread: 1, dailyPnL: 0, dailyPnLPercent: 0, weeklyPnLPercent: 0,
    existingExposurePercent: 0, openPositions: [], recentTrades: [],
    entryCandles: c, htfCandleMap: { "1h": c, "4h": c },
  };
}

function baseState(overrides: Partial<PipelineState> = {}): PipelineState {
  return {
    proposedDirection: "long",
    trend: { trend: "bullish", maturity: "mid", reliability: "strong" } as PipelineState["trend"],
    bos: { detected: true, direction: "bullish", volumeConfirmed: true } as PipelineState["bos"],
    choch: { detected: false } as PipelineState["choch"],
    bestEntrySignal: { name: "engulfing", grade: "A", result: { direction: "bullish" } } as PipelineState["bestEntrySignal"],
    premiumDiscount: { position: "discount" } as PipelineState["premiumDiscount"],
    confluence: { confluenceCount: 3 } as PipelineState["confluence"],
    riskReward: { adjustedRR: 2.5, rawRR: 2.5 } as PipelineState["riskReward"],
    sessionResult: { sessionQuality: "premium" } as PipelineState["sessionResult"],
    volumeAnalysis: { climax: true, dryup: false } as PipelineState["volumeAnalysis"],
    mitigationBlocks: [],
    liquiditySweeps: [],
    ...overrides,
  } as PipelineState;
}

describe("workflow/step13 — scoring branch selection", () => {
  it("tradeClass !== 'reversal' routes to scoreSetup (breakdown has `trend`)", () => {
    const state = baseState({ tradeClass: "continuation" });
    executeStep13_ScoringVerdict(baseConfig(), state);
    const breakdown = state.setupScore?.breakdown as Record<string, unknown>;
    expect(breakdown).toBeDefined();
    expect("trend" in breakdown).toBe(true);
    expect("reversalCore" in breakdown).toBe(false);
  });

  it("tradeClass === 'reversal' routes to scoreReversalSetup (breakdown has `reversalCore`)", () => {
    const state = baseState({
      tradeClass: "reversal",
      choch: { detected: true, direction: "bearish_to_bullish", significance: "major" } as PipelineState["choch"],
      exhaustion: { exhausted: true } as PipelineState["exhaustion"],
      liquiditySweeps: [{ swept: true } as unknown as NonNullable<PipelineState["liquiditySweeps"]>[number]],
    });
    executeStep13_ScoringVerdict(baseConfig(), state);
    const breakdown = state.setupScore?.breakdown as Record<string, unknown>;
    expect(breakdown).toBeDefined();
    expect("reversalCore" in breakdown).toBe(true);
    expect("trend" in breakdown).toBe(false);
  });

  it("omitted tradeClass falls back to scoreSetup branch", () => {
    const state = baseState(); // tradeClass undefined
    executeStep13_ScoringVerdict(baseConfig(), state);
    const breakdown = state.setupScore?.breakdown as Record<string, unknown>;
    expect("trend" in breakdown).toBe(true);
  });

  it("K3 checklist always runs and populates preEntryChecklist + finalVerdict", () => {
    const state = baseState({ tradeClass: "continuation" });
    const res = executeStep13_ScoringVerdict(baseConfig(), state);
    expect(state.preEntryChecklist).toBeDefined();
    expect(["TRADE", "BLOCK"]).toContain(state.finalVerdict);
    expect(res.gateResult).toBeDefined();
  });
});
