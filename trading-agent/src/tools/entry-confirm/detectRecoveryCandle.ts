/**
 * H2. DetectRecoveryCandle — After a liquidity sweep, validate recovery strength.
 */

import { OHLC } from "../../types.js";
import { bodySize, candleRange, isBullish, isBearish } from "../../utils.js";

export interface DetectRecoveryCandleInput {
  sweepCandle: OHLC;
  nextCandle: OHLC;
  sweepDirection: "bullish_sweep" | "bearish_sweep";
  avgBodySize?: number;
}

export interface DetectRecoveryCandleOutput {
  strongRecovery: boolean;
  recoveryCandle: {
    bodyPercent: number;
    closedInDirection: boolean;
    bodyVsAverage: number;
  };
  recommendation: "enter" | "wait" | "skip";
}

export function detectRecoveryCandle(input: DetectRecoveryCandleInput): DetectRecoveryCandleOutput {
  const { sweepCandle, nextCandle, sweepDirection, avgBodySize = 0 } = input;

  const body = bodySize(nextCandle);
  const range = candleRange(nextCandle);
  const bodyPct = range > 0 ? (body / range) * 100 : 0;

  // After bullish sweep (swept lows), expect bullish recovery
  const closedInDirection = sweepDirection === "bullish_sweep"
    ? isBullish(nextCandle)
    : isBearish(nextCandle);

  const bodyVsAvg = avgBodySize > 0 ? body / avgBodySize : 1;
  const strongRecovery = bodyPct >= 60 && closedInDirection && bodyVsAvg >= 1.0;

  let recommendation: "enter" | "wait" | "skip";
  if (strongRecovery && bodyVsAvg >= 1.3) recommendation = "enter";
  else if (closedInDirection && bodyPct >= 40) recommendation = "wait";
  else recommendation = "skip";

  return {
    strongRecovery,
    recoveryCandle: {
      bodyPercent: Math.round(bodyPct * 100) / 100,
      closedInDirection,
      bodyVsAverage: Math.round(bodyVsAvg * 100) / 100,
    },
    recommendation,
  };
}
