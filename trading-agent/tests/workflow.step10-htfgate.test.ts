import { describe, it, expect } from "vitest";
import { executeStep10_EntryConfirmation } from "../src/workflow/steps/step10-entry-confirmation.js";
import type { PipelineConfig, PipelineState } from "../src/workflow/types.js";
import type { HTFContext } from "../src/workflow/htfContext.js";
import { candle } from "./fixtures.js";

function baseCandles(): ReturnType<typeof candle>[] {
  // A few steady candles — enough for last/prev lookups to work.
  return Array.from({ length: 10 }, (_, i) => candle(1.10 + i * 0.001, 1.1015 + i * 0.001, 1.0995 + i * 0.001, 1.1010 + i * 0.001, 1000));
}

function baseConfig(overrides: Partial<PipelineConfig> = {}): PipelineConfig {
  return {
    symbol: "EUR/USD",
    entryTimeframe: "15min",
    htfTimeframes: ["1h", "4h"],
    candleCount: 50,
    accountBalance: 10_000,
    riskPercent: 1,
    maxDailyLossPercent: 2,
    maxWeeklyLossPercent: 5,
    maxConsecutiveLosses: 3,
    maxOpenPositions: 3,
    pipValue: 10,
    currentSpread: 1, averageSpread: 1, dailyPnL: 0, dailyPnLPercent: 0, weeklyPnLPercent: 0,
    existingExposurePercent: 0, openPositions: [], recentTrades: [],
    entryCandles: baseCandles(),
    htfCandleMap: { "1h": baseCandles(), "4h": baseCandles() },
    ...overrides,
  };
}

function baseState(overrides: Partial<PipelineState> = {}): PipelineState {
  return {
    proposedDirection: "long",
    liquiditySweeps: [],
    supportResistanceZones: [],
    institutionalLevels: [],
    atr: 0.001,
    ...overrides,
  } as PipelineState;
}

function htfCtx(bias: HTFContext["bias"], opts: Partial<HTFContext> = {}): HTFContext {
  return {
    symbol: "EUR/USD", bias,
    strength: "strong", alignment: "aligned", tradableDirections: bias === "bullish" ? ["long"] : bias === "bearish" ? ["short"] : [],
    exhaustion: false, bias4h: bias, bias1h: bias,
    rawBias: {} as HTFContext["rawBias"],
    cached: false, builtAt: new Date().toISOString(),
    ...opts,
  };
}

describe("workflow/step10 — HTF gate integration", () => {
  it("blocks when HTF bias conflicts with proposed direction and no reversal exception", () => {
    const config = baseConfig({ htfContext: htfCtx("bearish") });
    const state = baseState({ proposedDirection: "long", choch: { detected: false } as PipelineState["choch"] });
    const res = executeStep10_EntryConfirmation(config, state);
    expect(res.status).toBe("gate_blocked");
    expect(res.errors?.some((e) => e.includes("HTF_CONFLICT"))).toBe(true);
    expect(state.tradeClass).not.toBe("continuation");
  });

  it("passes gate with tradeClass=continuation when HTF aligns with direction", () => {
    const config = baseConfig({ htfContext: htfCtx("bullish") });
    const state = baseState({ proposedDirection: "long" });
    const res = executeStep10_EntryConfirmation(config, state);
    expect(state.tradeClass).toBe("continuation");
    expect(res.results?.htfGatePassed).toBe(true);
  });

  it("classes as reversal when HTF bearish + LTF CHoCH + HTF exhaustion", () => {
    const config = baseConfig({ htfContext: htfCtx("bearish", { exhaustion: true }) });
    const state = baseState({
      proposedDirection: "long",
      choch: { detected: true, direction: "bearish_to_bullish" } as PipelineState["choch"],
    });
    const res = executeStep10_EntryConfirmation(config, state);
    expect(state.tradeClass).toBe("reversal");
    expect(res.results?.htfGatePassed).toBe(true);
  });

  it("no htfContext → backwards-compatible: tradeClass defaults to continuation, no enforcement", () => {
    const config = baseConfig(); // no htfContext
    const state = baseState({ proposedDirection: "long" });
    const res = executeStep10_EntryConfirmation(config, state);
    expect(state.tradeClass).toBe("continuation");
    expect(res.results?.htfReason).toBe("no htf context");
  });

  it("neutral HTF bias passes through as continuation", () => {
    const config = baseConfig({ htfContext: htfCtx("neutral") });
    const state = baseState({ proposedDirection: "short" });
    const res = executeStep10_EntryConfirmation(config, state);
    expect(state.tradeClass).toBe("continuation");
    expect(res.results?.htfGatePassed).toBe(true);
  });
});
