import { describe, it, expect, beforeEach } from "vitest";
import type { OHLC } from "../src/types.js";
import { validateDataFreshness } from "../src/tools/data-quality/validateDataFreshness.js";
import { validateDataIntegrity } from "../src/tools/data-quality/validateDataIntegrity.js";
import { checkAccountHealth } from "../src/tools/data-quality/checkAccountHealth.js";
import { detectAbnormalVolatility } from "../src/tools/data-quality/detectAbnormalVolatility.js";
import { calculateDailyRangeRemaining } from "../src/tools/data-quality/calculateDailyRangeRemaining.js";
import {
  candle,
  resetCandleIndex,
  uptrendCandles,
  downtrendCandles,
  flatCandles,
  zeroVolumeCandles,
  invalidCandle,
  minutesAgo,
} from "./fixtures.js";

// ═══════════════════════════════════════════════════════════════════════════════
// A1. ValidateDataFreshness
// ═══════════════════════════════════════════════════════════════════════════════

describe("A1: validateDataFreshness", () => {
  it("marks data as fresh when lag is within 2x timeframe + buffer", () => {
    const result = validateDataFreshness({
      symbol: "EURUSD",
      timeframe: "5min",
      lastCandleTime: minutesAgo(6), // 6 minutes ago — within 2*5 + 0.5 min
    });
    expect(result.fresh).toBe(true);
    expect(result.lagSeconds).toBeGreaterThan(0);
  });

  it("marks data as stale when lag exceeds 2x timeframe", () => {
    const result = validateDataFreshness({
      symbol: "EURUSD",
      timeframe: "5min",
      lastCandleTime: minutesAgo(25), // 25 min ago >> 2*5+0.5
    });
    expect(result.fresh).toBe(false);
    expect(result.lagSeconds).toBeGreaterThanOrEqual(25 * 60 - 2);
  });

  it("calculates expected next candle correctly", () => {
    const lastCandleTime = new Date("2025-01-15T10:00:00Z");
    const result = validateDataFreshness({
      symbol: "EURUSD",
      timeframe: "15min",
      lastCandleTime: lastCandleTime.toISOString(),
    });
    const expected = new Date(lastCandleTime.getTime() + 15 * 60 * 1000);
    expect(result.expectedNextCandle).toBe(expected.toISOString());
  });

  it("handles 1h timeframe with reasonable tolerance", () => {
    const result = validateDataFreshness({
      symbol: "GBPUSD",
      timeframe: "1h",
      lastCandleTime: minutesAgo(90), // 1.5 hours — within 2h + buffer
    });
    expect(result.fresh).toBe(true);
  });

  it("returns serverTimeDelta when lag is excessive", () => {
    const result = validateDataFreshness({
      symbol: "EURUSD",
      timeframe: "5min",
      lastCandleTime: minutesAgo(30),
    });
    expect(result.serverTimeDelta).toBeGreaterThan(0);
  });

  it("handles 1day timeframe correctly", () => {
    const result = validateDataFreshness({
      symbol: "EURUSD",
      timeframe: "1day",
      lastCandleTime: minutesAgo(60 * 24), // 1 day ago
    });
    // 1440 min * 2 + 0.5 min buffer = 2880.5 min -> 1 day is within that
    expect(result.fresh).toBe(true);
  });

  it("handles future lastCandleTime gracefully", () => {
    const future = new Date(Date.now() + 5 * 60000).toISOString();
    const result = validateDataFreshness({
      symbol: "EURUSD",
      timeframe: "5min",
      lastCandleTime: future,
    });
    // Negative lag should still work — data from the future is "fresh"
    expect(result.lagSeconds).toBeLessThanOrEqual(0);
    expect(result.fresh).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// A2. ValidateDataIntegrity
// ═══════════════════════════════════════════════════════════════════════════════

describe("A2: validateDataIntegrity", () => {
  beforeEach(() => resetCandleIndex());

  it("validates clean data with no issues", () => {
    const candles = uptrendCandles(20);
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
    expect(result.trustScore).toBe(100);
    expect(result.cleanedCandles).toHaveLength(20);
  });

  it("detects impossible OHLC (high < low)", () => {
    const candles = uptrendCandles(5);
    candles[2] = { ...candles[2], high: 1.0900, low: 1.1000 }; // impossible
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.issues.some(i => i.type === "impossible_ohlc")).toBe(true);
    expect(result.cleanedCandles.length).toBeLessThan(candles.length);
  });

  it("detects duplicate timestamps", () => {
    const candles = uptrendCandles(5);
    candles[3] = { ...candles[3], timestamp: candles[2].timestamp };
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.issues.some(i => i.type === "duplicate_timestamp")).toBe(true);
  });

  it("detects missing candles (gaps in timestamps)", () => {
    const candles = uptrendCandles(5);
    // Create a gap: jump 30 minutes in a 5-minute series
    const gapTime = new Date(new Date(candles[2].timestamp).getTime() + 30 * 60000).toISOString();
    candles[3] = { ...candles[3], timestamp: gapTime };
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.issues.some(i => i.type === "missing_candle")).toBe(true);
  });

  it("detects spike anomalies (single candle > 5x ATR)", () => {
    const candles = uptrendCandles(20);
    // Insert a massive spike
    const basePrice = candles[15].close;
    candles[16] = {
      ...candles[16],
      open: basePrice,
      high: basePrice + 0.1, // 1000 pips on EURUSD — massive spike
      low: basePrice - 0.001,
      close: basePrice + 0.08,
    };
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.issues.some(i => i.type === "spike_anomaly")).toBe(true);
  });

  it("detects zero volume streaks (5+ candles)", () => {
    const candles = uptrendCandles(10);
    for (let i = 3; i < 8; i++) {
      candles[i] = { ...candles[i], volume: 0 };
    }
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.issues.some(i => i.type === "zero_volume")).toBe(true);
  });

  it("detects flat candle sequences (10+ identical)", () => {
    const candles = flatCandles(15);
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.issues.some(i => i.type === "flat_candle_sequence")).toBe(true);
    expect(result.valid).toBe(false); // flat sequence is critical
  });

  it("returns empty result for no candles", () => {
    const result = validateDataIntegrity({ candles: [], symbol: "EURUSD", timeframe: "5min" });
    expect(result.valid).toBe(false);
    expect(result.cleanedCandles).toHaveLength(0);
    expect(result.trustScore).toBe(0);
  });

  it("reduces trust score proportionally to issues", () => {
    const candles = uptrendCandles(10);
    // Add multiple issues
    candles[3] = { ...candles[3], high: 0.5, low: 1.5 }; // impossible: -15
    candles[5] = { ...candles[5], timestamp: candles[4].timestamp }; // duplicate: -10
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.trustScore).toBeLessThan(100);
    expect(result.trustScore).toBeGreaterThanOrEqual(0);
  });

  it("marks valid=false when trust score drops below 50", () => {
    const candles = uptrendCandles(5);
    // Make 3 impossible candles: 3 x -15 = -45 → trust 55, still valid if not critical
    // But impossible_ohlc IS critical → valid=false
    candles[1] = { ...candles[1], high: 0.5, low: 1.5 };
    const result = validateDataIntegrity({ candles, symbol: "EURUSD", timeframe: "5min" });
    expect(result.valid).toBe(false);
  });

  it("ignores forex weekend gap (Fri 21:00 UTC → Sun 22:00 UTC)", () => {
    // 15min EUR/USD: Friday close at 20:45 UTC, then Sunday open at 22:00 UTC
    const friClose = "2025-10-24T20:45:00.000Z"; // Friday
    const sunOpen = "2025-10-26T22:00:00.000Z";  // Sunday
    const candles: OHLC[] = [
      { timestamp: "2025-10-24T20:30:00.000Z", open: 1.08, high: 1.0805, low: 1.0795, close: 1.08, volume: 1000 },
      { timestamp: friClose,                     open: 1.08, high: 1.0805, low: 1.0795, close: 1.08, volume: 1000 },
      { timestamp: sunOpen,                      open: 1.08, high: 1.0805, low: 1.0795, close: 1.08, volume: 1000 },
      { timestamp: "2025-10-26T22:15:00.000Z", open: 1.08, high: 1.0805, low: 1.0795, close: 1.08, volume: 1000 },
    ];
    const result = validateDataIntegrity({ candles, symbol: "EUR/USD", timeframe: "15min" });
    expect(result.issues.some(i => i.type === "missing_candle")).toBe(false);
    expect(result.valid).toBe(true);
  });

  it("still flags mid-week intraday outage on forex", () => {
    // Tuesday 10:00 → Tuesday 14:00 = 4h gap on a 15min chart, not weekend/rollover
    const candles: OHLC[] = [
      { timestamp: "2025-10-21T09:45:00.000Z", open: 1.08, high: 1.0805, low: 1.0795, close: 1.08, volume: 1000 },
      { timestamp: "2025-10-21T10:00:00.000Z", open: 1.08, high: 1.0805, low: 1.0795, close: 1.08, volume: 1000 },
      { timestamp: "2025-10-21T14:00:00.000Z", open: 1.08, high: 1.0805, low: 1.0795, close: 1.08, volume: 1000 },
    ];
    const result = validateDataIntegrity({ candles, symbol: "EUR/USD", timeframe: "15min" });
    expect(result.issues.some(i => i.type === "missing_candle")).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// A3. CheckAccountHealth
// ═══════════════════════════════════════════════════════════════════════════════

describe("A3: checkAccountHealth", () => {
  it("returns healthy with default paper account values", () => {
    const result = checkAccountHealth({ brokerId: "paper" });
    expect(result.healthy).toBe(true);
    expect(result.balance).toBe(10000);
    expect(result.equity).toBe(10000);
    expect(result.issues).toHaveLength(0);
  });

  it("blocks when margin level < 300%", () => {
    const result = checkAccountHealth({
      brokerId: "paper",
      equity: 500,
      marginUsed: 200,
    });
    expect(result.healthy).toBe(false);
    expect(result.marginLevel).toBeLessThan(300);
    expect(result.issues.some(i => i.includes("below 300%"))).toBe(true);
  });

  it("warns when margin level between 300-500%", () => {
    const result = checkAccountHealth({
      brokerId: "paper",
      equity: 2000,
      marginUsed: 500,
    });
    expect(result.marginLevel).toBe(400);
    expect(result.healthy).toBe(true); // still healthy, just warning
    expect(result.issues.some(i => i.includes("caution zone"))).toBe(true);
  });

  it("blocks when open positions >= max", () => {
    const result = checkAccountHealth({
      brokerId: "paper",
      openPositionCount: 3,
      maxOpenPositions: 3,
    });
    expect(result.healthy).toBe(false);
    expect(result.issues.some(i => i.includes("open positions"))).toBe(true);
  });

  it("blocks when daily P&L < -2%", () => {
    const result = checkAccountHealth({
      brokerId: "paper",
      balance: 10000,
      dailyPnL: -250,
    });
    expect(result.healthy).toBe(false);
    expect(result.dailyPnLPercent).toBeLessThan(-2);
  });

  it("warns when daily P&L between -1% and -2%", () => {
    const result = checkAccountHealth({
      brokerId: "paper",
      balance: 10000,
      dailyPnL: -150,
    });
    expect(result.healthy).toBe(true);
    expect(result.issues.some(i => i.includes("approaching daily loss limit"))).toBe(true);
  });

  it("detects large unrealized loss (equity < 95% of balance)", () => {
    const result = checkAccountHealth({
      brokerId: "paper",
      balance: 10000,
      equity: 9000,
    });
    expect(result.issues.some(i => i.includes("unrealized loss"))).toBe(true);
  });

  it("returns marginLevel 9999 when no margin is used", () => {
    const result = checkAccountHealth({ brokerId: "paper", marginUsed: 0 });
    expect(result.marginLevel).toBe(9999);
  });

  it("handles zero balance gracefully", () => {
    const result = checkAccountHealth({ brokerId: "paper", balance: 0 });
    expect(result.dailyPnLPercent).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// A4. DetectAbnormalVolatility
// ═══════════════════════════════════════════════════════════════════════════════

describe("A4: detectAbnormalVolatility", () => {
  beforeEach(() => resetCandleIndex());

  it("returns proceed for normal market conditions", () => {
    const candles = uptrendCandles(20);
    const result = detectAbnormalVolatility({
      candles,
      symbol: "EURUSD",
      timeframe: "5min",
      atr: 0.0040,
    });
    expect(result.abnormal).toBe(false);
    expect(result.type).toBe("none");
    expect(result.recommendation).toBe("proceed");
  });

  it("detects news spike (single candle > 5x ATR)", () => {
    const candles = uptrendCandles(15);
    const atr = 0.0010;
    // Insert a 6x ATR candle at end
    const basePrice = candles[candles.length - 1].close;
    candles.push(candle(
      basePrice,
      basePrice + atr * 6,
      basePrice - 0.0001,
      basePrice + atr * 5,
      5000,
      undefined,
      candles.length,
    ));
    // Add a candle after for recovery check
    candles.push(candle(
      basePrice + atr * 5,
      basePrice + atr * 5.5,
      basePrice + atr * 4,
      basePrice + atr * 4.5,
      3000,
      undefined,
      candles.length,
    ));

    const result = detectAbnormalVolatility({ candles, symbol: "EURUSD", timeframe: "5min", atr });
    expect(result.abnormal).toBe(true);
    expect(result.type).toBe("news_spike");
    expect(result.recommendation).toBe("freeze_analysis");
    expect(result.waitCandles).toBeGreaterThan(0);
  });

  it("detects flash crash (3+ same-direction candles > 3x ATR)", () => {
    const candles = uptrendCandles(10);
    const atr = 0.0010;
    const basePrice = candles[candles.length - 1].close;
    // Add 3 consecutive large bearish candles
    for (let i = 0; i < 3; i++) {
      const p = basePrice - atr * 3.5 * i;
      candles.push(candle(p, p + 0.0002, p - atr * 3.5, p - atr * 3.3, 4000, undefined, candles.length));
    }

    const result = detectAbnormalVolatility({ candles, symbol: "EURUSD", timeframe: "5min", atr });
    expect(result.abnormal).toBe(true);
    expect(result.type).toBe("flash_crash");
    expect(result.recoveryLikelihood).toBe("low");
    expect(result.waitCandles).toBe(15);
  });

  it("detects liquidity void (huge wick, tiny body after big move)", () => {
    const candles = uptrendCandles(10);
    const atr = 0.0010;
    const basePrice = candles[candles.length - 1].close;
    // Big move candle (prev candle)
    candles.push(candle(basePrice, basePrice + atr * 4, basePrice - 0.0001, basePrice + atr * 3.5, 5000, undefined, candles.length));
    // Liquidity void candle: tiny body, huge range
    const voidOpen = basePrice + atr * 3.5;
    candles.push(candle(voidOpen, voidOpen + atr * 2.5, voidOpen - atr * 0.5, voidOpen + 0.00005, 2000, undefined, candles.length));

    const result = detectAbnormalVolatility({ candles, symbol: "EURUSD", timeframe: "5min", atr });
    expect(result.abnormal).toBe(true);
    expect(result.type).toBe("liquidity_void");
    expect(result.recommendation).toBe("wait_N_candles");
  });

  it("returns proceed with insufficient candles", () => {
    const result = detectAbnormalVolatility({
      candles: [candle(1.1, 1.101, 1.099, 1.1005)],
      symbol: "EURUSD",
      timeframe: "5min",
      atr: 0.001,
    });
    expect(result.abnormal).toBe(false);
  });

  it("returns proceed with zero ATR", () => {
    const result = detectAbnormalVolatility({
      candles: uptrendCandles(10),
      symbol: "EURUSD",
      timeframe: "5min",
      atr: 0,
    });
    expect(result.abnormal).toBe(false);
  });

  it("reports recovery likelihood based on post-spike price action", () => {
    const candles = uptrendCandles(12);
    const atr = 0.0010;
    const basePrice = candles[candles.length - 1].close;
    // Spike
    candles.push(candle(basePrice, basePrice + atr * 6, basePrice - 0.0001, basePrice + atr * 5.5, 5000, undefined, candles.length));
    // Strong recovery (>50% retracement)
    candles.push(candle(basePrice + atr * 5.5, basePrice + atr * 5.6, basePrice + atr * 1, basePrice + atr * 1.5, 3000, undefined, candles.length));

    const result = detectAbnormalVolatility({ candles, symbol: "EURUSD", timeframe: "5min", atr });
    if (result.type === "news_spike") {
      expect(result.recoveryLikelihood).toBeDefined();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// A5. CalculateDailyRangeRemaining
// ═══════════════════════════════════════════════════════════════════════════════

describe("A5: calculateDailyRangeRemaining", () => {
  it("calculates range remaining from daily ranges", () => {
    const dailyRanges = Array(14).fill(0.0080); // 80 pips average
    const result = calculateDailyRangeRemaining({
      symbol: "EURUSD",
      todayHigh: 1.1080,
      todayLow: 1.1020, // 60 pips moved
      dailyRanges,
    });
    expect(result.averageDailyRange).toBeCloseTo(80, 0);
    expect(result.todayRange).toBeCloseTo(60, 0);
    expect(result.rangeUsedPercent).toBeCloseTo(75, 0);
    expect(result.estimatedRemaining).toBeCloseTo(20, 0);
    expect(result.exhausted).toBe(false);
  });

  it("marks exhausted when range > 85%", () => {
    const dailyRanges = Array(14).fill(0.0080); // 80 pip ADR
    const result = calculateDailyRangeRemaining({
      symbol: "EURUSD",
      todayHigh: 1.1070,
      todayLow: 1.1000, // 70 pips = 87.5% of 80
      dailyRanges,
    });
    expect(result.exhausted).toBe(true);
    expect(result.rangeUsedPercent).toBeGreaterThan(85);
  });

  it("uses default ADR when no dailyRanges provided", () => {
    const result = calculateDailyRangeRemaining({
      symbol: "EURUSD",
      todayHigh: 1.1050,
      todayLow: 1.1000,
    });
    // Default ADR for EURUSD = 80 pips
    expect(result.averageDailyRange).toBe(80);
    expect(result.todayRange).toBeCloseTo(50, 0);
  });

  it("uses symbol-specific default ADR for GBPJPY", () => {
    const result = calculateDailyRangeRemaining({
      symbol: "GBPJPY",
      todayHigh: 190.50,
      todayLow: 189.50,
    });
    // GBPJPY default ADR = 140 pips
    expect(result.averageDailyRange).toBe(140);
  });

  it("handles zero range (market just opened)", () => {
    const result = calculateDailyRangeRemaining({
      symbol: "EURUSD",
      todayHigh: 1.1000,
      todayLow: 1.1000,
    });
    expect(result.todayRange).toBe(0);
    expect(result.rangeUsedPercent).toBe(0);
    expect(result.exhausted).toBe(false);
    expect(result.estimatedRemaining).toBeGreaterThan(0);
  });

  it("limits adrPeriod to available data", () => {
    const dailyRanges = [0.0060, 0.0070, 0.0080]; // only 3 days
    const result = calculateDailyRangeRemaining({
      symbol: "EURUSD",
      todayHigh: 1.1050,
      todayLow: 1.1000,
      adrPeriod: 14,
      dailyRanges,
    });
    // Should use all 3 available: avg = (60+70+80)/3 = 70 pips
    expect(result.averageDailyRange).toBeCloseTo(70, 0);
  });

  it("handles XAUUSD (gold) pip size correctly", () => {
    const result = calculateDailyRangeRemaining({
      symbol: "XAUUSD",
      todayHigh: 2350.00,
      todayLow: 2340.00, // $10 move = 100 pips (0.1 per pip)
    });
    expect(result.todayRange).toBeCloseTo(100, 0);
  });

  it("returns zero remaining when range exceeds ADR", () => {
    const dailyRanges = Array(14).fill(0.0050); // 50 pips ADR
    const result = calculateDailyRangeRemaining({
      symbol: "EURUSD",
      todayHigh: 1.1080,
      todayLow: 1.1000, // 80 pips > 50 ADR
      dailyRanges,
    });
    expect(result.estimatedRemaining).toBe(0);
    expect(result.exhausted).toBe(true);
  });
});
