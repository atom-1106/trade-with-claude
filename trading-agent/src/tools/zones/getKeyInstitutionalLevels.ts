/**
 * D5. GetKeyInstitutionalLevels — Every level pros mark before the day starts
 *
 * PDH, PDL, PWH, PWL, daily/weekly/monthly opens, round numbers.
 * These are magnets that algos target. If one of these is between
 * your entry and TP — your TP is a fantasy.
 */

import { InstitutionalLevel, InstitutionalLevelType, LevelSignificance } from "../../types.js";

export interface GetKeyInstitutionalLevelsInput {
  symbol: string;
  currentPrice: number;
  previousDayHigh?: number;
  previousDayLow?: number;
  previousDayClose?: number;
  previousWeekHigh?: number;
  previousWeekLow?: number;
  previousMonthHigh?: number;
  previousMonthLow?: number;
  dailyOpen?: number;
  weeklyOpen?: number;
  monthlyOpen?: number;
}

export interface GetKeyInstitutionalLevelsOutput {
  levels: InstitutionalLevel[];
}

export function getKeyInstitutionalLevels(input: GetKeyInstitutionalLevelsInput): GetKeyInstitutionalLevelsOutput {
  const { symbol, currentPrice } = input;
  const levels: InstitutionalLevel[] = [];

  const addLevel = (
    type: InstitutionalLevelType,
    price: number | undefined,
    significance: LevelSignificance,
  ) => {
    if (price === undefined || price === 0) return;
    const distance = price - currentPrice;
    levels.push({
      type,
      price,
      distanceFromCurrent: distance,
      asResistance: price > currentPrice,
      asSupport: price < currentPrice,
      significance,
    });
  };

  // Major levels (algo-targeted)
  addLevel("PDH", input.previousDayHigh, "major");
  addLevel("PDL", input.previousDayLow, "major");
  addLevel("PWH", input.previousWeekHigh, "major");
  addLevel("PWL", input.previousWeekLow, "major");

  // Moderate levels
  addLevel("PMH", input.previousMonthHigh, "moderate");
  addLevel("PML", input.previousMonthLow, "moderate");
  addLevel("daily_open", input.dailyOpen, "moderate");
  addLevel("weekly_open", input.weeklyOpen, "moderate");
  addLevel("monthly_open", input.monthlyOpen, "moderate");

  // Round numbers (psychological levels)
  const roundLevels = generateRoundNumbers(symbol, currentPrice);
  for (const rl of roundLevels) {
    addLevel(rl.type, rl.price, rl.significance);
  }

  // Sort by distance from current price
  levels.sort((a, b) => Math.abs(a.distanceFromCurrent) - Math.abs(b.distanceFromCurrent));

  return { levels };
}

interface RoundLevel {
  type: InstitutionalLevelType;
  price: number;
  significance: LevelSignificance;
}

function generateRoundNumbers(symbol: string, currentPrice: number): RoundLevel[] {
  const s = symbol.toUpperCase();
  const levels: RoundLevel[] = [];

  let majorStep: number;
  let halfStep: number;
  let quarterStep: number;

  if (s.includes("JPY")) {
    majorStep = 1.0;    // 150.000, 151.000
    halfStep = 0.5;     // 150.500
    quarterStep = 0.25; // 150.250
  } else if (s.includes("XAU")) {
    majorStep = 100;    // 2000, 2100
    halfStep = 50;      // 2050
    quarterStep = 25;   // 2025
  } else if (s.includes("BTC")) {
    majorStep = 1000;
    halfStep = 500;
    quarterStep = 250;
  } else {
    majorStep = 0.01;   // 1.0800, 1.0900
    halfStep = 0.005;   // 1.0850
    quarterStep = 0.0025; // 1.0825
  }

  // Generate round numbers in a range around current price
  const range = majorStep * 3;
  const start = Math.floor((currentPrice - range) / quarterStep) * quarterStep;
  const end = Math.ceil((currentPrice + range) / quarterStep) * quarterStep;

  for (let price = start; price <= end; price += quarterStep) {
    const rounded = Math.round(price / quarterStep) * quarterStep;
    if (Math.abs(rounded - currentPrice) < quarterStep * 0.1) continue; // skip if AT current price

    const isMajor = Math.abs(rounded % majorStep) < majorStep * 0.001;
    const isHalf = !isMajor && Math.abs(rounded % halfStep) < halfStep * 0.001;

    if (isMajor) {
      levels.push({ type: "round_number", price: rounded, significance: "moderate" });
    } else if (isHalf) {
      levels.push({ type: "half_round", price: rounded, significance: "minor" });
    } else {
      levels.push({ type: "quarter_round", price: rounded, significance: "minor" });
    }
  }

  return levels;
}
