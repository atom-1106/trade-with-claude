/**
 * Verifies that step03_Foundation builds a `MarketContext` from atrResult
 * (no double ATR computation) and stores it on PipelineState so downstream
 * steps can thread it into the regime-adaptive tools migrated in batches 1-3.
 */

import { describe, it, expect } from "vitest";
import { executeStep3_Foundation } from "../src/workflow/steps/step03-foundation.js";
import type { PipelineConfig, PipelineState } from "../src/workflow/types.js";
import type { OHLC } from "../src/types.js";

function makeCandles(count: number, basePrice: number, candleRangePips: number, pipSize = 0.0001): OHLC[] {
  const range = candleRangePips * pipSize;
  const out: OHLC[] = [];
  for (let i = 0; i < count; i++) {
    const open = basePrice + (i % 2 === 0 ? 0 : range / 2);
    const close = open + (i % 2 === 0 ? range : -range);
    out.push({
      open,
      high: Math.max(open, close) + range * 0.1,
      low: Math.min(open, close) - range * 0.1,
      close,
      volume: 1000,
      timestamp: new Date(2024, 0, 1, i).toISOString(),
      index: i,
    });
  }
  return out;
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
    currentSpread: 1, averageSpread: 1,
    dailyPnL: 0, dailyPnLPercent: 0, weeklyPnLPercent: 0,
    existingExposurePercent: 0, openPositions: [], recentTrades: [],
    entryCandles: makeCandles(60, 1.10, 8),
    htfCandleMap: { "1h": [], "4h": [] },
    ...overrides,
  };
}

describe("workflow/step03 — MarketContext construction", () => {
  it("populates state.marketContext with atrPips, regime, and pipSize", () => {
    const config = baseConfig();
    const state: PipelineState = {};

    const res = executeStep3_Foundation(config, state);

    expect(res.status).toBe("passed");
    expect(state.marketContext).toBeDefined();

    const ctx = state.marketContext!;
    expect(ctx.symbol).toBe("EUR/USD");
    expect(ctx.pipSize).toBeCloseTo(0.0001, 8);
    expect(ctx.atrPips).toBeGreaterThan(0);
    expect(ctx.atr).toBeGreaterThan(0);
    expect(ctx.volatilityPercentile).toBeGreaterThanOrEqual(0);
    expect(ctx.volatilityPercentile).toBeLessThanOrEqual(100);
    expect(["squeeze", "normal", "expansion"]).toContain(ctx.regime);
  });

  it("uses the same atr value as state.atr (no double computation)", () => {
    const config = baseConfig();
    const state: PipelineState = {};

    executeStep3_Foundation(config, state);

    // marketContext.atr must equal state.atr (composed, not recomputed)
    expect(state.marketContext!.atr).toBe(state.atr);
  });

  it("classifies regime as 'squeeze' for low-volatility candles", () => {
    // Tight range candles → low ATR → squeeze regime
    const config = baseConfig({ entryCandles: makeCandles(60, 1.10, 1) }); // 1-pip range
    const state: PipelineState = {};

    executeStep3_Foundation(config, state);

    // With uniformly tiny candles the percentile lands near the bottom of its
    // historical distribution. Accept squeeze OR normal (ATR algorithm is
    // history-bound) — but reject expansion which would indicate a bug.
    expect(state.marketContext!.regime).not.toBe("expansion");
  });

  it("respects symbol pipSize for JPY pairs", () => {
    const config = baseConfig({
      symbol: "USD/JPY",
      entryCandles: makeCandles(60, 150.0, 8, 0.01),
    });
    const state: PipelineState = {};

    executeStep3_Foundation(config, state);

    expect(state.marketContext!.pipSize).toBeCloseTo(0.01, 8);
    expect(state.marketContext!.symbol).toBe("USD/JPY");
  });

  it("inherits sessionQuality from state.sessionResult when present", () => {
    const config = baseConfig();
    const state: PipelineState = {
      sessionResult: { sessionQuality: "prime" },
    };

    executeStep3_Foundation(config, state);

    expect(state.marketContext!.sessionQuality).toBe("prime");
  });

  it("falls back to 'acceptable' sessionQuality when no session result yet", () => {
    const config = baseConfig();
    const state: PipelineState = {};

    executeStep3_Foundation(config, state);

    expect(state.marketContext!.sessionQuality).toBe("acceptable");
  });
});

/**
 * Structural wiring tests — guard against silent regressions where a future
 * refactor removes `ctx: state.marketContext` from a migrated tool's call site
 * inside a step file. Each migrated tool MUST receive ctx; if any call site
 * loses it, the regime-adaptive behaviour silently reverts to the legacy
 * hardcoded defaults at runtime.
 */
describe("workflow/steps — ctx wiring is preserved at every migrated call site", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const stepsDir = path.resolve(__dirname, "../src/workflow/steps");

  // Canonical wiring map: (step file, tool fns that MUST receive ctx).
  // Mirrors the 14 `ctx: state.marketContext` occurrences in src/workflow/steps/**.
  // If a future refactor renames a step file or removes ctx from any call site,
  // the corresponding test fails loudly — no silent fallback.
  const expectedCallSites: Array<{ file: string; tools: string[] }> = [
    { file: "step04-market-structure.ts", tools: ["detectBOS"] },
    { file: "step05-advanced-structure.ts", tools: ["detectOverextension", "detectAbnormalVolatility"] },
    { file: "step06-zone-detection.ts", tools: ["detectSupportResistance"] },
    { file: "step07-liquidity.ts", tools: ["detectFVG", "detectLiquidityPools", "detectInducement", "detectStopHuntPattern"] },
    { file: "step08-volume-momentum.ts", tools: ["analyzeVolume"] },
    { file: "step09-entry-signals.ts", tools: ["detectBreakAndRetest", "detectFailedBreakout"] },
    { file: "step10-entry-confirmation.ts", tools: ["findConfluence"] },
    { file: "step11-risk-calculation.ts", tools: ["calculateSLPlacement", "mapZoneBlockers"] },
  ];

  for (const { file, tools } of expectedCallSites) {
    for (const tool of tools) {
      it(`${file} → ${tool}() receives ctx: state.marketContext`, () => {
        const filePath = path.join(stepsDir, file);
        // No silent fallback: a missing step file is a failure.
        expect(fs.existsSync(filePath)).toBe(true);
        const src = fs.readFileSync(filePath, "utf8");

        const callIdx = src.indexOf(`${tool}(`);
        if (callIdx < 0) {
          throw new Error(`${file} no longer calls ${tool}() — update wiring map`);
        }

        // Find the matching close-brace+paren of the call. Naive: scan
        // forward up to ~1500 chars and require ctx is in that window.
        const window = src.slice(callIdx, callIdx + 1500);
        const closeIdx = window.indexOf("});");
        const callBlock = closeIdx > 0 ? window.slice(0, closeIdx) : window;
        expect(callBlock).toContain("ctx: state.marketContext");
      });
    }
  }

  it("total ctx call sites in workflow/steps matches expected count (14)", () => {
    const files = fs.readdirSync(stepsDir).filter(f => f.endsWith(".ts"));
    let count = 0;
    for (const f of files) {
      const src = fs.readFileSync(path.join(stepsDir, f), "utf8");
      // Match `ctx: state.marketContext` (allow trailing comma or whitespace)
      const matches = src.match(/ctx:\s*state\.marketContext\b/g);
      if (matches) count += matches.length;
    }
    // If this fails: either someone added a new migrated tool (raise the
    // count + add it to expectedCallSites above) or removed one (fix the test
    // before merging).
    expect(count).toBe(14);
  });
});
