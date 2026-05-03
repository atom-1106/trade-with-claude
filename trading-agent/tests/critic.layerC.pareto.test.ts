/**
 * Layer C — Pareto + maxTrials behaviour in `sweepScoreThreshold`.
 *
 * Pure tests over crafted WAL events. Validates:
 *   - paretoFrontier dominates correctly.
 *   - selectBy: "pareto" prefers higher trade-count when expectancies are
 *     within the configured tolerance.
 *   - maxTrials caps the candidate grid and sets `trialsTruncated`.
 *   - The current threshold is always present in the candidate set even
 *     when truncation would have removed it.
 */
import { describe, it, expect } from "vitest";
import {
  sweepScoreThreshold,
  paretoFrontier,
  type ThresholdOutcome,
} from "../src/critic/layers/counterfactual/paramSweep.js";
import type { WalEvent } from "../src/critic/wal/types.js";

function completed(score: number, pnlPips: number, i: number): WalEvent {
  return {
    kind: "trade_completed",
    symbol: "EURUSD",
    setupId: "s",
    tradeId: `t-${i}-${Math.random().toString(36).slice(2, 6)}`,
    direction: "long",
    entryPrice: 1.1,
    exitPrice: 1.1 + pnlPips * 0.0001,
    outcome: pnlPips >= 0 ? "win" : "loss",
    entryTime: "2025-06-01T10:00:00Z",
    exitTime: "2025-06-01T11:00:00Z",
    holdDurationMs: 1,
    maxFavorableExcursion: 0.001,
    maxAdverseExcursion: 0.0005,
    managementActions: [],
    setupType: "trend",
    score,
    pnlPips,
    ts: "2025-06-01T11:00:00Z",
    runId: `r-${i}`,
  } as WalEvent;
}

describe("critic/layers/counterfactual/paramSweep — paretoFrontier", () => {
  it("returns all points when none dominate each other", () => {
    const cs: ThresholdOutcome[] = [
      { threshold: 0.3, trades: 100, wins: 50, winRate: 0.5, totalPips: 100, expectancyPips: 1 },
      { threshold: 0.5, trades: 50,  wins: 30, winRate: 0.6, totalPips: 100, expectancyPips: 2 },
      { threshold: 0.7, trades: 20,  wins: 14, winRate: 0.7, totalPips: 80,  expectancyPips: 4 },
    ];
    expect(paretoFrontier(cs).length).toBe(3);
  });

  it("removes dominated points", () => {
    const cs: ThresholdOutcome[] = [
      { threshold: 0.3, trades: 100, wins: 50, winRate: 0.5, totalPips: 100, expectancyPips: 1 },
      { threshold: 0.4, trades: 80,  wins: 40, winRate: 0.5, totalPips: 80,  expectancyPips: 1 }, // dominated
      { threshold: 0.7, trades: 20,  wins: 14, winRate: 0.7, totalPips: 80,  expectancyPips: 4 },
    ];
    const f = paretoFrontier(cs);
    const ts = f.map((c) => c.threshold).sort((a, b) => a - b);
    expect(ts).toEqual([0.3, 0.7]);
  });
});

describe("critic/layers/counterfactual/paramSweep — selectBy", () => {
  // Build a synthetic distribution: low scores produce mostly losers; high
  // scores produce mostly winners. The expectancy ramp peaks at 0.85 with
  // few trades; 0.5 has many trades with slightly lower expectancy.
  const events: WalEvent[] = [];
  // 60 losers at score 0.4 (pnl -5)
  for (let i = 0; i < 60; i++) events.push(completed(0.4, -5, i));
  // 60 winners at score 0.6 (pnl +5)
  for (let i = 0; i < 60; i++) events.push(completed(0.6, 5, 100 + i));
  // 6 big winners at score 0.85 (pnl +30) — high expectancy, low N
  for (let i = 0; i < 6; i++) events.push(completed(0.85, 30, 200 + i));

  it("default expectancy mode picks the highest-expectancy threshold", () => {
    const r = sweepScoreThreshold(events, { current: 0.5, minTrades: 5, step: 0.05 });
    // The 0.85-cohort yields ~30 pips/trade vs ~7 for the 0.6 cohort.
    expect(r.bestAltByExpectancy?.expectancyPips).toBeGreaterThan(20);
    expect(r.bestAltByExpectancy?.threshold).toBeGreaterThanOrEqual(0.65);
  });

  it("pareto mode prefers higher-trade-count when expectancies are close", () => {
    // Tolerance huge → frontier candidates with most trades wins.
    const r = sweepScoreThreshold(events, {
      current: 0.5, minTrades: 5, step: 0.05,
      selectBy: "pareto", paretoExpectancyTolerance: 100,
    });
    // All eligible candidates considered "tied" → highest trade-count wins.
    expect(r.bestAltByExpectancy?.trades).toBeGreaterThan(60);
  });

  it("paretoFrontier is exposed on the result", () => {
    const r = sweepScoreThreshold(events, { current: 0.5, minTrades: 5, step: 0.05 });
    expect(r.paretoFrontier.length).toBeGreaterThan(0);
    // Frontier must be a subset of candidates.
    for (const f of r.paretoFrontier) {
      expect(r.candidates.some((c) => c.threshold === f.threshold)).toBe(true);
    }
  });
});

describe("critic/layers/counterfactual/paramSweep — maxTrials", () => {
  const events: WalEvent[] = [];
  for (let i = 0; i < 60; i++) events.push(completed(0.5 + (i % 10) / 100, 1, i));

  it("truncates the candidate grid and flags trialsTruncated", () => {
    const r = sweepScoreThreshold(events, {
      current: 0.5, minTrades: 1, step: 0.01, min: 0.3, max: 0.95,
      maxTrials: 8,
    });
    expect(r.trialsTruncated).toBe(true);
    // 8 truncated + the current threshold preserved → at most 9
    expect(r.candidates.length).toBeLessThanOrEqual(9);
    expect(r.candidates.some((c) => Math.abs(c.threshold - 0.5) < 1e-9)).toBe(true);
  });

  it("leaves grid alone when maxTrials >= grid size", () => {
    const r = sweepScoreThreshold(events, {
      current: 0.5, minTrades: 1, step: 0.05,
      maxTrials: 1000,
    });
    expect(r.trialsTruncated).toBeFalsy();
  });
});
