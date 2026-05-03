/**
 * A5. CalculateDailyRangeRemaining
 *
 * Determines how much "fuel" is left for the day. If EUR/USD normally
 * moves 80 pips/day and has already moved 75 pips, there's no statistical
 * basis for expecting another 40 pip move.
 *
 * Hard rules:
 *   - rangeUsedPercent > 85% → BLOCK (range exhausted)
 *   - rangeUsedPercent > 70% → reduce TP expectations
 */

import { priceToPips } from "../../utils.js";

export interface CalculateDailyRangeRemainingInput {
  symbol: string;
  todayHigh: number;
  todayLow: number;
  adrPeriod?: number;       // lookback for ADR (default: 14)
  dailyRanges?: number[];   // array of daily ranges (high-low) for ADR calculation
}

export interface CalculateDailyRangeRemainingOutput {
  averageDailyRange: number;   // ADR in pips
  todayRange: number;          // in pips
  rangeUsedPercent: number;
  estimatedRemaining: number;  // in pips
  exhausted: boolean;
}

export function calculateDailyRangeRemaining(input: CalculateDailyRangeRemainingInput): CalculateDailyRangeRemainingOutput {
  const { symbol, todayHigh, todayLow, dailyRanges = [] } = input;

  const todayRangeRaw = todayHigh - todayLow;
  const todayRange = priceToPips(todayRangeRaw, symbol);

  // Calculate ADR from provided daily ranges, or use default
  let adr: number;
  if (dailyRanges.length > 0) {
    const period = Math.min(dailyRanges.length, input.adrPeriod ?? 14);
    const recent = dailyRanges.slice(-period);
    const avgRange = recent.reduce((a, b) => a + b, 0) / recent.length;
    adr = priceToPips(avgRange, symbol);
  } else {
    // Default ADR estimates when no historical data provided
    adr = getDefaultADR(symbol);
  }

  const rangeUsedPercent = adr > 0 ? (todayRange / adr) * 100 : 0;
  const estimatedRemaining = Math.max(0, adr - todayRange);
  const exhausted = rangeUsedPercent > 85;

  return {
    averageDailyRange: Math.round(adr * 10) / 10,
    todayRange: Math.round(todayRange * 10) / 10,
    rangeUsedPercent: Math.round(rangeUsedPercent * 10) / 10,
    estimatedRemaining: Math.round(estimatedRemaining * 10) / 10,
    exhausted,
  };
}

/**
 * Default ADR estimates for common pairs (approximate, in pips).
 * Used only when no historical data is provided.
 */
function getDefaultADR(symbol: string): number {
  const s = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const defaults: Record<string, number> = {
    EURUSD: 80,
    GBPUSD: 100,
    USDJPY: 85,
    USDCHF: 70,
    AUDUSD: 70,
    USDCAD: 75,
    NZDUSD: 65,
    GBPJPY: 140,
    EURJPY: 100,
    EURGBP: 50,
    XAUUSD: 200,  // gold in pips (0.1 = 1 pip)
    BTCUSD: 2000, // bitcoin
  };

  return defaults[s] ?? 80; // default to 80 pips if unknown
}
