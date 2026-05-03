/**
 * F10. CalculateRSI — Raw RSI value with context
 *
 * RSI alone = WEAK signal.
 * RSI extreme + at a key zone + divergence = STRONG.
 * Score weight: supplementary only.
 */

import { OHLC } from "../../types.js";

export interface CalculateRSIInput {
  candles: OHLC[];
  period?: number;
}

export interface CalculateRSIOutput {
  rsi: number;
  zone: "overbought" | "neutral" | "oversold";
  extreme: boolean;
  trend: "rising" | "falling" | "flat";
  values: number[];
}

export function calculateRSI(input: CalculateRSIInput): CalculateRSIOutput {
  const { candles, period = 14 } = input;

  if (candles.length < period + 1) {
    return { rsi: 50, zone: "neutral", extreme: false, trend: "flat", values: [] };
  }

  const closes = candles.map(c => c.close);
  const values: number[] = [];

  let avgGain = 0;
  let avgLoss = 0;

  // Initial averages (SMA of first period)
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }
  avgGain /= period;
  avgLoss /= period;

  const firstRSI = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  values.push(firstRSI);

  // Wilder's smoothed RSI for remaining periods
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    const rsi = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    values.push(rsi);
  }

  const rsi = values[values.length - 1];

  // Zone classification
  let zone: CalculateRSIOutput["zone"];
  if (rsi >= 70) zone = "overbought";
  else if (rsi <= 30) zone = "oversold";
  else zone = "neutral";

  const extreme = rsi >= 80 || rsi <= 20;

  // Trend (compare last 3 values)
  let trend: CalculateRSIOutput["trend"] = "flat";
  if (values.length >= 3) {
    const last3 = values.slice(-3);
    const rising = last3[2] > last3[1] && last3[1] > last3[0];
    const falling = last3[2] < last3[1] && last3[1] < last3[0];
    if (rising) trend = "rising";
    else if (falling) trend = "falling";
  }

  // Return last N values for divergence detection
  const returnValues = values.slice(-20);

  return { rsi: Math.round(rsi * 100) / 100, zone, extreme, trend, values: returnValues };
}
