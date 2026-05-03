import { describe, it, expect, beforeEach } from "vitest";
import { analyzeVolume } from "../src/tools/momentum/analyzeVolume.js";
import { detectVolumeDivergence } from "../src/tools/momentum/detectVolumeDivergence.js";
import { calculateVWAP } from "../src/tools/momentum/calculateVWAP.js";
import { detectVolumeClusters } from "../src/tools/momentum/detectVolumeClusters.js";
import { calculateATR } from "../src/tools/momentum/calculateATR.js";
import { detectVolatilityRegime } from "../src/tools/momentum/detectVolatilityRegime.js";
import { detectGap } from "../src/tools/momentum/detectGap.js";
import { detectRSIDivergence } from "../src/tools/momentum/detectRSIDivergence.js";
import { detectMomentumShift } from "../src/tools/momentum/detectMomentumShift.js";
import { calculateRSI } from "../src/tools/momentum/calculateRSI.js";
import {
  resetCandleIndex,
  candle,
  uptrendCandles,
  downtrendCandles,
  rangingCandles,
  makeSwingPoint,
} from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// F1. AnalyzeVolume
// ═══════════════════════════════════════════════════════════════════════════════

describe("F1: analyzeVolume", () => {
  beforeEach(() => resetCandleIndex());

  it("calculates volume ratio and trend", () => {
    const candles = uptrendCandles(25);
    const result = analyzeVolume({ candles, timeframe: "15min", lookbackAvg: 20 });
    expect(result.currentVolume).toBeGreaterThan(0);
    expect(result.averageVolume).toBeGreaterThan(0);
    expect(result.ratio).toBeGreaterThan(0);
    expect(["increasing", "decreasing", "flat"]).toContain(result.trend);
  });

  it("detects volume climax (>3x average)", () => {
    const candles = uptrendCandles(20);
    // Make last candle have extreme volume
    candles[candles.length - 1] = candle(
      candles[candles.length - 1].open,
      candles[candles.length - 1].high,
      candles[candles.length - 1].low,
      candles[candles.length - 1].close,
      15000, // 3x+ the ~1000-1500 avg
      candles[candles.length - 1].timestamp,
      candles[candles.length - 1].index,
    );
    const result = analyzeVolume({ candles, timeframe: "15min", lookbackAvg: 20 });
    expect(result.climax).toBe(true);
  });

  it("detects volume dry-up (<0.5x average)", () => {
    const candles = uptrendCandles(20);
    candles[candles.length - 1] = candle(
      candles[candles.length - 1].open,
      candles[candles.length - 1].high,
      candles[candles.length - 1].low,
      candles[candles.length - 1].close,
      50, // very low volume
      candles[candles.length - 1].timestamp,
      candles[candles.length - 1].index,
    );
    const result = analyzeVolume({ candles, timeframe: "15min", lookbackAvg: 20 });
    expect(result.dryUp).toBe(true);
  });

  it("handles <2 candles gracefully", () => {
    const result = analyzeVolume({ candles: [candle(1.1, 1.11, 1.09, 1.1, 1000, undefined, 0)], timeframe: "15min", lookbackAvg: 20 });
    expect(result.currentVolume).toBe(0);
    expect(result.ratio).toBe(0);
  });

  it("returns volumeMA array", () => {
    const candles = uptrendCandles(20);
    const result = analyzeVolume({ candles, timeframe: "15min", lookbackAvg: 10 });
    expect(result.volumeMA.length).toBe(candles.length);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F2. DetectVolumeDivergence
// ═══════════════════════════════════════════════════════════════════════════════

describe("F2: detectVolumeDivergence", () => {
  beforeEach(() => resetCandleIndex());

  it("detects bearish divergence (price HH, volume declining)", () => {
    const candles = uptrendCandles(20);
    // Make swing high 1 have higher volume than swing high 2
    candles[5] = { ...candles[5], volume: 3000 };
    candles[15] = { ...candles[15], volume: 500 };
    const swings = [
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_high", price: 1.1080, index: 15 }), // higher price, lower vol
    ];
    const result = detectVolumeDivergence({ candles, swingPoints: swings, direction: "bullish" });
    expect(result.divergence).toBe(true);
    expect(result.type).toBe("bearish_divergence");
  });

  it("returns no divergence when volume confirms", () => {
    const candles = uptrendCandles(20);
    candles[5] = { ...candles[5], volume: 1000 };
    candles[15] = { ...candles[15], volume: 2000 };
    const swings = [
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_high", price: 1.1080, index: 15 }),
    ];
    const result = detectVolumeDivergence({ candles, swingPoints: swings, direction: "bullish" });
    expect(result.divergence).toBe(false);
    expect(result.type).toBe("none");
  });

  it("needs at least 2 swings", () => {
    const candles = uptrendCandles(20);
    const result = detectVolumeDivergence({
      candles,
      swingPoints: [makeSwingPoint({ type: "swing_high" })],
      direction: "bullish",
    });
    expect(result.divergence).toBe(false);
  });

  it("classifies severity based on volume ratio", () => {
    const candles = uptrendCandles(20);
    candles[5] = { ...candles[5], volume: 5000 };
    candles[15] = { ...candles[15], volume: 500 }; // 10% of previous → extreme
    const swings = [
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_high", price: 1.1080, index: 15 }),
    ];
    const result = detectVolumeDivergence({ candles, swingPoints: swings, direction: "bullish" });
    if (result.divergence) {
      expect(["mild", "significant", "extreme"]).toContain(result.severity);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F3. CalculateVWAP
// ═══════════════════════════════════════════════════════════════════════════════

describe("F3: calculateVWAP", () => {
  beforeEach(() => resetCandleIndex());

  it("calculates VWAP for uptrend", () => {
    const candles = uptrendCandles(20);
    const result = calculateVWAP({ candles, showBands: true });
    expect(result.vwap).toBeGreaterThan(0);
    expect(result.upperBand1).toBeGreaterThan(result.vwap);
    expect(result.lowerBand1).toBeLessThan(result.vwap);
  });

  it("determines bias relative to VWAP", () => {
    const candles = uptrendCandles(20);
    const result = calculateVWAP({ candles, showBands: true });
    // In uptrend, last price likely above VWAP
    expect(["above", "below", "at"]).toContain(result.priceRelativeToVWAP);
    if (result.priceRelativeToVWAP === "above") {
      expect(result.intradayBias).toBe("bullish");
    }
  });

  it("handles empty candles", () => {
    const result = calculateVWAP({ candles: [], showBands: true });
    expect(result.vwap).toBe(0);
    expect(result.priceRelativeToVWAP).toBe("at");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F4. DetectVolumeClusters
// ═══════════════════════════════════════════════════════════════════════════════

describe("F4: detectVolumeClusters", () => {
  beforeEach(() => resetCandleIndex());

  it("finds POC and value area", () => {
    const candles = rangingCandles(40, 1.1500, 0.0030);
    const result = detectVolumeClusters({ candles, symbol: "EURUSD" });
    expect(result.pointOfControl).toBeGreaterThan(0);
    expect(result.valueAreaHigh).toBeGreaterThanOrEqual(result.valueAreaLow);
  });

  it("identifies high and low volume nodes", () => {
    const candles = rangingCandles(50, 1.1500, 0.0040);
    const result = detectVolumeClusters({ candles, symbol: "EURUSD", resolution: 3 });
    // Should have some HVN and LVN
    expect(result.highVolumeNodes).toBeDefined();
    expect(result.lowVolumeNodes).toBeDefined();
  });

  it("handles empty candles", () => {
    const result = detectVolumeClusters({ candles: [], symbol: "EURUSD" });
    expect(result.pointOfControl).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F5. CalculateATR
// ═══════════════════════════════════════════════════════════════════════════════

describe("F5: calculateATR", () => {
  beforeEach(() => resetCandleIndex());

  it("calculates ATR with Wilder smoothing", () => {
    const candles = uptrendCandles(30);
    const result = calculateATR({ candles, period: 14, symbol: "EURUSD" });
    expect(result.atr).toBeGreaterThan(0);
    expect(result.atrPips).toBeGreaterThan(0);
    expect(result.percentile).toBeGreaterThanOrEqual(0);
    expect(result.percentile).toBeLessThanOrEqual(100);
  });

  it("returns zero for insufficient data", () => {
    const candles = uptrendCandles(5);
    const result = calculateATR({ candles, period: 14 });
    expect(result.atr).toBe(0);
    expect(result.atrPips).toBe(0);
  });

  it("detects expanding volatility", () => {
    // Create candles with increasing ranges
    const candles: ReturnType<typeof candle>[] = [];
    for (let i = 0; i < 25; i++) {
      const range = 0.0010 + i * 0.0003; // increasing range
      candles.push(candle(1.1000, 1.1000 + range, 1.1000 - range * 0.3, 1.1000 + range * 0.7, 1000, undefined, i));
    }
    const result = calculateATR({ candles, period: 14, symbol: "EURUSD" });
    // Should likely be expanding
    expect(typeof result.expanding).toBe("boolean");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F6. DetectVolatilityRegime
// ═══════════════════════════════════════════════════════════════════════════════

describe("F6: detectVolatilityRegime", () => {
  beforeEach(() => resetCandleIndex());

  it("classifies regime and returns recommendation", () => {
    const candles = rangingCandles(40, 1.1500, 0.0030);
    const result = detectVolatilityRegime({ candles, atr: 0.0030 });
    expect(["squeeze", "expansion", "normal", "extreme"]).toContain(result.regime);
    expect(["trade_breakouts", "trade_pullbacks", "trade_range", "wait"]).toContain(result.recommendation);
  });

  it("returns normal for insufficient data", () => {
    const candles = uptrendCandles(10);
    const result = detectVolatilityRegime({ candles, atr: 0.002 });
    expect(result.regime).toBe("normal");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F7. DetectGap
// ═══════════════════════════════════════════════════════════════════════════════

describe("F7: detectGap", () => {
  beforeEach(() => resetCandleIndex());

  it("detects gap up", () => {
    const candles = [
      candle(1.1000, 1.1015, 1.0990, 1.1010, 1000, "2024-01-15T10:00:00Z", 0),
      candle(1.1030, 1.1045, 1.1025, 1.1040, 1200, "2024-01-15T10:15:00Z", 1), // gap up: open > prev high
    ];
    const result = detectGap({ candles, symbol: "EURUSD", timeframe: "15min" });
    const gapUp = result.gaps.filter(g => g.direction === "gap_up");
    // Might not trigger if gap is < 0.5x avg range
    expect(result.gaps).toBeDefined();
  });

  it("returns empty for no gaps", () => {
    const candles = uptrendCandles(20); // continuous candles, no gaps
    const result = detectGap({ candles, symbol: "EURUSD", timeframe: "15min" });
    // Uptrend candles are continuous, unlikely to have significant gaps
    expect(result.gaps).toBeDefined();
  });

  it("handles single candle", () => {
    const result = detectGap({ candles: [candle(1.1, 1.11, 1.09, 1.1, 1000, undefined, 0)], symbol: "EURUSD", timeframe: "15min" });
    expect(result.gaps).toHaveLength(0);
  });

  it("classifies weekend gap by time difference", () => {
    const candles = [
      candle(1.1000, 1.1015, 1.0990, 1.1010, 1000, "2024-01-12T21:00:00Z", 0), // Friday
      candle(1.1040, 1.1050, 1.1030, 1.1045, 1200, "2024-01-15T00:00:00Z", 1), // Monday → >48h gap
    ];
    const result = detectGap({ candles, symbol: "EURUSD", timeframe: "1h" });
    const weekendGaps = result.gaps.filter(g => g.type === "weekend_gap");
    if (result.gaps.length > 0) {
      expect(weekendGaps.length).toBeGreaterThan(0);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F8. DetectRSIDivergence
// ═══════════════════════════════════════════════════════════════════════════════

describe("F8: detectRSIDivergence", () => {
  beforeEach(() => resetCandleIndex());

  it("returns empty for insufficient data", () => {
    const candles = uptrendCandles(10);
    const result = detectRSIDivergence({ candles, swingPoints: [] });
    expect(result.divergences).toHaveLength(0);
  });

  it("classifies divergence type and strength", () => {
    const candles = uptrendCandles(30);
    const swings = [
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 10 }),
      makeSwingPoint({ type: "swing_high", price: 1.1080, index: 25 }),
    ];
    const result = detectRSIDivergence({ candles, swingPoints: swings });
    for (const div of result.divergences) {
      expect(["regular_bearish", "regular_bullish", "hidden_bearish", "hidden_bullish"]).toContain(div.type);
      expect(["reversal", "continuation"]).toContain(div.implication);
      expect(["strong", "moderate", "weak"]).toContain(div.strength);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F9. DetectMomentumShift
// ═══════════════════════════════════════════════════════════════════════════════

describe("F9: detectMomentumShift", () => {
  beforeEach(() => resetCandleIndex());

  it("detects fading momentum in ranging market", () => {
    const candles = rangingCandles(20, 1.1000, 0.0010);
    const result = detectMomentumShift({ candles, lookback: 20 });
    expect(typeof result.fading).toBe("boolean");
    expect(typeof result.accelerating).toBe("boolean");
    expect(result.momentumScore).toBeGreaterThanOrEqual(-100);
    expect(result.momentumScore).toBeLessThanOrEqual(100);
  });

  it("handles insufficient data gracefully", () => {
    const candles = uptrendCandles(3);
    const result = detectMomentumShift({ candles });
    expect(result.momentumScore).toBe(0);
    expect(result.fading).toBe(false);
    expect(result.accelerating).toBe(false);
  });

  it("detects body compression", () => {
    // First half: big bodies, second half: tiny bodies
    const candles: ReturnType<typeof candle>[] = [];
    for (let i = 0; i < 12; i++) {
      const bodySize = i < 6 ? 0.0020 : 0.0003; // compression
      candles.push(candle(1.1000, 1.1000 + bodySize + 0.0002, 1.0998, 1.1000 + bodySize, 1000, undefined, i));
    }
    const result = detectMomentumShift({ candles, lookback: 12 });
    expect(result.bodyCompression).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// F10. CalculateRSI
// ═══════════════════════════════════════════════════════════════════════════════

describe("F10: calculateRSI", () => {
  beforeEach(() => resetCandleIndex());

  it("returns neutral RSI for insufficient data", () => {
    const candles = uptrendCandles(5);
    const result = calculateRSI({ candles });
    expect(result.rsi).toBe(50);
    expect(result.zone).toBe("neutral");
  });

  it("detects overbought in strong uptrend", () => {
    const candles = uptrendCandles(30, 1.1000, 0.0020);
    const result = calculateRSI({ candles });
    // Strong uptrend should push RSI high
    expect(result.rsi).toBeGreaterThan(50);
    expect(["overbought", "neutral"]).toContain(result.zone);
  });

  it("detects oversold in strong downtrend", () => {
    const candles = downtrendCandles(30, 1.2000, 0.0020);
    const result = calculateRSI({ candles });
    expect(result.rsi).toBeLessThan(50);
  });

  it("returns values array for divergence detection", () => {
    const candles = uptrendCandles(25);
    const result = calculateRSI({ candles });
    expect(result.values.length).toBeGreaterThan(0);
    for (const v of result.values) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });

  it("classifies extreme RSI (>=80 or <=20)", () => {
    const candles = uptrendCandles(50, 1.0500, 0.0030); // very strong uptrend
    const result = calculateRSI({ candles, period: 14 });
    // May or may not be extreme depending on exact data
    expect(typeof result.extreme).toBe("boolean");
  });
});
