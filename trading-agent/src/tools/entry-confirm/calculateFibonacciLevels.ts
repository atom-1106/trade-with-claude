/**
 * H4. CalculateFibonacciLevels — Retracement & extension levels + OTE zone.
 */

export interface CalculateFibonacciLevelsInput {
  swingHigh: number;
  swingLow: number;
  direction: "retracement" | "extension";
  currentPrice?: number;
}

export interface FibLevels {
  "0.236": number;
  "0.382": number;
  "0.500": number;
  "0.618": number;
  "0.702": number;
  "0.786": number;
  "1.000": number;
  "1.272": number;
  "1.618": number;
  "2.000": number;
  "2.618": number;
}

export interface CalculateFibonacciLevelsOutput {
  levels: FibLevels;
  oteZone: { high: number; low: number; mid: number };
  currentPriceLevel?: string;
}

export function calculateFibonacciLevels(input: CalculateFibonacciLevelsInput): CalculateFibonacciLevelsOutput {
  const { swingHigh, swingLow, direction, currentPrice } = input;
  const range = swingHigh - swingLow;

  const calc = (ratio: number): number => {
    if (direction === "retracement") {
      // Retracement from high: high - range * ratio
      return swingHigh - range * ratio;
    }
    // Extension above high
    return swingHigh + range * (ratio - 1);
  };

  const levels: FibLevels = {
    "0.236": calc(0.236),
    "0.382": calc(0.382),
    "0.500": calc(0.500),
    "0.618": calc(0.618),
    "0.702": calc(0.702),
    "0.786": calc(0.786),
    "1.000": direction === "retracement" ? swingLow : swingHigh,
    "1.272": swingHigh + range * 0.272,
    "1.618": swingHigh + range * 0.618,
    "2.000": swingHigh + range * 1.0,
    "2.618": swingHigh + range * 1.618,
  };

  const oteZone = {
    high: calc(0.618),
    low: calc(0.786),
    mid: calc(0.702),
  };

  let currentPriceLevel: string | undefined;
  if (currentPrice !== undefined && direction === "retracement") {
    const pct = range > 0 ? (swingHigh - currentPrice) / range : 0;
    if (pct >= 0.618 && pct <= 0.786) currentPriceLevel = "OTE zone (0.618-0.786)";
    else if (pct < 0.236) currentPriceLevel = "above 0.236 (shallow)";
    else if (pct < 0.382) currentPriceLevel = "between 0.236 and 0.382";
    else if (pct < 0.5) currentPriceLevel = "between 0.382 and 0.500";
    else if (pct < 0.618) currentPriceLevel = "between 0.500 and 0.618";
    else if (pct > 0.786) currentPriceLevel = "below 0.786 (deep)";
    else currentPriceLevel = `at ${(pct * 100).toFixed(1)}% retracement`;
  }

  return { levels, oteZone, currentPriceLevel };
}
