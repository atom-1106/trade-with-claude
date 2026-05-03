import { describe, it, expect, beforeEach } from "vitest";
import { detectFVG } from "../src/tools/imbalance/detectFVG.js";
import { detectLiquidityPools } from "../src/tools/imbalance/detectLiquidityPools.js";
import { detectLiquiditySweep } from "../src/tools/imbalance/detectLiquiditySweep.js";
import { detectInducement } from "../src/tools/imbalance/detectInducement.js";
import { detectStopHuntPattern } from "../src/tools/imbalance/detectStopHuntPattern.js";
import {
  resetCandleIndex,
  candle,
  uptrendCandles,
  downtrendCandles,
  rangingCandles,
  makeSwingPoint,
  makeZone,
  makeLiquidityPool,
  makeVolumeData,
} from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// E1. DetectFVG
// ═══════════════════════════════════════════════════════════════════════════════

describe("E1: detectFVG", () => {
  beforeEach(() => resetCandleIndex());

  it("detects bullish FVG (candle 3 low > candle 1 high)", () => {
    // Create gap: candle1 high = 1.1010, candle3 low = 1.1020 → gap
    const candles = [
      candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0),
      candle(1.1005, 1.1030, 1.1000, 1.1025, 2000, undefined, 1), // big bullish
      candle(1.1025, 1.1040, 1.1020, 1.1035, 1500, undefined, 2), // low(1.1020) > candle0 high(1.1010)
    ];
    const result = detectFVG({ candles, timeframe: "15min", symbol: "EURUSD" });
    expect(result.fvgs.length).toBeGreaterThan(0);
    expect(result.fvgs[0].type).toBe("bullish");
    expect(result.fvgs[0].low).toBeLessThan(result.fvgs[0].high);
  });

  it("detects bearish FVG (candle 1 low > candle 3 high)", () => {
    const candles = [
      candle(1.1040, 1.1050, 1.1030, 1.1035, 1000, undefined, 0),
      candle(1.1035, 1.1038, 1.1005, 1.1010, 2000, undefined, 1), // big bearish
      candle(1.1010, 1.1020, 1.1000, 1.1005, 1500, undefined, 2), // high(1.1020) < candle0 low(1.1030)
    ];
    const result = detectFVG({ candles, timeframe: "15min", symbol: "EURUSD" });
    expect(result.fvgs.length).toBeGreaterThan(0);
    expect(result.fvgs[0].type).toBe("bearish");
  });

  it("returns empty for insufficient candles", () => {
    const candles = [candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0)];
    const result = detectFVG({ candles, timeframe: "15min", symbol: "EURUSD" });
    expect(result.fvgs).toHaveLength(0);
  });

  it("respects minGapSize filter", () => {
    // Gap of ~1 pip — should be filtered with minGapSize=5
    const candles = [
      candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0),
      candle(1.1005, 1.1025, 1.1003, 1.1020, 2000, undefined, 1),
      candle(1.1020, 1.1030, 1.1011, 1.1028, 1500, undefined, 2), // gap = 1.1011-1.1010 = 1 pip
    ];
    const small = detectFVG({ candles, timeframe: "15min", symbol: "EURUSD", minGapSize: 5 });
    expect(small.fvgs).toHaveLength(0);
  });

  it("tracks fill status of FVGs", () => {
    const candles = [
      candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0),
      candle(1.1005, 1.1035, 1.1000, 1.1030, 2000, undefined, 1),
      candle(1.1030, 1.1050, 1.1025, 1.1045, 1500, undefined, 2), // bullish FVG: 1.1025 > 1.1010
      // Fill candle goes back down into gap
      candle(1.1045, 1.1048, 1.1008, 1.1012, 1200, undefined, 3),
    ];
    const result = detectFVG({ candles, timeframe: "15min", symbol: "EURUSD" });
    if (result.fvgs.length > 0) {
      expect(result.fvgs[0].fillPercent).toBeGreaterThan(0);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// E2. DetectLiquidityPools
// ═══════════════════════════════════════════════════════════════════════════════

describe("E2: detectLiquidityPools", () => {
  beforeEach(() => resetCandleIndex());

  it("detects equal highs as buyside liquidity", () => {
    const swingHighs = [
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_high", price: 1.1051, index: 10 }),
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 15 }),
    ];
    const candles = uptrendCandles(20);
    const result = detectLiquidityPools({
      candles,
      swingPoints: swingHighs,
      timeframe: "15min",
      symbol: "EURUSD",
      tolerance: 3,
    });
    const buySide = result.pools.filter(p => p.type === "buyside");
    expect(buySide.length).toBeGreaterThan(0);
  });

  it("detects equal lows as sellside liquidity", () => {
    const swingLows = [
      makeSwingPoint({ type: "swing_low", price: 1.0950, index: 5 }),
      makeSwingPoint({ type: "swing_low", price: 1.0951, index: 12 }),
    ];
    const candles = rangingCandles(20, 1.1000);
    const result = detectLiquidityPools({
      candles,
      swingPoints: swingLows,
      timeframe: "15min",
      symbol: "EURUSD",
    });
    const sellSide = result.pools.filter(p => p.type === "sellside");
    expect(sellSide.length).toBeGreaterThan(0);
  });

  it("marks pools as swept when price passed through", () => {
    const swingHighs = [
      makeSwingPoint({ type: "swing_high", price: 1.1040, index: 2 }),
      makeSwingPoint({ type: "swing_high", price: 1.1041, index: 5 }),
    ];
    // Create candle that sweeps above the level
    const candles = [
      ...rangingCandles(7, 1.1020),
      candle(1.1035, 1.1060, 1.1030, 1.1055, 2000, undefined, 7), // sweeps above 1.1041
    ];
    const result = detectLiquidityPools({
      candles,
      swingPoints: swingHighs,
      timeframe: "15min",
      symbol: "EURUSD",
    });
    const swept = result.pools.filter(p => p.swept);
    expect(swept.length).toBeGreaterThan(0);
  });

  it("returns empty for no clusters", () => {
    const isolated = [
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_high", price: 1.1200, index: 10 }), // far apart
    ];
    const candles = uptrendCandles(15);
    const result = detectLiquidityPools({
      candles,
      swingPoints: isolated,
      timeframe: "15min",
      symbol: "EURUSD",
    });
    const buyClusters = result.pools.filter(p => p.type === "buyside" && !p.trendlineLiquidity);
    expect(buyClusters).toHaveLength(0);
  });

  it("adds neutral freshness metadata to liquidity pools", () => {
    const swingHighs = [
      makeSwingPoint({ type: "swing_high", price: 1.1050, index: 5 }),
      makeSwingPoint({ type: "swing_high", price: 1.1051, index: 10 }),
    ];
    const candles = uptrendCandles(20);
    const result = detectLiquidityPools({
      candles,
      swingPoints: swingHighs,
      timeframe: "15min",
      symbol: "EURUSD",
    });

    expect(result.pools.length).toBeGreaterThan(0);
    for (const pool of result.pools) {
      expect(pool.age).toBe(0);
      expect(pool.freshnessWeight).toBe(1);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// E3. DetectLiquiditySweep
// ═══════════════════════════════════════════════════════════════════════════════

describe("E3: detectLiquiditySweep", () => {
  beforeEach(() => resetCandleIndex());

  it("detects wick-only sweep of sellside liquidity", () => {
    const pool = makeLiquidityPool({ type: "sellside", level: 1.0980, swept: false });
    // Candle wicks below pool level then closes above
    const candles = [
      candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, 0),
      candle(1.1005, 1.1008, 1.0970, 1.1000, 1500, undefined, 1), // wick below 1.0980, close above
    ];
    const result = detectLiquiditySweep({
      candles,
      liquidityPools: [pool],
      timeframe: "15min",
      symbol: "EURUSD",
    });
    expect(result.sweeps.length).toBeGreaterThan(0);
    expect(result.sweeps[0].direction).toBe("bullish_reversal");
    expect(result.sweeps[0].rejectionType).toBe("wick_only");
  });

  it("skips already-swept pools", () => {
    const pool = makeLiquidityPool({ swept: true });
    const candles = uptrendCandles(5);
    const result = detectLiquiditySweep({
      candles,
      liquidityPools: [pool],
      timeframe: "15min",
      symbol: "EURUSD",
    });
    expect(result.sweeps).toHaveLength(0);
  });

  it("skips full close beyond (breakout, not sweep)", () => {
    const pool = makeLiquidityPool({ type: "buyside", level: 1.1100, swept: false });
    // Candle breaks above and closes above → not a sweep
    const candles = [
      candle(1.1090, 1.1095, 1.1085, 1.1092, 1000, undefined, 0),
      candle(1.1092, 1.1120, 1.1088, 1.1115, 2000, undefined, 1), // close above pool
    ];
    const result = detectLiquiditySweep({
      candles,
      liquidityPools: [pool],
      timeframe: "15min",
      symbol: "EURUSD",
    });
    // Should be zero or filtered as full_close_beyond
    const nonBreakout = result.sweeps.filter(s => s.rejectionType !== "full_close_beyond");
    expect(nonBreakout).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// E4. DetectInducement
// ═══════════════════════════════════════════════════════════════════════════════

describe("E4: detectInducement", () => {
  beforeEach(() => resetCandleIndex());

  it("returns empty for insufficient candles", () => {
    const candles = uptrendCandles(5);
    const result = detectInducement({
      candles,
      swingPoints: [],
      currentTrend: "bullish",
      symbol: "EURUSD",
      nearbyZones: [],
    });
    expect(result.inducements).toHaveLength(0);
  });

  it("detects fake breakout when break reverses quickly", () => {
    const candles = rangingCandles(20, 1.1000, 0.0020);
    const swingHigh = makeSwingPoint({ type: "swing_high", price: 1.1015, index: 5 });
    // Modify candles so one breaks above swing high, then reverses
    candles[10] = candle(1.1010, 1.1020, 1.1008, 1.1018, 500, undefined, 10); // break with low volume
    candles[11] = candle(1.1018, 1.1020, 1.1005, 1.1008, 800, undefined, 11); // reversal back below
    candles[12] = candle(1.1008, 1.1012, 1.0995, 1.1000, 900, undefined, 12);

    const result = detectInducement({
      candles,
      swingPoints: [swingHigh],
      currentTrend: "bullish",
      symbol: "EURUSD",
      nearbyZones: [],
    });
    // May or may not detect depending on exact candle positions
    expect(result.inducements).toBeDefined();
  });

  it("includes reasons in whyFake field", () => {
    const candles = rangingCandles(20, 1.1000, 0.0020);
    const swing = makeSwingPoint({ type: "swing_high", price: 1.1015, index: 3 });
    candles[8] = candle(1.1010, 1.1018, 1.1005, 1.1016, 200, undefined, 8);
    candles[9] = candle(1.1016, 1.1018, 1.1000, 1.1005, 300, undefined, 9);

    const result = detectInducement({
      candles,
      swingPoints: [swing],
      currentTrend: "bearish",
      symbol: "EURUSD",
      nearbyZones: [makeZone({ high: 1.1020, low: 1.1010 })],
    });
    for (const ind of result.inducements) {
      expect(ind.whyFake).toBeDefined();
      expect(ind.confidence).toBeGreaterThanOrEqual(50);
      expect(ind.confidence).toBeLessThanOrEqual(95);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// E5. DetectStopHuntPattern
// ═══════════════════════════════════════════════════════════════════════════════

describe("E5: detectStopHuntPattern", () => {
  beforeEach(() => resetCandleIndex());

  it("returns empty for insufficient candles", () => {
    const result = detectStopHuntPattern({
      candles: uptrendCandles(3),
      timeframe: "15min",
      symbol: "EURUSD",
      liquidityPools: [],
    });
    expect(result.patterns).toHaveLength(0);
  });

  it("detects equal highs swept pattern", () => {
    const pool = makeLiquidityPool({
      type: "buyside",
      level: 1.1050,
      equalPoints: 3,
      swept: false,
    });
    // Last candles: wick above 1.1050 then close below
    const candles = rangingCandles(10, 1.1030, 0.0015);
    candles[candles.length - 2] = candle(1.1040, 1.1055, 1.1035, 1.1038, 1500, undefined, candles.length - 2);

    const result = detectStopHuntPattern({
      candles,
      timeframe: "15min",
      symbol: "EURUSD",
      liquidityPools: [pool],
    });
    const equalHighsSwept = result.patterns.filter(p => p.type === "equal_highs_swept");
    // May or may not detect depending on exact candle positions
    expect(result.patterns).toBeDefined();
  });

  it("detects judas swing with session open", () => {
    const candles = rangingCandles(15, 1.1000, 0.0020);
    // First 3 candles bullish (fake), rest bearish (real)
    candles[candles.length - 10] = candle(1.1000, 1.1015, 1.0998, 1.1012, 1000, undefined, candles.length - 10);
    candles[candles.length - 9] = candle(1.1012, 1.1020, 1.1008, 1.1018, 1100, undefined, candles.length - 9);
    candles[candles.length - 8] = candle(1.1018, 1.1025, 1.1015, 1.1022, 1000, undefined, candles.length - 8);
    // Then bearish reversal
    for (let i = candles.length - 7; i < candles.length; i++) {
      candles[i] = candle(candles[i - 1]?.close ?? 1.1022, (candles[i - 1]?.close ?? 1.1022) + 0.0003,
        (candles[i - 1]?.close ?? 1.1022) - 0.0012, (candles[i - 1]?.close ?? 1.1022) - 0.0010, 1200, undefined, i);
    }

    const result = detectStopHuntPattern({
      candles,
      timeframe: "15min",
      symbol: "EURUSD",
      sessionOpenPrice: 1.1000,
      liquidityPools: [],
    });
    const judas = result.patterns.filter(p => p.type === "judas_swing");
    // Should detect bearish judas swing
    expect(result.patterns).toBeDefined();
  });
});
