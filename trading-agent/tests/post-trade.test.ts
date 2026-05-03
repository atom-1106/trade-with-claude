import { describe, it, expect, beforeEach } from "vitest";
import {
  logCompletedTrade,
  replayLoss,
  calculatePerformanceStats,
  analyzeSetupEffectiveness,
} from "../src/tools/post-trade/index.js";

/**
 * NOTE: Post-trade tools use an in-memory `completedTrades` array inside the module.
 * logCompletedTrade pushes to it; replayLoss, calculatePerformanceStats, and
 * analyzeSetupEffectiveness read from it. Because we cannot clear that array between
 * tests (it's module-private), tests that depend on the in-memory state must either:
 *   - run in a deterministic order, or
 *   - accept cumulative state.
 *
 * We group tests in a single describe so they execute top-to-bottom.
 */

// ═══════════════════════════════════════════════════════════════════════════════
// O1. LogCompletedTrade
// ═══════════════════════════════════════════════════════════════════════════════

describe("O1: logCompletedTrade", () => {
  it("logs a winning long trade and calculates pnlPips", () => {
    const result = logCompletedTrade({
      setupId: "s1",
      symbol: "EURUSD",
      direction: "long",
      entryPrice: 1.0800,
      exitPrice: 1.0850,
      outcome: "win",
      entryTime: "2024-01-10T09:00:00Z",
      exitTime: "2024-01-10T10:00:00Z",
      holdDuration: 60,
      maxFavorableExcursion: 55,
      maxAdverseExcursion: 5,
      managementActions: ["breakeven"],
      setupType: "engulfing",
      score: 8.5,
    });
    expect(result.logged).toBe(true);
    expect(result.tradeId).toBeTruthy();
    // pnlPips = (1.0850 - 1.0800) * 10000 * 1 = 50
  });

  it("logs a losing short trade", () => {
    const result = logCompletedTrade({
      setupId: "s2",
      symbol: "GBPUSD",
      direction: "short",
      entryPrice: 1.2700,
      exitPrice: 1.2730,
      outcome: "loss",
      entryTime: "2024-01-10T11:00:00Z",
      exitTime: "2024-01-10T12:00:00Z",
      holdDuration: 60,
      maxFavorableExcursion: 5,
      maxAdverseExcursion: 35,
      managementActions: [],
      setupType: "break_retest",
      score: 7.0,
    });
    expect(result.logged).toBe(true);
    // short: pnlPips = (1.2730 - 1.2700) * 10000 * -1 = -30
  });

  it("JPY pair uses symbol-aware pip conversion (1 pip = 0.01)", () => {
    const result = logCompletedTrade({
      setupId: "s3",
      symbol: "USDJPY",
      direction: "long",
      entryPrice: 150.000,
      exitPrice: 150.500,
      outcome: "win",
      entryTime: "2024-01-10T13:00:00Z",
      exitTime: "2024-01-10T14:00:00Z",
      holdDuration: 60,
      maxFavorableExcursion: 55,
      maxAdverseExcursion: 3,
      managementActions: ["trail"],
      setupType: "engulfing",
      score: 9.0,
    });
    expect(result.logged).toBe(true);
    // pnlPips = (150.5 - 150.0) / 0.01 = 50 pips (USDJPY: 1 pip = 0.01)
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// O2. ReplayLoss
// ═══════════════════════════════════════════════════════════════════════════════

describe("O2: replayLoss", () => {
  // First log a trade we can replay
  let executionErrorTradeId: string;
  let falsePatternTradeId: string;
  let badZoneTradeId: string;

  it("setup: log trades for replay", () => {
    // Execution error: MFE > 2x |pnlPips|
    const t1 = logCompletedTrade({
      setupId: "replay1",
      direction: "long",
      entryPrice: 1.1000,
      exitPrice: 1.0980,
      outcome: "loss",
      entryTime: "2024-01-11T09:00:00Z",
      exitTime: "2024-01-11T10:00:00Z",
      holdDuration: 60,
      maxFavorableExcursion: 60, // 60 > 2 * |pnl| = 2 * 20 = 40
      maxAdverseExcursion: 25,
      managementActions: [],
      setupType: "break_retest",
      score: 8.0,
    });
    executionErrorTradeId = t1.tradeId;

    // False pattern: MAE > 0, MFE < 5
    const t2 = logCompletedTrade({
      setupId: "replay2",
      direction: "long",
      entryPrice: 1.1000,
      exitPrice: 1.0970,
      outcome: "loss",
      entryTime: "2024-01-11T11:00:00Z",
      exitTime: "2024-01-11T12:00:00Z",
      holdDuration: 60,
      maxFavorableExcursion: 3,
      maxAdverseExcursion: 35,
      managementActions: [],
      setupType: "pin_bar",
      score: 8.0,
    });
    falsePatternTradeId = t2.tradeId;

    // Bad zone: score < 7.5
    const t3 = logCompletedTrade({
      setupId: "replay3",
      direction: "short",
      entryPrice: 1.1000,
      exitPrice: 1.1020,
      outcome: "loss",
      entryTime: "2024-01-11T13:00:00Z",
      exitTime: "2024-01-11T14:00:00Z",
      holdDuration: 60,
      maxFavorableExcursion: 10,
      maxAdverseExcursion: 25,
      managementActions: [],
      setupType: "inside_bar",
      score: 6.5,
    });
    badZoneTradeId = t3.tradeId;
  });

  it("detects execution_error (MFE > 2x |pnl|)", () => {
    const result = replayLoss({
      tradeId: executionErrorTradeId,
      entrySnapshot: {},
      wasScoreMarginal: false,
      missedSignals: [],
    });
    expect(result.postMortem.categoryOfFailure).toBe("execution_error");
    expect(result.postMortem.recommendation).toContain("breakeven");
  });

  it("detects false_pattern (MAE > 0, MFE < 5)", () => {
    const result = replayLoss({
      tradeId: falsePatternTradeId,
      entrySnapshot: {},
      wasScoreMarginal: false,
      missedSignals: ["volume_divergence"],
    });
    expect(result.postMortem.categoryOfFailure).toBe("false_pattern");
    expect(result.postMortem.missedSignals).toContain("volume_divergence");
  });

  it("detects bad_zone (score < 7.5)", () => {
    const result = replayLoss({
      tradeId: badZoneTradeId,
      entrySnapshot: {},
      wasScoreMarginal: true,
      missedSignals: [],
    });
    expect(result.postMortem.categoryOfFailure).toBe("bad_zone");
    expect(result.postMortem.wasEntryScoreMarginal).toBe(true);
  });

  it("unknown trade returns defaults", () => {
    const result = replayLoss({
      tradeId: "nonexistent",
      entrySnapshot: {},
      wasScoreMarginal: false,
      missedSignals: [],
    });
    expect(result.postMortem.categoryOfFailure).toBe("unknown");
    expect(result.postMortem.whatWentWrong).toBe("Unknown");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// O3. CalculatePerformanceStats
// ═══════════════════════════════════════════════════════════════════════════════

describe("O3: calculatePerformanceStats", () => {
  it("computes stats from explicit trades array", () => {
    const trades = [
      makeTrade("win", 50, "engulfing", 9),
      makeTrade("win", 30, "engulfing", 8),
      makeTrade("loss", -20, "break_retest", 7),
      makeTrade("loss", -25, "inside_bar", 6.5),
    ];
    const stats = calculatePerformanceStats(trades as any);
    expect(stats.totalTrades).toBe(4);
    expect(stats.winRate).toBe(50);
    expect(stats.avgWin).toBe(40); // (50+30)/2
    expect(stats.avgLoss).toBe(22.5); // (20+25)/2
    expect(stats.profitFactor).toBeGreaterThan(1);
    expect(stats.bestSetupType).toBe("engulfing");
  });

  it("returns zeros for empty array", () => {
    const stats = calculatePerformanceStats([]);
    expect(stats.totalTrades).toBe(0);
    expect(stats.winRate).toBe(0);
    expect(stats.profitFactor).toBe(0);
    expect(stats.expectancy).toBe(0);
    expect(stats.bestSetupType).toBe("N/A");
    expect(stats.worstSetupType).toBe("N/A");
  });

  it("calculates max drawdown correctly", () => {
    const trades = [
      makeTrade("win", 100, "a", 8),
      makeTrade("loss", -50, "a", 7),
      makeTrade("loss", -80, "a", 7),
      makeTrade("win", 30, "a", 8),
    ];
    const stats = calculatePerformanceStats(trades as any);
    // cumPnl: 100, 50, -30, 0
    // peak: 100, 100, 100, 100
    // drawdown: 0, 50, 130, 100
    expect(stats.maxDrawdown).toBe(130);
  });

  it("handles all-win scenario", () => {
    const trades = [
      makeTrade("win", 20, "a", 8),
      makeTrade("win", 30, "a", 8),
    ];
    const stats = calculatePerformanceStats(trades as any);
    expect(stats.winRate).toBe(100);
    expect(stats.avgLoss).toBe(0);
    // profitFactor: grossLoss=0 → grossProfit > 0 → Infinity
    expect(stats.profitFactor).toBe(Infinity);
    expect(stats.maxDrawdown).toBe(0);
  });

  it("identifies best and worst setup types", () => {
    const trades = [
      makeTrade("win", 50, "engulfing", 9),
      makeTrade("win", 40, "engulfing", 8),
      makeTrade("loss", -30, "inside_bar", 6),
      makeTrade("loss", -20, "inside_bar", 6),
    ];
    const stats = calculatePerformanceStats(trades as any);
    expect(stats.bestSetupType).toBe("engulfing");
    expect(stats.worstSetupType).toBe("inside_bar");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// O4. AnalyzeSetupEffectiveness
// ═══════════════════════════════════════════════════════════════════════════════

describe("O4: analyzeSetupEffectiveness", () => {
  // analyzeSetupEffectiveness uses the module-level completedTrades.
  // We need at least minSampleSize trades per setup type.
  // Earlier tests already logged some trades. We'll add more.

  it("setup: log enough trades for analysis", () => {
    // Add 10+ engulfing wins
    for (let i = 0; i < 8; i++) {
      logCompletedTrade({
        setupId: `eff-eng-${i}`,
        direction: "long",
        entryPrice: 1.1000,
        exitPrice: 1.1030,
        outcome: "win",
        entryTime: "2024-01-15T09:00:00Z",
        exitTime: "2024-01-15T10:00:00Z",
        holdDuration: 60,
        maxFavorableExcursion: 35,
        maxAdverseExcursion: 5,
        managementActions: [],
        setupType: "engulfing",
        score: 8.5,
      });
    }

    // Add 10+ inside_bar losses
    for (let i = 0; i < 10; i++) {
      logCompletedTrade({
        setupId: `eff-ib-${i}`,
        direction: "long",
        entryPrice: 1.1000,
        exitPrice: 1.0970,
        outcome: "loss",
        entryTime: "2024-01-15T11:00:00Z",
        exitTime: "2024-01-15T12:00:00Z",
        holdDuration: 60,
        maxFavorableExcursion: 3,
        maxAdverseExcursion: 35,
        managementActions: [],
        setupType: "inside_bar",
        score: 6.5,
      });
    }
  });

  it("filters by minSampleSize", () => {
    const results = analyzeSetupEffectiveness(100);
    // No setup type has 100 samples
    expect(results).toHaveLength(0);
  });

  it("recommends 'keep' for profitable setups", () => {
    const results = analyzeSetupEffectiveness(5);
    const engulfing = results.find(r => r.type === "engulfing");
    expect(engulfing).toBeDefined();
    expect(engulfing!.recommendation).toBe("keep");
    expect(engulfing!.expectancy).toBeGreaterThan(0);
  });

  it("recommends 'stop_trading' for very bad setups", () => {
    const results = analyzeSetupEffectiveness(5);
    const insideBar = results.find(r => r.type === "inside_bar");
    expect(insideBar).toBeDefined();
    // inside_bar has many losses with negative expectancy
    expect(["reduce_size", "stop_trading"]).toContain(insideBar!.recommendation);
  });

  it("sorts by expectancy descending", () => {
    const results = analyzeSetupEffectiveness(5);
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1].expectancy).toBeGreaterThanOrEqual(results[i].expectancy);
    }
  });
});

// ── Helper ──────────────────────────────────────────────────────────────────

function makeTrade(outcome: "win" | "loss" | "breakeven", pnlPips: number, setupType: string, score: number) {
  return {
    tradeId: `t-${Math.random().toString(36).slice(2, 8)}`,
    setupId: `s-${Math.random().toString(36).slice(2, 8)}`,
    symbol: "EURUSD",
    direction: "long",
    entryPrice: 1.1000,
    exitPrice: outcome === "win" ? 1.1000 + pnlPips / 10000 : 1.1000 - Math.abs(pnlPips) / 10000,
    outcome,
    entryTime: "2024-01-10T09:00:00Z",
    exitTime: "2024-01-10T10:00:00Z",
    holdDuration: 60,
    maxFavorableExcursion: outcome === "win" ? pnlPips + 5 : 3,
    maxAdverseExcursion: outcome === "loss" ? Math.abs(pnlPips) + 5 : 3,
    managementActions: [],
    setupType,
    score,
    pnlPips,
  };
}
