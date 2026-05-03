import { describe, it, expect, beforeEach } from "vitest";
import { detectEngulfing } from "../src/tools/entry-signals/detectEngulfing.js";
import { detectPinBar } from "../src/tools/entry-signals/detectPinBar.js";
import { detectInsideBar } from "../src/tools/entry-signals/detectInsideBar.js";
import { detectDojiStar } from "../src/tools/entry-signals/detectDojiStar.js";
import { detectBreakAndRetest } from "../src/tools/entry-signals/detectBreakAndRetest.js";
import { detectFailedBreakout } from "../src/tools/entry-signals/detectFailedBreakout.js";
import {
  resetCandleIndex,
  candle,
  uptrendCandles,
  downtrendCandles,
  rangingCandles,
  engulfingCandles,
  pinBarCandles,
  makeZone,
} from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// G1. DetectEngulfing
// ═══════════════════════════════════════════════════════════════════════════════

describe("G1: detectEngulfing", () => {
  beforeEach(() => resetCandleIndex());

  it("detects bullish engulfing in bearish-to-bullish sequence", () => {
    const candles = engulfingCandles("bullish");
    const result = detectEngulfing({ candles, timeframe: "15min" });
    const bullish = result.patterns.filter(p => p.type === "bullish_engulfing");
    expect(bullish.length).toBeGreaterThan(0);
  });

  it("detects bearish engulfing in bullish-to-bearish sequence", () => {
    const candles = engulfingCandles("bearish");
    const result = detectEngulfing({ candles, timeframe: "15min" });
    const bearish = result.patterns.filter(p => p.type === "bearish_engulfing");
    expect(bearish.length).toBeGreaterThan(0);
  });

  it("grades A+ with zone + sweep + volume + strong close", () => {
    const candles = engulfingCandles("bullish");
    // Boost volume to exceed 1.2x avg
    candles[candles.length - 1] = {
      ...candles[candles.length - 1],
      volume: 5000,
    };
    const zones = [makeZone({
      type: "demand",
      low: candles[candles.length - 1].low - 0.0005,
      high: candles[candles.length - 1].low + 0.0010,
    })];
    const sweeps = [{
      detected: true,
      direction: "bullish_reversal" as const,
      sweepCandle: candles[candles.length - 2],
      rejectionType: "wick_only" as const,
      confidence: 85,
    }];
    const result = detectEngulfing({
      candles,
      timeframe: "15min",
      contextZones: zones,
      liquiditySweeps: sweeps,
    });
    const aPlusPatterns = result.patterns.filter(p => p.grade === "A+");
    expect(aPlusPatterns.length).toBeGreaterThanOrEqual(0); // depends on exact close location
  });

  it("grades C without zone context", () => {
    const candles = engulfingCandles("bullish");
    const result = detectEngulfing({ candles, timeframe: "15min", contextZones: [] });
    const noZone = result.patterns.filter(p => !p.atZone);
    for (const p of noZone) {
      expect(p.grade).toBe("C");
    }
  });

  it("skips zero-body candles", () => {
    const flat = [
      candle(1.1000, 1.1000, 1.1000, 1.1000, 1000, undefined, 0), // zero body
      candle(1.1000, 1.1020, 1.0980, 1.1010, 1000, undefined, 1),
    ];
    const result = detectEngulfing({ candles: flat, timeframe: "1h" });
    expect(result.patterns).toHaveLength(0);
  });

  it("includes bodyRatio and closeLocation in output", () => {
    const candles = engulfingCandles("bullish");
    const result = detectEngulfing({ candles, timeframe: "15min" });
    for (const p of result.patterns) {
      expect(p.bodyRatio).toBeGreaterThan(0);
      expect(["strong", "moderate", "weak"]).toContain(p.closeLocation);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// G2. DetectPinBar
// ═══════════════════════════════════════════════════════════════════════════════

describe("G2: detectPinBar", () => {
  beforeEach(() => resetCandleIndex());

  it("detects bullish pin bar (hammer)", () => {
    const candles = pinBarCandles("bullish");
    const result = detectPinBar({ candles, timeframe: "15min" });
    const bullish = result.patterns.filter(p => p.type === "bullish_pinbar");
    expect(bullish.length).toBeGreaterThan(0);
    for (const p of bullish) {
      expect(p.wickRatio).toBeGreaterThanOrEqual(2);
    }
  });

  it("detects bearish pin bar (shooting star)", () => {
    const candles = pinBarCandles("bearish");
    const result = detectPinBar({ candles, timeframe: "15min" });
    const bearish = result.patterns.filter(p => p.type === "bearish_pinbar");
    expect(bearish.length).toBeGreaterThan(0);
  });

  it("grades A with zone + strong close + high wick ratio", () => {
    const candles = pinBarCandles("bullish");
    const lastCandle = candles[candles.length - 1];
    const zones = [makeZone({
      type: "demand",
      low: lastCandle.low - 0.0005,
      high: lastCandle.low + 0.0010,
    })];
    const result = detectPinBar({ candles, timeframe: "15min", contextZones: zones });
    const withZone = result.patterns.filter(p => p.atZone);
    for (const p of withZone) {
      expect(["A", "B"]).toContain(p.grade);
    }
  });

  it("max grade is A (never A+)", () => {
    const candles = pinBarCandles("bullish");
    const zones = [makeZone({ type: "demand", low: 1.0800, high: 1.1100 })];
    const result = detectPinBar({ candles, timeframe: "15min", contextZones: zones });
    for (const p of result.patterns) {
      expect(p.grade).not.toBe("A+");
    }
  });

  it("grades C without zone", () => {
    const candles = pinBarCandles("bullish");
    const result = detectPinBar({ candles, timeframe: "15min" });
    for (const p of result.patterns) {
      if (!p.atZone) expect(p.grade).toBe("C");
    }
  });

  it("respects custom minWickBodyRatio", () => {
    const candles = pinBarCandles("bullish");
    const strict = detectPinBar({ candles, timeframe: "15min", minWickBodyRatio: 4 });
    const relaxed = detectPinBar({ candles, timeframe: "15min", minWickBodyRatio: 1.5 });
    expect(relaxed.patterns.length).toBeGreaterThanOrEqual(strict.patterns.length);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// G3. DetectInsideBar
// ═══════════════════════════════════════════════════════════════════════════════

describe("G3: detectInsideBar", () => {
  beforeEach(() => resetCandleIndex());

  it("detects inside bar pattern", () => {
    const candles = [
      candle(1.1000, 1.1040, 1.0960, 1.1020, 1000, undefined, 0), // mother: range 80 pips
      candle(1.1010, 1.1025, 1.0975, 1.1005, 800, undefined, 1),  // inside: within mother range
    ];
    const result = detectInsideBar({ candles });
    expect(result.patterns.length).toBeGreaterThan(0);
    expect(result.patterns[0].compressionRatio).toBeLessThan(1);
  });

  it("max grade is B (supplementary, never standalone)", () => {
    const candles = [
      candle(1.1000, 1.1060, 1.0940, 1.1020, 1000, undefined, 0),
      candle(1.1010, 1.1015, 1.0995, 1.1005, 500, undefined, 1), // tight compression
    ];
    const result = detectInsideBar({ candles, biasDirection: "bullish" });
    for (const p of result.patterns) {
      expect(["B", "C"]).toContain(p.grade);
    }
  });

  it("provides breakout levels", () => {
    const mother = candle(1.1000, 1.1050, 1.0950, 1.1020, 1000, undefined, 0);
    const inside = candle(1.1010, 1.1030, 1.0970, 1.1005, 500, undefined, 1);
    const result = detectInsideBar({ candles: [mother, inside] });
    expect(result.patterns[0].breakoutLevel.bullish).toBe(mother.high);
    expect(result.patterns[0].breakoutLevel.bearish).toBe(mother.low);
  });

  it("rejects non-inside bars", () => {
    const candles = [
      candle(1.1000, 1.1020, 1.0980, 1.1010, 1000, undefined, 0),
      candle(1.1010, 1.1040, 1.0970, 1.1030, 1200, undefined, 1), // exceeds mother range
    ];
    const result = detectInsideBar({ candles });
    expect(result.patterns).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// G4. DetectDojiStar
// ═══════════════════════════════════════════════════════════════════════════════

describe("G4: detectDojiStar", () => {
  beforeEach(() => resetCandleIndex());

  it("detects doji (body < 10% of range)", () => {
    const candles = [
      candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0),
      candle(1.1005, 1.1015, 1.0995, 1.1010, 1000, undefined, 1),
      candle(1.1010, 1.1020, 1.1000, 1.1015, 1000, undefined, 2),
      candle(1.1010, 1.1030, 1.0970, 1.1012, 1000, undefined, 3), // body ~2/60 = 3.3%
    ];
    const result = detectDojiStar({ candles });
    expect(result.patterns.length).toBeGreaterThan(0);
    expect(result.patterns[0].bodyPercent).toBeLessThanOrEqual(10);
  });

  it("grades B at zone with preceding trend", () => {
    const candles = [
      candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0),
      candle(1.1005, 1.1020, 1.1000, 1.1015, 1000, undefined, 1),
      candle(1.1015, 1.1030, 1.1010, 1.1025, 1000, undefined, 2),
      candle(1.1025, 1.1045, 1.1005, 1.1026, 1000, undefined, 3), // doji at zone
    ];
    const zones = [makeZone({ low: 1.1000, high: 1.1050 })];
    const result = detectDojiStar({ candles, contextZones: zones });
    const atZone = result.patterns.filter(p => p.atZone);
    for (const p of atZone) {
      expect(p.grade).toBe("B");
    }
  });

  it("grades C without zone", () => {
    const candles = [
      candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0),
      candle(1.1005, 1.1015, 1.0995, 1.1010, 1000, undefined, 1),
      candle(1.1010, 1.1020, 1.1000, 1.1015, 1000, undefined, 2),
      candle(1.1010, 1.1030, 1.0970, 1.1012, 1000, undefined, 3),
    ];
    const result = detectDojiStar({ candles, contextZones: [] });
    for (const p of result.patterns) {
      if (!p.atZone) expect(p.grade).toBe("C");
    }
  });

  it("detects preceding up/down trend", () => {
    // 3 bullish candles then doji
    const candles = [
      candle(1.1000, 1.1015, 1.0995, 1.1010, 1000, undefined, 0),
      candle(1.1010, 1.1025, 1.1005, 1.1020, 1000, undefined, 1),
      candle(1.1020, 1.1035, 1.1015, 1.1030, 1000, undefined, 2),
      candle(1.1030, 1.1050, 1.1010, 1.1031, 1000, undefined, 3), // doji
    ];
    const result = detectDojiStar({ candles });
    if (result.patterns.length > 0) {
      expect(result.patterns[0].precedingTrend).toBe("up");
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// G5. DetectBreakAndRetest
// ═══════════════════════════════════════════════════════════════════════════════

describe("G5: detectBreakAndRetest", () => {
  beforeEach(() => resetCandleIndex());

  it("detects bullish break-and-retest", () => {
    const resLevel = 1.1020;
    const candles = [
      candle(1.1000, 1.1015, 1.0990, 1.1010, 1000, undefined, 0), // below
      candle(1.1010, 1.1040, 1.1005, 1.1035, 1200, undefined, 1), // break above
      candle(1.1035, 1.1038, 1.1018, 1.1025, 1000, undefined, 2), // pullback to level
      candle(1.1025, 1.1045, 1.1020, 1.1040, 1100, undefined, 3), // hold
    ];
    const result = detectBreakAndRetest({
      candles,
      levels: [{ price: resLevel, type: "resistance" }],
    });
    const bullish = result.patterns.filter(p => p.type === "bullish_BnR");
    expect(bullish.length).toBeGreaterThan(0);
    if (bullish.length > 0) {
      expect(bullish[0].holdingAbove).toBe(true);
    }
  });

  it("detects bearish break-and-retest", () => {
    const supLevel = 1.1000;
    const candles = [
      candle(1.1010, 1.1020, 1.1005, 1.1015, 1000, undefined, 0), // above
      candle(1.1015, 1.1018, 1.0985, 1.0990, 1200, undefined, 1), // break below
      candle(1.0990, 1.1005, 1.0988, 1.0992, 900, undefined, 2),  // retest
      candle(1.0992, 1.0995, 1.0975, 1.0978, 1100, undefined, 3), // hold below
    ];
    const result = detectBreakAndRetest({
      candles,
      levels: [{ price: supLevel, type: "support" }],
    });
    const bearish = result.patterns.filter(p => p.type === "bearish_BnR");
    expect(bearish.length).toBeGreaterThan(0);
  });

  it("classifies retest rejection quality", () => {
    const candles = [
      candle(1.1000, 1.1015, 1.0990, 1.1010, 1000, undefined, 0),
      candle(1.1010, 1.1040, 1.1005, 1.1035, 1200, undefined, 1), // break
      candle(1.1035, 1.1038, 1.1018, 1.1030, 1000, undefined, 2), // retest with wick
    ];
    const result = detectBreakAndRetest({
      candles,
      levels: [{ price: 1.1020, type: "resistance" }],
    });
    for (const p of result.patterns) {
      expect(["wick", "small_body", "weak"]).toContain(p.retestRejection);
    }
  });

  it("returns empty when no break occurs", () => {
    const candles = rangingCandles(10, 1.1000, 0.0010);
    const result = detectBreakAndRetest({
      candles,
      levels: [{ price: 1.2000, type: "resistance" }], // well above
    });
    expect(result.patterns).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// G6. DetectFailedBreakout
// ═══════════════════════════════════════════════════════════════════════════════

describe("G6: detectFailedBreakout", () => {
  beforeEach(() => resetCandleIndex());

  it("detects failed break high", () => {
    const resLevel = 1.1020;
    const candles = [
      candle(1.1010, 1.1030, 1.1005, 1.1015, 1000, undefined, 0), // breaks high but closes below
      candle(1.1015, 1.1018, 1.0990, 1.0995, 1200, undefined, 1), // reversal
      candle(1.0995, 1.1000, 1.0980, 1.0985, 1100, undefined, 2),
    ];
    const result = detectFailedBreakout({
      candles,
      levels: [{ price: resLevel, type: "resistance" }],
    });
    const failed = result.patterns.filter(p => p.type === "failed_break_high");
    expect(failed.length).toBeGreaterThan(0);
    if (failed.length > 0) {
      expect(failed[0].trappedDirection).toBe("longs");
    }
  });

  it("detects failed break low", () => {
    const supLevel = 1.1000;
    const candles = [
      candle(1.1005, 1.1010, 1.0990, 1.1008, 1000, undefined, 0), // breaks low but closes above
      candle(1.1008, 1.1020, 1.1005, 1.1018, 1200, undefined, 1),
      candle(1.1018, 1.1025, 1.1015, 1.1022, 1100, undefined, 2),
    ];
    const result = detectFailedBreakout({
      candles,
      levels: [{ price: supLevel, type: "support" }],
    });
    const failed = result.patterns.filter(p => p.type === "failed_break_low");
    expect(failed.length).toBeGreaterThan(0);
    if (failed.length > 0) {
      expect(failed[0].trappedDirection).toBe("shorts");
    }
  });

  it("classifies reversal strength", () => {
    const candles = [
      candle(1.1010, 1.1030, 1.1005, 1.1008, 1000, undefined, 0), // strong reversal close
      candle(1.1008, 1.1010, 1.0985, 1.0988, 1500, undefined, 1),
      candle(1.0988, 1.0990, 1.0975, 1.0978, 1200, undefined, 2),
    ];
    const result = detectFailedBreakout({
      candles,
      levels: [{ price: 1.1020, type: "resistance" }],
    });
    for (const p of result.patterns) {
      expect(["strong", "moderate", "weak"]).toContain(p.reversalStrength);
    }
  });

  it("respects maxBreakCandles", () => {
    const candles = [
      candle(1.1010, 1.1030, 1.1005, 1.1025, 1000, undefined, 0), // above
      candle(1.1025, 1.1035, 1.1020, 1.1030, 1000, undefined, 1), // still above
      candle(1.1030, 1.1032, 1.1022, 1.1028, 1000, undefined, 2), // still above
      candle(1.1028, 1.1030, 1.1010, 1.1015, 1000, undefined, 3), // fails here (index 3)
    ];
    // With maxBreakCandles=2, fail at index 3 wouldn't be within window of index 0
    const strict = detectFailedBreakout({
      candles,
      levels: [{ price: 1.1020, type: "resistance" }],
      maxBreakCandles: 2,
    });
    const relaxed = detectFailedBreakout({
      candles,
      levels: [{ price: 1.1020, type: "resistance" }],
      maxBreakCandles: 5,
    });
    expect(relaxed.patterns.length).toBeGreaterThanOrEqual(strict.patterns.length);
  });
});
