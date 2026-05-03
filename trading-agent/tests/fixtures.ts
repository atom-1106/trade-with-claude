/**
 * Shared test fixtures for the Trading Agent MCP Server.
 *
 * Provides realistic OHLC data, swing points, zones, and other
 * domain objects so every test file can focus on logic testing.
 */

import type {
  OHLC,
  SwingPoint,
  Zone,
  TrendResult,
  LiquidityPool,
  FVG,
  InstitutionalLevel,
  ConfluenceFactor,
  VolumeData,
  ATRResult,
  Blocker,
  PatternGrade,
} from "../src/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// OHLC Candle Generators
// ─────────────────────────────────────────────────────────────────────────────

let candleIndex = 0;

/**
 * Create a single OHLC candle.
 */
export function candle(
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1000,
  timestamp?: string,
  index?: number,
): OHLC {
  const idx = index ?? candleIndex++;
  return {
    open,
    high,
    low,
    close,
    volume,
    timestamp: timestamp ?? new Date(Date.now() - (1000 - idx) * 5 * 60000).toISOString(),
    index: idx,
  };
}

export function resetCandleIndex(): void {
  candleIndex = 0;
}

/**
 * Generate an uptrend series of candles.
 * Each candle's close > previous close, with natural pullbacks.
 */
export function uptrendCandles(count: number, startPrice = 1.1000, step = 0.0010): OHLC[] {
  resetCandleIndex();
  const candles: OHLC[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    // Every 4th candle is a minor pullback
    const isPullback = i > 0 && i % 4 === 0;
    const move = isPullback ? -step * 0.5 : step;
    const open = price;
    const close = price + move;
    const high = Math.max(open, close) + step * 0.3;
    const low = Math.min(open, close) - step * 0.2;
    candles.push(candle(open, high, low, close, 1000 + Math.floor(Math.random() * 500), undefined, i));
    price = close;
  }
  return candles;
}

/**
 * Generate a downtrend series of candles.
 */
export function downtrendCandles(count: number, startPrice = 1.2000, step = 0.0010): OHLC[] {
  resetCandleIndex();
  const candles: OHLC[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const isPullback = i > 0 && i % 4 === 0;
    const move = isPullback ? step * 0.5 : -step;
    const open = price;
    const close = price + move;
    const high = Math.max(open, close) + step * 0.2;
    const low = Math.min(open, close) - step * 0.3;
    candles.push(candle(open, high, low, close, 1000 + Math.floor(Math.random() * 500), undefined, i));
    price = close;
  }
  return candles;
}

/**
 * Generate a ranging (sideways) series of candles.
 */
export function rangingCandles(count: number, centerPrice = 1.1500, range = 0.0030): OHLC[] {
  resetCandleIndex();
  const candles: OHLC[] = [];
  let price = centerPrice;
  for (let i = 0; i < count; i++) {
    // Oscillate within range
    const direction = Math.sin(i * 0.8) > 0 ? 1 : -1;
    const move = direction * range * 0.3;
    const open = price;
    let close = price + move;
    // Clamp to range
    close = Math.max(centerPrice - range, Math.min(centerPrice + range, close));
    const high = Math.max(open, close) + range * 0.1;
    const low = Math.min(open, close) - range * 0.1;
    candles.push(candle(open, high, low, close, 800 + Math.floor(Math.random() * 400), undefined, i));
    price = close;
  }
  return candles;
}

/**
 * Generate candles with a specific pattern for testing swing point detection.
 * Creates clear HH, HL structure (uptrend → downtrend).
 */
export function swingTestCandles(): OHLC[] {
  resetCandleIndex();
  // Create a clear sequence: up → pullback → higher up → pullback → reversal
  const prices = [
    // Initial move up
    { o: 1.1000, h: 1.1010, l: 1.0990, c: 1.1008 },
    { o: 1.1008, h: 1.1020, l: 1.1000, c: 1.1018 },
    { o: 1.1018, h: 1.1035, l: 1.1015, c: 1.1030 },
    { o: 1.1030, h: 1.1050, l: 1.1028, c: 1.1048 }, // swing high area
    { o: 1.1048, h: 1.1052, l: 1.1040, c: 1.1042 },
    { o: 1.1042, h: 1.1045, l: 1.1030, c: 1.1032 },
    // Pullback (higher low)
    { o: 1.1032, h: 1.1038, l: 1.1020, c: 1.1022 }, // swing low area
    { o: 1.1022, h: 1.1028, l: 1.1018, c: 1.1025 },
    { o: 1.1025, h: 1.1035, l: 1.1022, c: 1.1033 },
    // Higher high
    { o: 1.1033, h: 1.1045, l: 1.1030, c: 1.1042 },
    { o: 1.1042, h: 1.1058, l: 1.1040, c: 1.1055 },
    { o: 1.1055, h: 1.1070, l: 1.1050, c: 1.1068 }, // higher swing high
    { o: 1.1068, h: 1.1072, l: 1.1055, c: 1.1058 },
    { o: 1.1058, h: 1.1062, l: 1.1045, c: 1.1048 },
    // Another pullback
    { o: 1.1048, h: 1.1052, l: 1.1035, c: 1.1038 }, // higher low
    { o: 1.1038, h: 1.1042, l: 1.1032, c: 1.1040 },
    { o: 1.1040, h: 1.1055, l: 1.1038, c: 1.1052 },
    // Reversal (lower high)
    { o: 1.1052, h: 1.1060, l: 1.1048, c: 1.1055 }, // lower high
    { o: 1.1055, h: 1.1058, l: 1.1040, c: 1.1042 },
    { o: 1.1042, h: 1.1045, l: 1.1025, c: 1.1028 },
    // Break down
    { o: 1.1028, h: 1.1035, l: 1.1010, c: 1.1015 },
    { o: 1.1015, h: 1.1020, l: 1.1000, c: 1.1005 },
    { o: 1.1005, h: 1.1012, l: 1.0990, c: 1.0995 },
    { o: 1.0995, h: 1.1002, l: 1.0980, c: 1.0985 },
  ];

  return prices.map((p, i) =>
    candle(p.o, p.h, p.l, p.c, 1000 + i * 50, new Date(Date.now() - (prices.length - i) * 5 * 60000).toISOString(), i),
  );
}

/**
 * Generate candles with a clear engulfing pattern at the end.
 */
export function engulfingCandles(): OHLC[] {
  resetCandleIndex();
  const base = downtrendCandles(8, 1.1100);
  // Add bullish engulfing at the end
  const lastClose = base[base.length - 1].close;
  const lastOpen = base[base.length - 1].open;
  // Small bearish candle
  const smallBear = candle(lastClose, lastClose + 0.0005, lastClose - 0.0010, lastClose - 0.0008, 800, undefined, base.length);
  // Large bullish candle engulfing
  const engulf = candle(
    smallBear.close - 0.0002,
    smallBear.open + 0.0015,
    smallBear.close - 0.0005,
    smallBear.open + 0.0012,
    2500,
    undefined,
    base.length + 1,
  );
  return [...base, smallBear, engulf];
}

/**
 * Generate candles with a pin bar at the end.
 */
export function pinBarCandles(type: "bullish" | "bearish" = "bullish"): OHLC[] {
  resetCandleIndex();
  if (type === "bearish") {
    const base = uptrendCandles(8, 1.0900);
    const lastClose = base[base.length - 1].close;
    // Bearish pin bar (shooting star): long upper wick, small body at bottom
    const pinBar = candle(
      lastClose + 0.0002,      // open near low area
      lastClose + 0.0040,      // high (long upper wick)
      lastClose - 0.0003,      // low near open
      lastClose,               // close near low
      1800,
      undefined,
      base.length,
    );
    return [...base, pinBar];
  }
  const base = downtrendCandles(8, 1.1100);
  const lastClose = base[base.length - 1].close;
  // Bullish pin bar: long lower wick, small body at top
  const pinBar = candle(
    lastClose - 0.0002,      // open near high
    lastClose + 0.0003,      // high
    lastClose - 0.0040,      // deep low (long wick)
    lastClose,               // close near high
    1800,
    undefined,
    base.length,
  );
  return [...base, pinBar];
}

// ─────────────────────────────────────────────────────────────────────────────
// Domain Object Factories
// ─────────────────────────────────────────────────────────────────────────────

export function makeSwingPoint(overrides: Partial<SwingPoint> = {}): SwingPoint {
  return {
    type: "swing_high",
    classification: "major",
    structureLabel: "HH",
    price: 1.1050,
    index: 10,
    time: new Date().toISOString(),
    strength: 3,
    ...overrides,
  };
}

export function makeZone(overrides: Partial<Zone> = {}): Zone {
  return {
    id: "zone_test_1",
    type: "demand",
    high: 1.1020,
    low: 1.1000,
    mid: 1.1010,
    timeframe: "15min",
    symbol: "EURUSD",
    strength: 7,
    status: "ACTIVE",
    freshness: "fresh",
    touches: 1,
    touchType: "wick",
    firstTouch: new Date().toISOString(),
    lastTouch: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

export function makeTrendResult(overrides: Partial<TrendResult> = {}): TrendResult {
  return {
    trend: "bullish",
    maturity: "mid",
    swingCount: 4,
    rangeDetected: false,
    lastSwingHigh: makeSwingPoint({ type: "swing_high", price: 1.1050, structureLabel: "HH" }),
    lastSwingLow: makeSwingPoint({ type: "swing_low", price: 1.0980, structureLabel: "HL" }),
    trendStartTime: new Date(Date.now() - 3600000).toISOString(),
    trendDuration: 20,
    reliability: "strong",
    ...overrides,
  };
}

export function makeLiquidityPool(overrides: Partial<LiquidityPool> = {}): LiquidityPool {
  return {
    type: "sellside",
    level: 1.0980,
    equalPoints: 3,
    estimatedStopVolume: "heavy",
    swept: false,
    distanceFromCurrent: 20,
    trendlineLiquidity: false,
    ...overrides,
  };
}

export function makeFVG(overrides: Partial<FVG> = {}): FVG {
  return {
    type: "bullish",
    high: 1.1030,
    low: 1.1010,
    gapSize: 0.0020,
    candleIndex: 5,
    time: new Date().toISOString(),
    filled: false,
    fillPercent: 0,
    age: 3,
    ...overrides,
  };
}

export function makeInstitutionalLevel(overrides: Partial<InstitutionalLevel> = {}): InstitutionalLevel {
  return {
    type: "PDH",
    price: 1.1100,
    distanceFromCurrent: 50,
    asResistance: true,
    asSupport: false,
    significance: "major",
    ...overrides,
  };
}

export function makeATR(overrides: Partial<ATRResult> = {}): ATRResult {
  return {
    atr: 0.0040,
    atrPips: 40,
    percentile: 50,
    expanding: false,
    contracting: false,
    ...overrides,
  };
}

export function makeBlocker(overrides: Partial<Blocker> = {}): Blocker {
  return {
    level: 1.1100,
    type: "resistance",
    strength: 7,
    distance: 50,
    likelyToPause: true,
    likelyToReverse: false,
    ...overrides,
  };
}

export function makeVolumeData(overrides: Partial<VolumeData> = {}): VolumeData {
  return {
    currentVolume: 1500,
    averageVolume: 1000,
    ratio: 1.5,
    trend: "increasing",
    climax: false,
    dryUp: false,
    ...overrides,
  };
}

export function makeConfluenceFactor(overrides: Partial<ConfluenceFactor> = {}): ConfluenceFactor {
  return {
    type: "zone",
    exactLevel: 1.1020,
    weight: 3,
    direction: "bullish",
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Timestamp Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create ISO timestamps relative to now.
 */
export function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60000).toISOString();
}

export function minutesFromNow(minutes: number): string {
  return new Date(Date.now() + minutes * 60000).toISOString();
}

export function hoursAgo(hours: number): string {
  return minutesAgo(hours * 60);
}

/**
 * Create a UTC date at specific hour/minute (today).
 */
export function utcTime(hour: number, minute = 0): string {
  const d = new Date();
  d.setUTCHours(hour, minute, 0, 0);
  return d.toISOString();
}

// ─────────────────────────────────────────────────────────────────────────────
// Invalid / Edge Case Data
// ─────────────────────────────────────────────────────────────────────────────

export function invalidCandle(): OHLC {
  return candle(1.1000, 1.0990, 1.1010, 1.1005); // high < low = impossible
}

export function zeroVolumeCandles(count: number): OHLC[] {
  resetCandleIndex();
  return Array.from({ length: count }, (_, i) =>
    candle(1.1000, 1.1010, 1.0990, 1.1005, 0, undefined, i),
  );
}

export function flatCandles(count: number): OHLC[] {
  resetCandleIndex();
  return Array.from({ length: count }, (_, i) =>
    candle(1.1000, 1.1010, 1.0990, 1.1005, 1000, undefined, i),
  );
}

export function spikeCandle(basePrice: number, spikeMultiplier: number, atr: number): OHLC {
  const spikeSize = atr * spikeMultiplier;
  return candle(basePrice, basePrice + spikeSize, basePrice - 0.0005, basePrice + spikeSize * 0.3, 5000);
}
