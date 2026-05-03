/**
 * E1. DetectFVG — Fair Value Gap (3-candle imbalance)
 *
 * When price moves so fast candle 1's high doesn't overlap candle 3's low
 * (or vice versa), there's a VOID. Price is magnetically attracted to fill it.
 *
 * FVGs are both TARGETS (price moves toward them) and ENTRY ZONES.
 * A half-filled FVG still has pull. Fully filled = dead.
 */

import { OHLC, FVG } from "../../types.js";
import { priceToPips } from "../../utils.js";
import { MarketContext, fvgMinSizePips } from "../context/marketContext.js";

export interface DetectFVGInput {
  candles: OHLC[];
  timeframe: string;
  symbol: string;
  lookback?: number;
  /** Explicit minimum FVG size in pips. If omitted and `ctx` is supplied,
   *  it's derived from ATR (~5% of ATR, floor 1 pip). Falls back to 1. */
  minGapSize?: number;
  /** Optional regime-adaptive parameter source. */
  ctx?: MarketContext;
}

export interface DetectFVGOutput {
  fvgs: Array<FVG & { imbalanceType: "fvg" | "large_body" | "void" }>;
}

export function detectFVG(input: DetectFVGInput): DetectFVGOutput {
  const {
    candles,
    timeframe,
    symbol,
    lookback = candles.length,
    ctx,
  } = input;
  const minGapSize = input.minGapSize ?? (ctx ? fvgMinSizePips(ctx) : 1);

  const data = candles.slice(-lookback);
  if (data.length < 3) return { fvgs: [] };

  const fvgs: DetectFVGOutput["fvgs"] = [];

  for (let i = 1; i < data.length - 1; i++) {
    const prev = data[i - 1];
    const curr = data[i];
    const next = data[i + 1];

    // Bullish FVG: candle 3's low > candle 1's high (gap above)
    if (next.low > prev.high) {
      const gapSize = priceToPips(next.low - prev.high, symbol);
      if (gapSize >= minGapSize) {
        const fvg = createFVG("bullish", prev.high, next.low, gapSize, curr, data, i, symbol);
        fvgs.push(fvg);
      }
    }

    // Bearish FVG: candle 1's low > candle 3's high (gap below)
    if (prev.low > next.high) {
      const gapSize = priceToPips(prev.low - next.high, symbol);
      if (gapSize >= minGapSize) {
        const fvg = createFVG("bearish", next.high, prev.low, gapSize, curr, data, i, symbol);
        fvgs.push(fvg);
      }
    }
  }

  return { fvgs };
}

function createFVG(
  type: "bullish" | "bearish",
  low: number,
  high: number,
  gapSize: number,
  middleCandle: OHLC,
  allCandles: OHLC[],
  middleIndex: number,
  symbol: string,
): DetectFVGOutput["fvgs"][0] {
  // Check how much has been filled by subsequent candles
  let maxFill = 0;
  for (let j = middleIndex + 2; j < allCandles.length; j++) {
    const c = allCandles[j];
    if (type === "bullish") {
      // Bearish candles filling the gap from above
      if (c.low < high) {
        const fillAmount = high - Math.max(c.low, low);
        maxFill = Math.max(maxFill, fillAmount);
      }
    } else {
      // Bullish candles filling the gap from below
      if (c.high > low) {
        const fillAmount = Math.min(c.high, high) - low;
        maxFill = Math.max(maxFill, fillAmount);
      }
    }
  }

  const gapRange = high - low;
  const fillPercent = gapRange > 0 ? Math.min(100, (maxFill / gapRange) * 100) : 0;
  const filled = fillPercent >= 95;

  const age = allCandles.length - 1 - middleIndex;

  // Sub-categorize
  let imbalanceType: "fvg" | "large_body" | "void" = "fvg";
  const bodyS = Math.abs(middleCandle.close - middleCandle.open);
  const rangeS = middleCandle.high - middleCandle.low;
  if (bodyS > rangeS * 0.85) imbalanceType = "large_body";
  if (gapSize > priceToPips(rangeS * 2, symbol)) imbalanceType = "void";

  return {
    type,
    high,
    low,
    gapSize,
    candleIndex: middleCandle.index,
    time: middleCandle.timestamp,
    filled,
    fillPercent: Math.round(fillPercent),
    age,
    imbalanceType,
  };
}
