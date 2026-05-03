import { describe, it, expect } from "vitest";
import { computeDailyMetrics } from "../src/critic/layers/drift/snapshotter.js";
import type { WalEvent, WalTradeCompleted } from "../src/critic/wal/types.js";

const DAY = "2025-01-01";

function t(over: Partial<WalTradeCompleted>): WalTradeCompleted {
  return {
    kind: "trade_completed", symbol: "EURUSD",
    setupId: "s", tradeId: `tr-${Math.random()}`, direction: "long",
    entryPrice: 1.1000, exitPrice: 1.1010, outcome: "win",
    entryTime: `${DAY}T00:00:00Z`, exitTime: `${DAY}T01:00:00Z`,
    holdDurationMs: 3_600_000,
    maxFavorableExcursion: 0.0020, maxAdverseExcursion: 0.0001,
    managementActions: [], setupType: "trend", score: 0.7, pnlPips: 10,
    eventId: "e", ts: `${DAY}T01:00:00Z`, runId: "r",
    ...over,
  };
}

describe("critic/layers/drift/snapshotter — computeDailyMetrics", () => {
  it("emits no rows when there are no trades", () => {
    expect(computeDailyMetrics(DAY, [])).toEqual([]);
  });

  it("aggregates win_rate per (setupType, symbol)", () => {
    const events: WalEvent[] = [
      t({ setupType: "trend", symbol: "EURUSD", outcome: "win" }),
      t({ setupType: "trend", symbol: "EURUSD", outcome: "win" }),
      t({ setupType: "trend", symbol: "EURUSD", outcome: "loss" }),
      t({ setupType: "reversal", symbol: "USDJPY", outcome: "loss" }),
    ];
    const rows = computeDailyMetrics(DAY, events).filter((r) => r.metric === "win_rate");
    const trend = rows.find((r) => r.bucket.setupType === "trend" && r.bucket.symbol === "EURUSD");
    const rev = rows.find((r) => r.bucket.setupType === "reversal");
    expect(trend?.n).toBe(3);
    expect(trend?.value).toBeCloseTo(2 / 3, 4);
    expect(rev?.value).toBe(0);
  });

  it("computes avg_pnl_pips per bucket", () => {
    const events: WalEvent[] = [
      t({ setupType: "trend", symbol: "EURUSD", pnlPips: 10 }),
      t({ setupType: "trend", symbol: "EURUSD", pnlPips: 30 }),
    ];
    const row = computeDailyMetrics(DAY, events)
      .find((r) => r.metric === "avg_pnl_pips");
    expect(row?.value).toBe(20);
    expect(row?.n).toBe(2);
  });

  it("mfe_realised_ratio: wins only, per setupType", () => {
    const events: WalEvent[] = [
      t({ setupType: "trend", outcome: "win", entryPrice: 1.1, exitPrice: 1.105, maxFavorableExcursion: 0.010 }),
      t({ setupType: "trend", outcome: "loss", entryPrice: 1.1, exitPrice: 1.095 }),
      t({ setupType: "breakout", outcome: "win", entryPrice: 1.1, exitPrice: 1.108, maxFavorableExcursion: 0.008 }),
    ];
    const rows = computeDailyMetrics(DAY, events).filter((r) => r.metric === "mfe_realised_ratio");
    const trend = rows.find((r) => r.bucket.setupType === "trend");
    const bko = rows.find((r) => r.bucket.setupType === "breakout");
    expect(trend?.n).toBe(1);
    expect(trend?.value).toBeCloseTo(0.005 / 0.010, 4);
    expect(bko?.value).toBeCloseTo(1.0, 4);
  });

  it("avg_slippage_abs: only trades with M2 fields", () => {
    const events: WalEvent[] = [
      t({ symbol: "EURUSD", requestedPrice: 1.1000, filledPrice: 1.1005 }),
      t({ symbol: "EURUSD", requestedPrice: 1.1000, filledPrice: 1.0997 }),
      t({ symbol: "EURUSD" }),                    // no M2 fields — skipped
      t({ symbol: "USDJPY", requestedPrice: 150, filledPrice: 150.02 }),
    ];
    const rows = computeDailyMetrics(DAY, events).filter((r) => r.metric === "avg_slippage_abs");
    const eur = rows.find((r) => r.bucket.symbol === "EURUSD");
    const jpy = rows.find((r) => r.bucket.symbol === "USDJPY");
    expect(eur?.n).toBe(2);
    expect(eur?.value).toBeCloseTo((0.0005 + 0.0003) / 2, 6);
    expect(jpy?.n).toBe(1);
  });

  it("bucket keys are sorted so equivalent buckets dedupe", () => {
    const rows = computeDailyMetrics(DAY, [
      t({ setupType: "trend", symbol: "EURUSD" }),
    ]);
    for (const r of rows) {
      const keys = Object.keys(r.bucket);
      expect(keys).toEqual([...keys].sort());
    }
  });
});
