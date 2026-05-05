/**
 * Trading Profiles — Presets for candle fetch counts per timeframe
 *
 * Each profile defines:
 *   - entryTimeframe: string
 *   - entryCandleCount: number
 *   - htfTimeframes: string[]
 *   - htfCandleCounts: Record<string, number>
 *   - style: scalp | intraday | swing | position  (LLM-facing)
 *   - expectedHoldMinutes: [min, max]              (LLM-facing)
 *   - rrFloor: minimum acceptable RR for armed setups
 *   - expiryHoursDefault: default expiresAt horizon for armed setups
 *
 * Profiles are independent of tool window config.
 */

export type TradingStyle = "scalp" | "intraday" | "swing" | "position";

export interface TradingProfile {
  name: string;
  entryTimeframe: string;
  entryCandleCount: number;
  htfTimeframes: string[];
  htfCandleCounts: Record<string, number>;
  /** Trading style — drives RR/expiry/hold expectations passed to the LLM. */
  style: TradingStyle;
  /** Realistic hold-time window in minutes (informational hint to the LLM). */
  expectedHoldMinutes: [number, number];
  /** Minimum acceptable RR for armed setups (used by prompt rule 4). */
  rrFloor: number;
  /** Default expiresAt horizon in hours for armed setups (used by prompt rule 6). */
  expiryHoursDefault: number;
}

export const PROFILES: TradingProfile[] = [
  {
    name: "scalp_1min",
    entryTimeframe: "1min",
    entryCandleCount: 300,
    htfTimeframes: ["5min", "15min"],
    htfCandleCounts: { "5min": 100, "15min": 60 },
    style: "scalp",
    expectedHoldMinutes: [3, 30],
    rrFloor: 1.2,
    expiryHoursDefault: 1,
  },
  {
    name: "scalp_5min",
    entryTimeframe: "5min",
    entryCandleCount: 300,
    htfTimeframes: ["15min", "1h"],
    htfCandleCounts: { "15min": 100, "1h": 60 },
    style: "scalp",
    expectedHoldMinutes: [10, 90],
    rrFloor: 1.3,
    expiryHoursDefault: 2,
  },
  {
    name: "intraday_15min",
    entryTimeframe: "15min",
    entryCandleCount: 300,
    htfTimeframes: ["1h", "4h"],
    htfCandleCounts: { "1h": 100, "4h": 60 },
    style: "intraday",
    expectedHoldMinutes: [30, 240],
    rrFloor: 1.5,
    expiryHoursDefault: 4,
  },
  {
    name: "swing_1h",
    entryTimeframe: "1h",
    entryCandleCount: 200,
    htfTimeframes: ["4h", "1day"],
    htfCandleCounts: { "4h": 100, "1day": 40 },
    style: "swing",
    expectedHoldMinutes: [180, 1440],
    rrFloor: 2.0,
    expiryHoursDefault: 12,
  },
  {
    name: "position_4h",
    entryTimeframe: "4h",
    entryCandleCount: 150,
    htfTimeframes: ["1day", "1week"],
    htfCandleCounts: { "1day": 60, "1week": 20 },
    style: "position",
    expectedHoldMinutes: [720, 4320],
    rrFloor: 2.5,
    expiryHoursDefault: 24,
  },
];

export function getProfile(name: string): TradingProfile {
  return PROFILES.find((p) => p.name === name) ?? PROFILES[2]; // default: intraday_15min
}

export const DEFAULT_PROFILE = "intraday_15min";
