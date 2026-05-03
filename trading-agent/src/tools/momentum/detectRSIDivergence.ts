/**
 * F8. DetectRSIDivergence — RSI divergence detection
 *
 * CRITICAL DISTINCTION:
 *   Regular divergence = REVERSAL signal (price HH + RSI LH → bearish)
 *   Hidden divergence = CONTINUATION signal (price HL + RSI LL → bullish)
 *   Mixing them up = trading the WRONG direction.
 */

import { OHLC, SwingPoint } from "../../types.js";
import { calculateRSI as calcRSI } from "../../utils.js";

export interface DetectRSIDivergenceInput {
  candles: OHLC[];
  rsiPeriod?: number;
  swingPoints: SwingPoint[];
}

export interface RSIDivergence {
  type: "regular_bearish" | "regular_bullish" | "hidden_bearish" | "hidden_bullish";
  priceSwing1: { price: number; index: number };
  priceSwing2: { price: number; index: number };
  rsiSwing1: number;
  rsiSwing2: number;
  implication: "reversal" | "continuation";
  strength: "strong" | "moderate" | "weak";
}

export interface DetectRSIDivergenceOutput {
  divergences: RSIDivergence[];
}

export function detectRSIDivergence(input: DetectRSIDivergenceInput): DetectRSIDivergenceOutput {
  const { candles, rsiPeriod = 14, swingPoints } = input;

  if (candles.length < rsiPeriod + 5) return { divergences: [] };

  const closes = candles.map(c => c.close);
  const rsiValues = computeRSISeries(closes, rsiPeriod);
  const divergences: RSIDivergence[] = [];

  // Compare last 2-3 swing highs for bearish divergence
  const swingHighs = swingPoints.filter(s => s.type === "swing_high").slice(-3);
  for (let i = 0; i < swingHighs.length - 1; i++) {
    const sw1 = swingHighs[i];
    const sw2 = swingHighs[i + 1];
    const rsi1 = getRSIAtIndex(rsiValues, candles, sw1.index);
    const rsi2 = getRSIAtIndex(rsiValues, candles, sw2.index);

    if (rsi1 === null || rsi2 === null) continue;

    // Regular bearish: price HH, RSI LH
    if (sw2.price > sw1.price && rsi2 < rsi1) {
      const priceDiff = (sw2.price - sw1.price) / sw1.price;
      const rsiDiff = rsi1 - rsi2;
      divergences.push({
        type: "regular_bearish",
        priceSwing1: { price: sw1.price, index: sw1.index },
        priceSwing2: { price: sw2.price, index: sw2.index },
        rsiSwing1: rsi1,
        rsiSwing2: rsi2,
        implication: "reversal",
        strength: getStrength(priceDiff, rsiDiff),
      });
    }

    // Hidden bearish: price LH, RSI HH (continuation of downtrend)
    if (sw2.price < sw1.price && rsi2 > rsi1) {
      const priceDiff = (sw1.price - sw2.price) / sw1.price;
      const rsiDiff = rsi2 - rsi1;
      divergences.push({
        type: "hidden_bearish",
        priceSwing1: { price: sw1.price, index: sw1.index },
        priceSwing2: { price: sw2.price, index: sw2.index },
        rsiSwing1: rsi1,
        rsiSwing2: rsi2,
        implication: "continuation",
        strength: getStrength(priceDiff, rsiDiff),
      });
    }
  }

  // Compare last 2-3 swing lows for bullish divergence
  const swingLows = swingPoints.filter(s => s.type === "swing_low").slice(-3);
  for (let i = 0; i < swingLows.length - 1; i++) {
    const sw1 = swingLows[i];
    const sw2 = swingLows[i + 1];
    const rsi1 = getRSIAtIndex(rsiValues, candles, sw1.index);
    const rsi2 = getRSIAtIndex(rsiValues, candles, sw2.index);

    if (rsi1 === null || rsi2 === null) continue;

    // Regular bullish: price LL, RSI HL
    if (sw2.price < sw1.price && rsi2 > rsi1) {
      const priceDiff = (sw1.price - sw2.price) / sw1.price;
      const rsiDiff = rsi2 - rsi1;
      divergences.push({
        type: "regular_bullish",
        priceSwing1: { price: sw1.price, index: sw1.index },
        priceSwing2: { price: sw2.price, index: sw2.index },
        rsiSwing1: rsi1,
        rsiSwing2: rsi2,
        implication: "reversal",
        strength: getStrength(priceDiff, rsiDiff),
      });
    }

    // Hidden bullish: price HL, RSI LL (continuation of uptrend)
    if (sw2.price > sw1.price && rsi2 < rsi1) {
      const priceDiff = (sw2.price - sw1.price) / sw1.price;
      const rsiDiff = rsi1 - rsi2;
      divergences.push({
        type: "hidden_bullish",
        priceSwing1: { price: sw1.price, index: sw1.index },
        priceSwing2: { price: sw2.price, index: sw2.index },
        rsiSwing1: rsi1,
        rsiSwing2: rsi2,
        implication: "continuation",
        strength: getStrength(priceDiff, rsiDiff),
      });
    }
  }

  return { divergences };
}

function computeRSISeries(closes: number[], period: number): number[] {
  const rsiValues: number[] = new Array(closes.length).fill(0);
  if (closes.length < period + 1) return rsiValues;

  let avgGain = 0;
  let avgLoss = 0;

  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }
  avgGain /= period;
  avgLoss /= period;

  rsiValues[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsiValues[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }

  return rsiValues;
}

function getRSIAtIndex(rsiValues: number[], candles: OHLC[], targetIndex: number): number | null {
  const candlePos = candles.findIndex(c => c.index === targetIndex);
  if (candlePos === -1 || candlePos >= rsiValues.length) return null;
  const val = rsiValues[candlePos];
  return val > 0 ? val : null;
}

function getStrength(priceDiff: number, rsiDiff: number): "strong" | "moderate" | "weak" {
  if (rsiDiff > 15 && priceDiff > 0.003) return "strong";
  if (rsiDiff > 8 || priceDiff > 0.002) return "moderate";
  return "weak";
}
