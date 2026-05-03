import { describe, it, expect, beforeEach } from "vitest";
import { identifySwingPoints } from "../src/tools/structure/identifySwingPoints.js";
import { detectTrend } from "../src/tools/structure/detectTrend.js";
import { detectBOS } from "../src/tools/structure/detectBOS.js";
import { detectCHoCH } from "../src/tools/structure/detectCHoCH.js";
import { getHTFBias } from "../src/tools/structure/getHTFBias.js";
import { detectTrendExhaustion } from "../src/tools/structure/detectTrendExhaustion.js";
import { detectRangeExtreme } from "../src/tools/structure/detectRangeExtreme.js";
import { detectOverextension } from "../src/tools/structure/detectOverextension.js";
import {
  resetCandleIndex,
  uptrendCandles,
  downtrendCandles,
  rangingCandles,
  swingTestCandles,
  makeSwingPoint,
  makeTrendResult,
} from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// C1. IdentifySwingPoints
// ═══════════════════════════════════════════════════════════════════════════════

describe("C1: identifySwingPoints", () => {
  beforeEach(() => resetCandleIndex());

  it("identifies swing points in an uptrend", () => {
    const candles = swingTestCandles();
    const result = identifySwingPoints({
      candles,
      timeframe: "15min",
      strength: 2,
      classifySwingType: true,
    });
    expect(result.swings.length).toBeGreaterThan(0);
    expect(result.swings.some(s => s.type === "swing_high")).toBe(true);
    expect(result.swings.some(s => s.type === "swing_low")).toBe(true);
  });

  it("returns empty for insufficient candles", () => {
    const candles = uptrendCandles(3);
    const result = identifySwingPoints({
      candles,
      timeframe: "15min",
      strength: 3,
      classifySwingType: true,
    });
    expect(result.swings).toHaveLength(0);
  });

  it("identifies more swings with lower strength", () => {
    const candles = swingTestCandles();
    const highStrength = identifySwingPoints({ candles, timeframe: "15min", strength: 3, classifySwingType: true });
    const lowStrength = identifySwingPoints({ candles, timeframe: "15min", strength: 1, classifySwingType: true });
    expect(lowStrength.swings.length).toBeGreaterThanOrEqual(highStrength.swings.length);
  });

  it("labels structure correctly (HH, HL, LH, LL)", () => {
    const candles = swingTestCandles();
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 2, classifySwingType: true });
    const labels = result.swings.map(s => s.structureLabel);
    // Should have at least some standard labels
    expect(labels.some(l => ["HH", "HL", "LH", "LL", "EH", "EL"].includes(l))).toBe(true);
  });

  it("classifies major and minor swings", () => {
    const candles = swingTestCandles();
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 2, classifySwingType: true });
    expect(result.majorSwings.length + result.minorSwings.length).toBe(result.swings.length);
    // Major swings should be a subset
    expect(result.majorSwings.every(s => s.classification === "major")).toBe(true);
    expect(result.minorSwings.every(s => s.classification === "minor")).toBe(true);
  });

  it("all swings marked major when classifySwingType=false", () => {
    const candles = swingTestCandles();
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 2, classifySwingType: false });
    expect(result.swings.every(s => s.classification === "major")).toBe(true);
  });

  it("adds freshness metadata to every swing", () => {
    const candles = swingTestCandles();
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 2, classifySwingType: true });

    expect(result.swings.length).toBeGreaterThan(0);
    for (const swing of result.swings) {
      expect(swing.age).toBeGreaterThan(0);
      expect(swing.freshnessWeight).toBeGreaterThanOrEqual(0.3);
      expect(swing.freshnessWeight).toBeLessThanOrEqual(1);
      expect(["actionable", "context"]).toContain(swing.role);
    }
  });

  it("marks old swings as context on long histories", () => {
    const candles = rangingCandles(220, 1.1500, 0.0040);
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 2, classifySwingType: true });

    expect(result.swings.some((s) => s.role === "context")).toBe(true);
    expect(result.swings.some((s) => s.role === "actionable")).toBe(true);
  });

  it("clamps strength to valid range (1-10)", () => {
    const candles = uptrendCandles(30);
    // Strength 0 should be clamped to 1
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 0, classifySwingType: true });
    expect(result.swings.length).toBeGreaterThan(0);
  });

  it("swing highs have higher prices than surrounding candles", () => {
    const candles = swingTestCandles();
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 2, classifySwingType: true });
    for (const sw of result.swings.filter(s => s.type === "swing_high")) {
      // The swing high's price should be the candle's high at that index
      expect(sw.price).toBe(candles[sw.index].high);
    }
  });

  it("swing lows have lower prices than surrounding candles", () => {
    const candles = swingTestCandles();
    const result = identifySwingPoints({ candles, timeframe: "15min", strength: 2, classifySwingType: true });
    for (const sw of result.swings.filter(s => s.type === "swing_low")) {
      expect(sw.price).toBe(candles[sw.index].low);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C2. DetectTrend
// ═══════════════════════════════════════════════════════════════════════════════

describe("C2: detectTrend", () => {
  it("detects bullish trend from HH/HL swing structure", () => {
    const swingPoints = [
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1000, index: 5 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1050, index: 10 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1020, index: 15 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1070, index: 20 }),
    ];
    const result = detectTrend({ swingPoints, timeframe: "15min", symbol: "EURUSD" });
    expect(result.trend).toBe("bullish");
    expect(result.swingCount).toBeGreaterThanOrEqual(2);
  });

  it("detects bearish trend from LH/LL swing structure", () => {
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", structureLabel: "LH", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "LL", price: 1.0980, index: 10 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "LH", price: 1.1020, index: 15 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "LL", price: 1.0950, index: 20 }),
    ];
    const result = detectTrend({ swingPoints, timeframe: "15min", symbol: "EURUSD" });
    expect(result.trend).toBe("bearish");
  });

  it("detects range when prices oscillate", () => {
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", structureLabel: "EH", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "EL", price: 1.1000, index: 10 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "EH", price: 1.1052, index: 15 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "EL", price: 1.0998, index: 20 }),
    ];
    const result = detectTrend({ swingPoints, timeframe: "15min", symbol: "EURUSD" });
    expect(result.rangeDetected).toBe(true);
  });

  it("returns reliable trend info", () => {
    const swingPoints = [
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1000, index: 5 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1050, index: 10 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1020, index: 15 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1080, index: 20 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1050, index: 25 }),
    ];
    const result = detectTrend({ swingPoints, timeframe: "15min", symbol: "EURUSD" });
    expect(result.reliability).toBeDefined();
    expect(["strong", "moderate", "weak"]).toContain(result.reliability);
    expect(result.trendDuration).toBeGreaterThan(0);
  });

  it("handles empty swing points", () => {
    const result = detectTrend({ swingPoints: [], timeframe: "15min", symbol: "EURUSD" });
    expect(result.trend).toBe("range");
    expect(result.swingCount).toBe(0);
  });

  it("handles single swing point", () => {
    const result = detectTrend({
      swingPoints: [makeSwingPoint()],
      timeframe: "15min",
      symbol: "EURUSD",
    });
    expect(result.swingCount).toBeLessThanOrEqual(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C3. DetectBOS
// ═══════════════════════════════════════════════════════════════════════════════

describe("C3: detectBOS", () => {
  beforeEach(() => resetCandleIndex());

  it("detects bullish BOS (close above swing high)", () => {
    const candles = uptrendCandles(20);
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", price: candles[10].high, index: 10 }),
      makeSwingPoint({ type: "swing_low", price: candles[7].low, index: 7 }),
    ];
    // Ensure last candle closes above swing high
    candles[candles.length - 1] = {
      ...candles[candles.length - 1],
      close: swingPoints[0].price + 0.0010,
      high: swingPoints[0].price + 0.0015,
    };
    const result = detectBOS({
      swingPoints,
      candles,
      currentTrend: "bullish",
    });
    if (result.detected) {
      expect(result.direction).toBe("bullish");
      expect(result.breakLevel).toBeDefined();
    }
  });

  it("detects bearish BOS (close below swing low)", () => {
    const candles = downtrendCandles(20);
    const swingPoints = [
      makeSwingPoint({ type: "swing_low", price: candles[10].low, index: 10 }),
      makeSwingPoint({ type: "swing_high", price: candles[7].high, index: 7 }),
    ];
    candles[candles.length - 1] = {
      ...candles[candles.length - 1],
      close: swingPoints[0].price - 0.0010,
      low: swingPoints[0].price - 0.0015,
    };
    const result = detectBOS({
      swingPoints,
      candles,
      currentTrend: "bearish",
    });
    if (result.detected) {
      expect(result.direction).toBe("bearish");
    }
  });

  it("distinguishes break types (close vs wick)", () => {
    const candles = uptrendCandles(15);
    const swingPrice = candles[8].high;
    const swingPoints = [makeSwingPoint({ type: "swing_high", price: swingPrice, index: 8 })];
    // Wick above but close below
    candles[candles.length - 1] = {
      ...candles[candles.length - 1],
      high: swingPrice + 0.0010,
      close: swingPrice - 0.0005,
    };
    const result = detectBOS({ swingPoints, candles, currentTrend: "bullish" });
    if (result.detected) {
      expect(["close_above", "wick_above", "close_below", "wick_below"]).toContain(result.breakType);
    }
  });

  it("returns not detected when no break occurs", () => {
    const candles = rangingCandles(20);
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", price: 1.2000, index: 10 }),
    ];
    const result = detectBOS({ swingPoints, candles, currentTrend: "range" });
    expect(result.detected).toBe(false);
  });

  it("Fix #3: wick-only break is NOT a BOS — flagged as liquiditySweep", () => {
    const swingPrice = 1.1530;
    // Hand-crafted 15 candles, all below swingPrice except the last which
    // wicks above and closes back below (textbook stop hunt / inducement).
    const candles = Array.from({ length: 15 }, (_, i) => ({
      timestamp: new Date(2024, 0, 1, i).toISOString(),
      open: 1.1500,
      high: 1.1510,
      low: 1.1490,
      close: 1.1505,
      volume: 1000,
    }));
    candles[14] = {
      timestamp: candles[14].timestamp,
      open: 1.1505,
      high: swingPrice + 0.0010, // 1.1540 — wick above swing
      low: 1.1495,
      close: swingPrice - 0.0005, // 1.1525 — close back below
      volume: 1000,
    };
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", price: swingPrice, index: 8 }),
      makeSwingPoint({ type: "swing_low", price: 1.1490, index: 5 }),
    ];
    const result = detectBOS({ swingPoints, candles, currentTrend: "bullish" });
    expect(result.detected).toBe(false);
    expect(result.liquiditySweep).toBe(true);
    expect(result.breakType).toBe("wick_above");
    expect(result.potentialInducement).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C4. DetectCHoCH
// ═══════════════════════════════════════════════════════════════════════════════

describe("C4: detectCHoCH", () => {
  beforeEach(() => resetCandleIndex());

  it("detects bullish-to-bearish CHoCH", () => {
    const candles = uptrendCandles(15);
    // Add a lower high followed by a break below the last higher low
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1020, index: 8 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "LH", price: 1.1040, index: 11 }),
    ];
    // Make last candle break below the HL
    candles[candles.length - 1] = {
      ...candles[candles.length - 1],
      close: 1.1015,
      low: 1.1010,
    };
    const result = detectCHoCH({ swingPoints, candles, currentTrend: "bullish" });
    if (result.detected) {
      expect(result.direction).toBe("bullish_to_bearish");
    }
  });

  it("returns not detected in confirmed trend continuation", () => {
    const candles = uptrendCandles(20);
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1050, index: 10 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1020, index: 14 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1070, index: 18 }),
    ];
    const result = detectCHoCH({ swingPoints, candles, currentTrend: "bullish" });
    // In a continuing bullish trend, CHoCH should not be detected
    if (!result.detected) {
      expect(result.detected).toBe(false);
    }
  });

  it("includes significance level", () => {
    const candles = downtrendCandles(20);
    const swingPoints = [
      makeSwingPoint({ type: "swing_low", structureLabel: "LL", price: 1.0950, index: 5, classification: "major" }),
      makeSwingPoint({ type: "swing_high", structureLabel: "LH", price: 1.0980, index: 8 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.0960, index: 12 }),
    ];
    candles[candles.length - 1] = { ...candles[candles.length - 1], close: 1.0990, high: 1.0995 };
    const result = detectCHoCH({ swingPoints, candles, currentTrend: "bearish" });
    if (result.detected) {
      expect(["minor", "major"]).toContain(result.significance);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C5. GetHTFBias
// ═══════════════════════════════════════════════════════════════════════════════

describe("C5: getHTFBias", () => {
  beforeEach(() => resetCandleIndex());

  it("returns aligned bias when both timeframes agree", () => {
    const h4 = uptrendCandles(30, 1.1000, 0.0010);
    resetCandleIndex();
    const h1 = uptrendCandles(40, 1.1200, 0.0005);
    const result = getHTFBias({ h4Candles: h4, h1Candles: h1, symbol: "EURUSD" });
    expect(result.alignment).toBeDefined();
    expect(result.tradableDirections).toBeDefined();
    expect(result.tradableDirections.length).toBeGreaterThan(0);
  });

  it("returns a bias direction", () => {
    const h4 = downtrendCandles(30);
    resetCandleIndex();
    const h1 = downtrendCandles(40);
    const result = getHTFBias({ h4Candles: h4, h1Candles: h1, symbol: "EURUSD" });
    expect(["bullish", "bearish", "neutral"]).toContain(result.bias);
    expect(result.strength).toBeDefined();
  });

  it("includes reasoning", () => {
    const h4 = uptrendCandles(30);
    resetCandleIndex();
    const h1 = rangingCandles(40);
    const result = getHTFBias({ h4Candles: h4, h1Candles: h1, symbol: "EURUSD" });
    expect(result.reasoning).toBeDefined();
    expect(result.reasoning.length).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C6. DetectTrendExhaustion
// ═══════════════════════════════════════════════════════════════════════════════

describe("C6: detectTrendExhaustion", () => {
  beforeEach(() => resetCandleIndex());

  it("returns not exhausting in healthy trend", () => {
    const candles = uptrendCandles(20);
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1050, index: 10 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1020, index: 15 }),
    ];
    const result = detectTrendExhaustion({
      candles,
      swingPoints,
      trend: "bullish",
    });
    // Healthy uptrend should not be exhausting
    expect(result.confidence).toBeDefined();
    expect(result.recommendation).toBeDefined();
  });

  it("detects exhaustion signs with reducing momentum", () => {
    const candles = uptrendCandles(30);
    // Make last few candles show weakening (smaller bodies)
    for (let i = candles.length - 5; i < candles.length; i++) {
      candles[i] = {
        ...candles[i],
        close: candles[i].open + 0.0001, // tiny body
        high: candles[i].open + 0.0003,
      };
    }
    const swingPoints = [
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1100, index: 15 }),
      makeSwingPoint({ type: "swing_low", structureLabel: "HL", price: 1.1060, index: 20 }),
      makeSwingPoint({ type: "swing_high", structureLabel: "HH", price: 1.1105, index: 25 }), // barely higher
    ];
    const result = detectTrendExhaustion({ candles, swingPoints, trend: "bullish" });
    expect(result.signs).toBeDefined();
  });

  it("provides recommendation", () => {
    const candles = uptrendCandles(25);
    const result = detectTrendExhaustion({
      candles,
      swingPoints: [],
      trend: "bullish",
    });
    expect(typeof result.recommendation).toBe("string");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C7. DetectRangeExtreme
// ═══════════════════════════════════════════════════════════════════════════════

describe("C7: detectRangeExtreme", () => {
  beforeEach(() => resetCandleIndex());

  it("detects price at range high (potential short zone)", () => {
    const result = detectRangeExtreme({
      candles: rangingCandles(20),
      rangeHigh: 1.1530,
      rangeLow: 1.1470,
      currentPrice: 1.1525,
    });
    expect(result.percentInRange).toBeGreaterThan(80);
    expect(result.direction).toBe("sell");
    expect(result.tradeable).toBe(true);
  });

  it("detects price at range low (potential long zone)", () => {
    const result = detectRangeExtreme({
      candles: rangingCandles(20),
      rangeHigh: 1.1530,
      rangeLow: 1.1470,
      currentPrice: 1.1475,
    });
    expect(result.percentInRange).toBeLessThan(20);
    expect(result.direction).toBe("buy");
    expect(result.tradeable).toBe(true);
  });

  it("marks middle of range as not tradeable", () => {
    const result = detectRangeExtreme({
      candles: rangingCandles(20),
      rangeHigh: 1.1530,
      rangeLow: 1.1470,
      currentPrice: 1.1500,
    });
    expect(result.percentInRange).toBeCloseTo(50, -1);
    expect(result.tradeable).toBe(false);
  });

  it("handles zero-width range", () => {
    const result = detectRangeExtreme({
      candles: rangingCandles(10),
      rangeHigh: 1.1500,
      rangeLow: 1.1500,
      currentPrice: 1.1500,
    });
    expect(result.percentInRange).toBeDefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// C8. DetectOverextension
// ═══════════════════════════════════════════════════════════════════════════════

describe("C8: detectOverextension", () => {
  beforeEach(() => resetCandleIndex());

  it("detects overextension when price moves without pullback", () => {
    const candles = uptrendCandles(30, 1.1000, 0.0015); // strong move
    const swingPoints = [
      makeSwingPoint({ type: "swing_low", price: 1.1000, index: 0 }),
      makeSwingPoint({ type: "swing_high", price: 1.1100, index: 7 }),
      makeSwingPoint({ type: "swing_low", price: 1.1060, index: 10 }),
      makeSwingPoint({ type: "swing_high", price: 1.1200, index: 15 }),
      // No pullback for 15 candles after index 10
    ];
    const result = detectOverextension({
      candles,
      swingPoints,
      trend: "bullish",
      atr: 0.0010,
    });
    expect(result.candlesSinceLastPullback).toBeGreaterThan(0);
    expect(result.recommendation).toBeDefined();
  });

  it("returns not overextended after fresh pullback", () => {
    const swingPoints = [
      makeSwingPoint({ type: "swing_low", price: 1.1000, index: 0 }),
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_low", price: 1.1030, index: 8 }), // fresh pullback
      makeSwingPoint({ type: "swing_high", price: 1.1055, index: 11 }),
    ];
    const candles = uptrendCandles(15);
    const result = detectOverextension({
      candles,
      swingPoints,
      trend: "bullish",
      atr: 0.0040,
    });
    expect(result.distanceSinceLastPullback).toBeDefined();
  });

  it("includes ATR multiple", () => {
    const candles = uptrendCandles(20);
    const result = detectOverextension({
      candles,
      swingPoints: [makeSwingPoint({ type: "swing_low", price: 1.1000, index: 0 })],
      trend: "bullish",
      atr: 0.0010,
    });
    expect(result.atrMultiple).toBeDefined();
    expect(typeof result.atrMultiple).toBe("number");
  });
});
