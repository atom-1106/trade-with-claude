import { describe, it, expect, beforeEach } from "vitest";

import { getProfile, DEFAULT_PROFILE } from "../src/optimization/profiles.js";
import { resolveWindow, resolveHTFWindow } from "../src/optimization/windowResolver.js";
import { applyDecay } from "../src/optimization/freshnessDecay.js";
import { runGateChecks } from "../src/optimization/tieredFetch.js";
import { bulkDataValidation, resetSession } from "../src/optimization/bulkTools.js";
import { runFullAnalysis } from "../src/optimization/megaTool.js";
import { setOutputMode } from "../src/optimization/compactOutput.js";
import { uptrendCandles, resetCandleIndex } from "./fixtures.js";

describe("Optimization: profiles and windows", () => {
  it("returns the requested profile", () => {
    const profile = getProfile("swing_1h");

    expect(profile.name).toBe("swing_1h");
    expect(profile.entryCandleCount).toBe(200);
    expect(profile.htfCandleCounts["1day"]).toBe(40);
  });

  it("falls back to the default profile for unknown names", () => {
    const profile = getProfile("unknown_profile_name");

    expect(profile.name).toBe(DEFAULT_PROFILE);
    expect(profile.entryTimeframe).toBe("15min");
  });

  it("resolves entry windows by tool category", () => {
    const profile = getProfile("intraday_15min");

    expect(resolveWindow("D1_DetectSupportResistance", profile)).toBe(300);
    expect(resolveWindow("C1_IdentifySwingPoints", profile)).toBe(200);
    expect(resolveWindow("G1_DetectEngulfing", profile)).toBe(5);
    expect(resolveWindow("UNKNOWN_TOOL", profile)).toBe(300);
  });

  it("clamps HTF windows to the profile maximum", () => {
    const profile = getProfile("swing_1h");

    expect(resolveHTFWindow("D3_DetectOrderBlocks", "4h", profile)).toBe(100);
    expect(resolveHTFWindow("D1_DetectSupportResistance", "1day", profile)).toBe(40);
    expect(resolveHTFWindow("UNKNOWN_TOOL", "missing", profile)).toBe(100);
  });
});

describe("Optimization: freshness decay", () => {
  it("applies linear decay and clamps negative weights to zero", () => {
    const result = applyDecay(
      [{ age: 0 }, { age: 150 }, { age: 600 }],
      { model: "linear", maxAge: 300, factor: 0.7 },
    );

    expect(result.map((item) => item.weight)).toEqual([1, 0.65, 0]);
  });

  it("applies exponential decay with rounded weights", () => {
    const result = applyDecay(
      [{ age: 0 }, { age: 80 }, { age: 160 }],
      { model: "exponential", maxAge: 300, halflife: 80 },
    );

    expect(result[0].weight).toBe(1);
    expect(result[1].weight).toBe(0.368);
    expect(result[2].weight).toBe(0.135);
  });

  it("applies step decay at boundary ages", () => {
    const result = applyDecay(
      [{ age: 49 }, { age: 50 }, { age: 150 }],
      { model: "step", maxAge: 300, steps: [50, 150] },
    );

    expect(result.map((item) => item.weight)).toEqual([1, 0.7, 0.3]);
  });
});

describe("Optimization: gate checks and orchestration", () => {
  beforeEach(() => {
    resetSession();
    resetCandleIndex();
    setOutputMode("compact");
  });

  it("fails gate checks when drawdown limits are breached", () => {
    const result = runGateChecks(
      {
        symbol: "EURUSD",
        accountBalance: 10000,
        dailyPnL: -600,
        dailyPnLPercent: -6,
        weeklyPnLPercent: -3,
        maxDailyLossPercent: -5,
        maxWeeklyLossPercent: -10,
        maxConsecutiveLosses: 5,
        maxOpenPositions: 5,
        existingExposurePercent: 0,
        openPositions: [],
        recentTrades: [],
        newsEvents: [],
      },
      {},
    );

    expect(result.passed).toBe(false);
    expect(result.failedStep).toBe("PreFlight");
    expect(result.reason).toContain("drawdown");
  });

  it("returns a failure result instead of throwing on malformed gate input", () => {
    const result = runGateChecks(
      {
        symbol: "EURUSD",
        accountBalance: 10000,
      },
      {},
    );

    expect(result.passed).toBe(false);
    expect(result.failedStep).toBe("PreFlight");
    expect(result.reason).toBeTruthy();
  });

  it("slices entry candles to the profile window before data validation", () => {
    const candles = uptrendCandles(350).map((candle, index, arr) => ({
      ...candle,
      timestamp: new Date(Date.now() - (arr.length - index - 1) * 5 * 60 * 1000).toISOString(),
      index,
    }));
    candles[0] = {
      ...candles[0],
      high: candles[0].low - 0.001,
    };

    const result = JSON.parse(bulkDataValidation({
      symbol: "EURUSD",
      entryTimeframe: "15min",
      entryCandles: candles,
      profile: "intraday_15min",
    }));

    expect(result.step).toBe("DataValidation");
    expect(result.status).toBe("passed");
    expect(result.gateResult?.passed).toBe(true);
  });

  it("aborts full analysis before candle resolution when a gate already fails", () => {
    const result = JSON.parse(runFullAnalysis({
      symbol: "EURUSD",
      dailyPnL: -600,
      dailyPnLPercent: -6,
      weeklyPnLPercent: -3,
      maxDailyLossPercent: -5,
      maxWeeklyLossPercent: -10,
      maxConsecutiveLosses: 5,
      maxOpenPositions: 5,
      existingExposurePercent: 0,
      openPositions: [],
      recentTrades: [],
      newsEvents: [],
    }));

    expect(result.aborted).toBe(true);
    expect(result.failedStep).toBe("PreFlight");
    expect(result.verdict).toBe("NO_TRADE");
  });
});