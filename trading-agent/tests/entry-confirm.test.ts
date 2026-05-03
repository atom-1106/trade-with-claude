import { describe, it, expect, beforeEach } from "vitest";
import { waitForCandleClose } from "../src/tools/entry-confirm/waitForCandleClose.js";
import { detectRecoveryCandle } from "../src/tools/entry-confirm/detectRecoveryCandle.js";
import { calculatePremiumDiscount } from "../src/tools/entry-confirm/calculatePremiumDiscount.js";
import { calculateFibonacciLevels } from "../src/tools/entry-confirm/calculateFibonacciLevels.js";
import { findConfluence } from "../src/tools/entry-confirm/findConfluence.js";
import { resetCandleIndex, candle } from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// H1. WaitForCandleClose
// ═══════════════════════════════════════════════════════════════════════════════

describe("H1: waitForCandleClose", () => {
  it("confirms closed candle", () => {
    const result = waitForCandleClose({
      symbol: "EURUSD",
      timeframe: "15min",
      signalCandleIndex: 0,
      currentTime: "2024-01-15T10:20:00Z",
      candleOpenTime: "2024-01-15T10:00:00Z",
    });
    expect(result.candleClosed).toBe(true);
    expect(result.remainingSeconds).toBe(0);
  });

  it("returns remaining time for open candle", () => {
    const result = waitForCandleClose({
      symbol: "EURUSD",
      timeframe: "15min",
      signalCandleIndex: 0,
      currentTime: "2024-01-15T10:05:00Z", // 5 min into 15 min candle
      candleOpenTime: "2024-01-15T10:00:00Z",
    });
    expect(result.candleClosed).toBe(false);
    expect(result.remainingSeconds).toBe(600); // 10 min left
  });

  it("marks confirming near candle close (>90%)", () => {
    const result = waitForCandleClose({
      symbol: "EURUSD",
      timeframe: "15min",
      signalCandleIndex: 0,
      currentTime: "2024-01-15T10:14:00Z", // 14/15 min = 93%
      candleOpenTime: "2024-01-15T10:00:00Z",
    });
    expect(result.currentShape).toBe("confirming");
  });

  it("marks degrading when too early (<50%)", () => {
    const result = waitForCandleClose({
      symbol: "EURUSD",
      timeframe: "1h",
      signalCandleIndex: 0,
      currentTime: "2024-01-15T10:10:00Z", // 10/60 min = 16.7%
      candleOpenTime: "2024-01-15T10:00:00Z",
    });
    expect(result.currentShape).toBe("degrading");
  });

  it("handles 1min timeframe", () => {
    const result = waitForCandleClose({
      symbol: "EURUSD",
      timeframe: "1min",
      signalCandleIndex: 0,
      currentTime: "2024-01-15T10:01:30Z", // 90 sec into 1 min = closed
      candleOpenTime: "2024-01-15T10:00:00Z",
    });
    expect(result.candleClosed).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// H2. DetectRecoveryCandle
// ═══════════════════════════════════════════════════════════════════════════════

describe("H2: detectRecoveryCandle", () => {
  beforeEach(() => resetCandleIndex());

  it("detects strong bullish recovery after bullish sweep", () => {
    const sweep = candle(1.1010, 1.1015, 1.0980, 1.0985, 1000, undefined, 0);
    const next = candle(1.0985, 1.1025, 1.0983, 1.1020, 1200, undefined, 1); // strong bullish
    const result = detectRecoveryCandle({
      sweepCandle: sweep,
      nextCandle: next,
      sweepDirection: "bullish_sweep",
      avgBodySize: 0.0020,
    });
    expect(result.strongRecovery).toBe(true);
    expect(result.recoveryCandle.closedInDirection).toBe(true);
    expect(result.recommendation).toBe("enter");
  });

  it("recommends wait for weak recovery", () => {
    const sweep = candle(1.1010, 1.1015, 1.0980, 1.0985, 1000, undefined, 0);
    const next = candle(1.0985, 1.1000, 1.0980, 1.0995, 800, undefined, 1); // small bullish
    const result = detectRecoveryCandle({
      sweepCandle: sweep,
      nextCandle: next,
      sweepDirection: "bullish_sweep",
      avgBodySize: 0.0030,
    });
    expect(result.recommendation).toBe("wait");
  });

  it("recommends skip when wrong direction", () => {
    const sweep = candle(1.1010, 1.1015, 1.0980, 1.0985, 1000, undefined, 0);
    const next = candle(1.0985, 1.0990, 1.0970, 1.0975, 800, undefined, 1); // bearish after bullish sweep
    const result = detectRecoveryCandle({
      sweepCandle: sweep,
      nextCandle: next,
      sweepDirection: "bullish_sweep",
    });
    expect(result.recoveryCandle.closedInDirection).toBe(false);
    expect(result.recommendation).toBe("skip");
  });

  it("handles bearish sweep + bearish recovery", () => {
    const sweep = candle(1.0990, 1.1020, 1.0985, 1.1015, 1000, undefined, 0);
    const next = candle(1.1015, 1.1018, 1.0983, 1.0988, 1300, undefined, 1); // strong bearish
    const result = detectRecoveryCandle({
      sweepCandle: sweep,
      nextCandle: next,
      sweepDirection: "bearish_sweep",
      avgBodySize: 0.0020,
    });
    expect(result.recoveryCandle.closedInDirection).toBe(true);
    expect(result.strongRecovery).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// H3. CalculatePremiumDiscount
// ═══════════════════════════════════════════════════════════════════════════════

describe("H3: calculatePremiumDiscount", () => {
  it("identifies premium zone (>55%)", () => {
    const result = calculatePremiumDiscount({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      currentPrice: 1.1700, // 70% = premium
    });
    expect(result.position).toBe("premium");
    expect(result.tradingImplication).toBe("sell_only");
    expect(result.percentLevel).toBeCloseTo(70, 0);
  });

  it("identifies discount zone (<45%)", () => {
    const result = calculatePremiumDiscount({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      currentPrice: 1.1300, // 30% = discount
    });
    expect(result.position).toBe("discount");
    expect(result.tradingImplication).toBe("buy_only");
  });

  it("identifies equilibrium (45-55%)", () => {
    const result = calculatePremiumDiscount({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      currentPrice: 1.1500, // 50% = equilibrium
    });
    expect(result.position).toBe("equilibrium");
    expect(result.tradingImplication).toBe("neutral");
  });

  it("handles zero range", () => {
    const result = calculatePremiumDiscount({
      swingHigh: 1.1000,
      swingLow: 1.1000,
      currentPrice: 1.1000,
    });
    expect(result.position).toBe("equilibrium");
    expect(result.percentLevel).toBe(50);
  });

  it("calculates equilibrium price", () => {
    const result = calculatePremiumDiscount({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      currentPrice: 1.1800,
    });
    expect(result.equilibriumPrice).toBeCloseTo(1.1500, 4);
    expect(result.distanceToEquilibrium).toBeCloseTo(0.0300, 4);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// H4. CalculateFibonacciLevels
// ═══════════════════════════════════════════════════════════════════════════════

describe("H4: calculateFibonacciLevels", () => {
  it("calculates retracement levels", () => {
    const result = calculateFibonacciLevels({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      direction: "retracement",
    });
    // 0.618 retracement = high - range * 0.618 = 1.2 - 0.1 * 0.618 = 1.1382
    expect(result.levels["0.618"]).toBeCloseTo(1.1382, 4);
    expect(result.levels["0.500"]).toBeCloseTo(1.1500, 4);
    expect(result.levels["0.786"]).toBeCloseTo(1.1214, 4);
  });

  it("calculates OTE zone (0.618-0.786)", () => {
    const result = calculateFibonacciLevels({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      direction: "retracement",
    });
    expect(result.oteZone.high).toBeCloseTo(1.1382, 4); // 0.618 level
    expect(result.oteZone.low).toBeCloseTo(1.1214, 4);  // 0.786 level
    expect(result.oteZone.mid).toBeCloseTo(1.1298, 4);  // 0.702 level
  });

  it("assigns OTE zone label when price is in range", () => {
    const result = calculateFibonacciLevels({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      direction: "retracement",
      currentPrice: 1.1300, // ~70% retracement → in OTE
    });
    expect(result.currentPriceLevel).toContain("OTE");
  });

  it("calculates extension levels", () => {
    const result = calculateFibonacciLevels({
      swingHigh: 1.2000,
      swingLow: 1.1000,
      direction: "extension",
    });
    // Extension 1.618 = high + range * 0.618 = 1.2 + 0.0618 = 1.2618
    expect(result.levels["1.618"]).toBeCloseTo(1.2618, 4);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// H5. FindConfluence
// ═══════════════════════════════════════════════════════════════════════════════

describe("H5: findConfluence", () => {
  it("clusters nearby factors", () => {
    const result = findConfluence({
      currentPrice: 1.1050,
      factors: [
        { type: "demand_zone", exactLevel: 1.1000, direction: "bullish", weight: 3 },
        { type: "fib_618", exactLevel: 1.1003, direction: "bullish", weight: 3 },
        { type: "vwap", exactLevel: 1.1002, direction: "bullish", weight: 2 },
      ],
      tolerancePips: 10,
    });
    expect(result.confluenceZones.length).toBeGreaterThan(0);
    expect(result.bestConfluence).not.toBeNull();
    expect(result.bestConfluence!.factorCount).toBe(3);
  });

  it("grades A+ for 4+ factors with weight >= 8", () => {
    const result = findConfluence({
      currentPrice: 1.1050,
      factors: [
        { type: "demand_zone", exactLevel: 1.1000, direction: "bullish", weight: 3 },
        { type: "fib_618", exactLevel: 1.1002, direction: "bullish", weight: 3 },
        { type: "vwap", exactLevel: 1.1001, direction: "bullish", weight: 2 },
        { type: "pivotS1", exactLevel: 1.1003, direction: "bullish", weight: 2 },
      ],
      tolerancePips: 10,
    });
    expect(result.bestConfluence!.grade).toBe("A+");
    expect(result.bestConfluence!.totalWeight).toBeGreaterThanOrEqual(8);
  });

  it("grades C for conflicting directions", () => {
    const result = findConfluence({
      currentPrice: 1.1050,
      factors: [
        { type: "demand", exactLevel: 1.1000, direction: "bullish", weight: 3 },
        { type: "supply", exactLevel: 1.1002, direction: "bearish", weight: 3 },
      ],
      tolerancePips: 10,
    });
    expect(result.bestConfluence!.hasConflict).toBe(true);
    expect(result.bestConfluence!.grade).toBe("C");
  });

  it("returns null bestConfluence with no clusters", () => {
    const result = findConfluence({
      currentPrice: 1.1050,
      factors: [
        { type: "demand", exactLevel: 1.1000, direction: "bullish", weight: 3 },
        { type: "supply", exactLevel: 1.2000, direction: "bearish", weight: 3 }, // far away
      ],
      tolerancePips: 5,
    });
    expect(result.bestConfluence).toBeNull();
  });

  it("returns empty for single factor", () => {
    const result = findConfluence({
      currentPrice: 1.1050,
      factors: [
        { type: "demand", exactLevel: 1.1000, direction: "bullish", weight: 3 },
      ],
    });
    expect(result.confluenceZones).toHaveLength(0);
    expect(result.bestConfluence).toBeNull();
  });
});
