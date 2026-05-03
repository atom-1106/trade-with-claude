/**
 * F3. CalculateVWAP — Volume-Weighted Average Price
 *
 * Institutional benchmark. Above VWAP = bullish intraday, below = bearish.
 * Primarily for equities/crypto. For forex, supplementary only.
 */

import { OHLC } from "../../types.js";

export interface CalculateVWAPInput {
  candles: OHLC[];
  showBands: boolean;
}

export interface CalculateVWAPOutput {
  vwap: number;
  upperBand1: number;
  lowerBand1: number;
  upperBand2: number;
  lowerBand2: number;
  priceRelativeToVWAP: "above" | "below" | "at";
  intradayBias: "bullish" | "bearish";
}

export function calculateVWAP(input: CalculateVWAPInput): CalculateVWAPOutput {
  const { candles, showBands } = input;

  if (candles.length === 0) {
    return {
      vwap: 0, upperBand1: 0, lowerBand1: 0,
      upperBand2: 0, lowerBand2: 0,
      priceRelativeToVWAP: "at", intradayBias: "bullish",
    };
  }

  // VWAP = cumulative(typical_price * volume) / cumulative(volume)
  let cumulativeTPV = 0;
  let cumulativeVolume = 0;
  const vwapValues: number[] = [];
  const typicalPrices: number[] = [];

  for (const c of candles) {
    const tp = (c.high + c.low + c.close) / 3;
    typicalPrices.push(tp);
    cumulativeTPV += tp * c.volume;
    cumulativeVolume += c.volume;
    vwapValues.push(cumulativeVolume > 0 ? cumulativeTPV / cumulativeVolume : tp);
  }

  const vwap = vwapValues[vwapValues.length - 1];

  // Standard deviation bands
  let variance = 0;
  for (let i = 0; i < candles.length; i++) {
    const diff = typicalPrices[i] - vwap;
    variance += diff * diff * candles[i].volume;
  }
  const stdDev = cumulativeVolume > 0 ? Math.sqrt(variance / cumulativeVolume) : 0;

  const upperBand1 = vwap + stdDev;
  const lowerBand1 = vwap - stdDev;
  const upperBand2 = vwap + 2 * stdDev;
  const lowerBand2 = vwap - 2 * stdDev;

  const currentPrice = candles[candles.length - 1].close;
  const tolerance = stdDev * 0.1;

  let priceRelativeToVWAP: "above" | "below" | "at";
  if (currentPrice > vwap + tolerance) priceRelativeToVWAP = "above";
  else if (currentPrice < vwap - tolerance) priceRelativeToVWAP = "below";
  else priceRelativeToVWAP = "at";

  return {
    vwap,
    upperBand1,
    lowerBand1,
    upperBand2,
    lowerBand2,
    priceRelativeToVWAP,
    intradayBias: priceRelativeToVWAP === "below" ? "bearish" : "bullish",
  };
}
