import { describe, it, expect } from "vitest";
import { groupEvents } from "../src/critic/layers/invariants/rule.js";
import { getRuleById } from "../src/critic/layers/invariants/catalog.js";
import type { WalTradeCompleted } from "../src/critic/wal/types.js";

const RUN = "run-oq-test";

function trade(over: Partial<WalTradeCompleted>): WalTradeCompleted {
  return {
    kind: "trade_completed", symbol: "EURUSD",
    setupId: "su", tradeId: "tr", direction: "long",
    entryPrice: 1.1000, exitPrice: 1.1005, outcome: "win",
    entryTime: "2025-01-01T00:00:00Z", exitTime: "2025-01-01T01:00:00Z",
    holdDurationMs: 3_600_000,
    maxFavorableExcursion: 0.0005, maxAdverseExcursion: 0.0001,
    managementActions: [], setupType: "trend", score: 0.7, pnlPips: 5,
    eventId: `oq-${Math.random()}`, ts: "2025-01-01T01:00:00Z", runId: RUN,
    ...over,
  };
}

describe("critic/invariants/outcome — trailed_too_tight", () => {
  const rule = getRuleById("trailed_too_tight")!;

  it("fires when MFE >= 3x realised AND realised <= 40% of MFE", () => {
    const bundle = groupEvents(RUN, [trade({
      entryPrice: 1.1000, exitPrice: 1.1005,   // realised = 5 pips
      maxFavorableExcursion: 0.0020,           // 20 pips → ratio 0.25, 4x
    })]);
    expect(rule.detect(bundle).length).toBe(1);
  });

  it("silent when realised > 40% of MFE", () => {
    const bundle = groupEvents(RUN, [trade({
      entryPrice: 1.1000, exitPrice: 1.1015,   // 15 pips
      maxFavorableExcursion: 0.0030,           // 30 pips → ratio 0.5
    })]);
    expect(rule.detect(bundle)).toEqual([]);
  });

  it("silent on losses", () => {
    const bundle = groupEvents(RUN, [trade({
      outcome: "loss", entryPrice: 1.1000, exitPrice: 1.0990,
      maxFavorableExcursion: 0.0030,
    })]);
    expect(rule.detect(bundle)).toEqual([]);
  });
});

describe("critic/invariants/outcome — worst_tick_entry", () => {
  const rule = getRuleById("worst_tick_entry")!;

  it("fires when fill slips adverse AND MAE >= 20% of realised", () => {
    const bundle = groupEvents(RUN, [trade({
      direction: "long",
      requestedPrice: 1.1000, filledPrice: 1.1005,  // +5 pips against long = adverse
      entryPrice: 1.1005, exitPrice: 1.1025,        // realised = 20 pips
      maxAdverseExcursion: 0.0008,                  // 8 pips MAE = 40% realised
    })]);
    expect(rule.detect(bundle).length).toBe(1);
  });

  it("fires for shorts with adverse slippage", () => {
    const bundle = groupEvents(RUN, [trade({
      direction: "short",
      requestedPrice: 1.1000, filledPrice: 1.0995,  // lower fill = adverse for short
      entryPrice: 1.0995, exitPrice: 1.0975,
      maxAdverseExcursion: 0.0008,
    })]);
    expect(rule.detect(bundle).length).toBe(1);
  });

  it("silent when fill is favorable", () => {
    const bundle = groupEvents(RUN, [trade({
      direction: "long",
      requestedPrice: 1.1000, filledPrice: 1.0998,  // better fill for long
      entryPrice: 1.0998, exitPrice: 1.1020,
      maxAdverseExcursion: 0.0008,
    })]);
    expect(rule.detect(bundle)).toEqual([]);
  });

  it("silent when M2 fields missing", () => {
    const bundle = groupEvents(RUN, [trade({
      entryPrice: 1.1000, exitPrice: 1.1020, maxAdverseExcursion: 0.0008,
    })]);
    expect(rule.detect(bundle)).toEqual([]);
  });

  it("silent when MAE < 20% of realised", () => {
    const bundle = groupEvents(RUN, [trade({
      direction: "long",
      requestedPrice: 1.1000, filledPrice: 1.1005,
      entryPrice: 1.1005, exitPrice: 1.1055,        // realised 50 pips
      maxAdverseExcursion: 0.0005,                  // 5 pips = 10% realised
    })]);
    expect(rule.detect(bundle)).toEqual([]);
  });
});
