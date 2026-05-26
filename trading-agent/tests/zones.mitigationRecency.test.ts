import { describe, it, expect } from "vitest";
import { detectMitigationBlock } from "../src/tools/zones/detectMitigationBlock.js";
import type { OHLC, Zone } from "../src/types.js";

/**
 * Phase 6 D4 (2026-05-17): mitigation-block recency derivation.
 * Verifies that detectMitigationBlock surfaces `polarityFlippedRecentlyAt`
 * and `breakAgeMinutes` against the last candle in the input.
 */

function candle(index: number, isoMin: number, ohlc: { o: number; h: number; l: number; c: number }): OHLC {
  return {
    open: ohlc.o,
    high: ohlc.h,
    low: ohlc.l,
    close: ohlc.c,
    volume: 1000,
    timestamp: new Date(Date.UTC(2026, 4, 17, 12, isoMin, 0)).toISOString(),
    index,
  };
}

function zone(high: number, low: number, type: Zone["type"] = "resistance"): Zone {
  return {
    high,
    low,
    type,
    timeframe: "15min",
    strength: 7,
    status: "BROKEN",
    formedAt: new Date(Date.UTC(2026, 4, 17, 11, 0, 0)).toISOString(),
  } as Zone;
}

describe("D4: mitigation-block recency", () => {
  it("flags polarityFlippedRecentlyAt when break is within window", () => {
    // Break at minute 50, last candle at minute 70 → age = 20 min, default window = 60 → recent.
    const c = [
      candle(0, 0, { o: 1.0990, h: 1.0995, l: 1.0985, c: 1.0992 }),
      candle(1, 30, { o: 1.0992, h: 1.0998, l: 1.0988, c: 1.0995 }),
      candle(2, 50, { o: 1.0995, h: 1.1030, l: 1.0993, c: 1.1025 }), // break above 1.1020
      candle(3, 60, { o: 1.1025, h: 1.1028, l: 1.1015, c: 1.1019 }), // retest
      candle(4, 70, { o: 1.1019, h: 1.1035, l: 1.1017, c: 1.1032 }), // reject
    ];
    const res = detectMitigationBlock({
      brokenZone: zone(1.1020, 1.1000),
      candles: c,
      breakDirection: "bullish",
    });
    expect(res.mitigationBlock).not.toBeNull();
    expect(res.mitigationBlock!.breakAgeMinutes).toBe(20);
    expect(res.mitigationBlock!.polarityFlippedRecentlyAt).toBe(c[2].timestamp);
  });

  it("nulls polarityFlippedRecentlyAt when break is older than window", () => {
    // Custom window = 5 min, break at 0, last at 70 → age = 70 > 5 → not recent.
    const c = [
      candle(0, 0, { o: 1.0995, h: 1.1030, l: 1.0993, c: 1.1025 }), // break (index 0)
      candle(1, 30, { o: 1.1025, h: 1.1028, l: 1.1015, c: 1.1019 }),
      candle(2, 70, { o: 1.1019, h: 1.1035, l: 1.1017, c: 1.1032 }),
    ];
    const res = detectMitigationBlock({
      brokenZone: zone(1.1020, 1.1000),
      candles: c,
      breakDirection: "bullish",
      recentWindowMinutes: 5,
    });
    expect(res.mitigationBlock).not.toBeNull();
    expect(res.mitigationBlock!.breakAgeMinutes).toBe(70);
    expect(res.mitigationBlock!.polarityFlippedRecentlyAt).toBeNull();
  });

  it("returns null fields when timestamps are unparseable", () => {
    const c: OHLC[] = [
      { open: 1.0995, high: 1.1030, low: 1.0993, close: 1.1025, volume: 0, timestamp: "not-a-date", index: 0 },
      { open: 1.1025, high: 1.1028, low: 1.1015, close: 1.1019, volume: 0, timestamp: "not-a-date", index: 1 },
      { open: 1.1019, high: 1.1035, low: 1.1017, close: 1.1032, volume: 0, timestamp: "not-a-date", index: 2 },
    ];
    const res = detectMitigationBlock({
      brokenZone: zone(1.1020, 1.1000),
      candles: c,
      breakDirection: "bullish",
    });
    expect(res.mitigationBlock).not.toBeNull();
    expect(res.mitigationBlock!.breakAgeMinutes).toBeNull();
    expect(res.mitigationBlock!.polarityFlippedRecentlyAt).toBeNull();
  });
});
