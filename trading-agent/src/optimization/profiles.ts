/**
 * Trading Profiles — Presets for candle fetch counts per timeframe
 *
 * Each profile defines:
 *   - entryTimeframe: string
 *   - entryCandleCount: number
 *   - htfTimeframes: string[]
 *   - htfCandleCounts: Record<string, number>
 *
 * Profiles are independent of tool window config.
 */

export interface TradingProfile {
  name: string;
  entryTimeframe: string;
  entryCandleCount: number;
  htfTimeframes: string[];
  htfCandleCounts: Record<string, number>;
}

export const PROFILES: TradingProfile[] = [
  {
    name: "scalp_1min",
    entryTimeframe: "1min",
    entryCandleCount: 300,
    htfTimeframes: ["5min", "15min"],
    htfCandleCounts: { "5min": 100, "15min": 60 },
  },
  {
    name: "scalp_5min",
    entryTimeframe: "5min",
    entryCandleCount: 300,
    htfTimeframes: ["15min", "1h"],
    htfCandleCounts: { "15min": 100, "1h": 60 },
  },
  {
    name: "intraday_15min",
    entryTimeframe: "15min",
    entryCandleCount: 300,
    htfTimeframes: ["1h", "4h"],
    htfCandleCounts: { "1h": 100, "4h": 60 },
  },
  {
    name: "swing_1h",
    entryTimeframe: "1h",
    entryCandleCount: 200,
    htfTimeframes: ["4h", "1day"],
    htfCandleCounts: { "4h": 100, "1day": 40 },
  },
  {
    name: "position_4h",
    entryTimeframe: "4h",
    entryCandleCount: 150,
    htfTimeframes: ["1day", "1week"],
    htfCandleCounts: { "1day": 60, "1week": 20 },
  },
];

export function getProfile(name: string): TradingProfile {
  return PROFILES.find((p) => p.name === name) ?? PROFILES[2]; // default: intraday_15min
}

export const DEFAULT_PROFILE = "intraday_15min";
