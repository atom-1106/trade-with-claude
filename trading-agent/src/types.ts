/**
 * Core types for the Trading Agent MCP Server.
 *
 * These types represent the fundamental data structures used across all 83 tools.
 * Every type is designed to carry the exact information a professional trader
 * needs — no more, no less.
 */

// ─────────────────────────────────────────────────────────────────────────────
// OHLC & Market Data
// ─────────────────────────────────────────────────────────────────────────────

export interface OHLC {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timestamp: string; // ISO 8601
  index: number;     // position in the array (0 = oldest)
}

export type Timeframe =
  | "1min" | "5min" | "15min" | "30min"
  | "1h" | "2h" | "4h"
  | "1day" | "1week" | "1month";

export const TIMEFRAME_MINUTES: Record<Timeframe, number> = {
  "1min": 1,
  "5min": 5,
  "15min": 15,
  "30min": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "1day": 1440,
  "1week": 10080,
  "1month": 43200,
};

// ─────────────────────────────────────────────────────────────────────────────
// Swing Points — The skeleton of price action
// ─────────────────────────────────────────────────────────────────────────────

export type SwingType = "swing_high" | "swing_low";
export type SwingClassification = "major" | "minor";
export type StructureLabel = "HH" | "HL" | "LH" | "LL" | "EH" | "EL";

export interface SwingPoint {
  type: SwingType;
  classification: SwingClassification;
  structureLabel: StructureLabel;
  price: number;
  index: number;
  time: string;
  strength: number; // how many candles confirmed this swing
}

// ─────────────────────────────────────────────────────────────────────────────
// Trend
// ─────────────────────────────────────────────────────────────────────────────

export type TrendDirection = "bullish" | "bearish" | "range";
export type TrendMaturity = "early" | "mid" | "late" | "exhausting";
export type TrendReliability = "strong" | "moderate" | "weak";

export interface TrendResult {
  trend: TrendDirection;
  maturity: TrendMaturity;
  swingCount: number;
  rangeDetected: boolean;
  rangeBounds?: { high: number; low: number };
  lastSwingHigh: SwingPoint | null;
  lastSwingLow: SwingPoint | null;
  trendStartTime: string;
  trendDuration: number; // in candles
  reliability: TrendReliability;
}

// ─────────────────────────────────────────────────────────────────────────────
// Break of Structure (BOS) & Change of Character (CHoCH)
// ─────────────────────────────────────────────────────────────────────────────

export type BreakType = "close_above" | "wick_above" | "close_below" | "wick_below";
export type BreakStrength = "impulsive" | "strong" | "weak" | "marginal";
export type CHoCHType = "internal" | "external";
export type CHoCHSignificance = "minor" | "major";

export interface BOSResult {
  detected: boolean;
  direction: "bullish" | "bearish";
  breakLevel: number;
  breakCandle: { index: number; time: string; close: number };
  breakType: BreakType;
  volumeConfirmed: boolean;
  breakStrength: BreakStrength;
  potentialInducement: boolean;
  /**
   * True when price wicked through the swing level but failed to close beyond.
   * A wick-only event is NOT a confirmed BOS — it's a liquidity sweep / stop hunt.
   * Consumers should treat this as a reversal signal candidate, not continuation.
   */
  liquiditySweep?: boolean;
}

export interface CHoCHResult {
  detected: boolean;
  direction: "bullish_to_bearish" | "bearish_to_bullish";
  breakLevel: number;
  breakCandle: { index: number; time: string };
  chochType: CHoCHType;
  significance: CHoCHSignificance;
  implication: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Zones — Where price reacts
// ─────────────────────────────────────────────────────────────────────────────

export type ZoneType =
  | "support" | "resistance"
  | "supply" | "demand"
  | "bullish_OB" | "bearish_OB";

export type ZoneStatus = "ACTIVE" | "WEAKENED" | "BROKEN" | "ARCHIVED";
export type ZoneFreshness = "fresh" | "tested" | "retested" | "exhausted";
export type ZoneTouchType = "body" | "wick" | "mixed";
export type DepartureSpeed = "explosive" | "strong" | "gradual";

export type SDOrigin =
  | "rally_base_rally" | "rally_base_drop"
  | "drop_base_rally" | "drop_base_drop";

export interface Zone {
  id: string;
  type: ZoneType;
  high: number;
  low: number;
  mid: number;
  timeframe: string;
  symbol: string;
  strength: number;         // 0-10
  status: ZoneStatus;
  freshness: ZoneFreshness;
  touches: number;
  touchType: ZoneTouchType;
  firstTouch: string;
  lastTouch: string;
  createdAt: string;

  // Supply/Demand specific
  origin?: SDOrigin;
  impulseMagnitude?: number;
  departureSpeed?: DepartureSpeed;
  fresh?: boolean;
  mitigationCount?: number;
  lastMitigation?: string | null;

  // Order Block specific
  brokeBOS?: boolean;
  refinedOB?: boolean;
  overlapsOpposingOB?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fair Value Gap (FVG)
// ─────────────────────────────────────────────────────────────────────────────

export interface FVG {
  type: "bullish" | "bearish";
  high: number;
  low: number;
  gapSize: number;
  candleIndex: number;
  time: string;
  filled: boolean;
  fillPercent: number;
  age: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Liquidity
// ─────────────────────────────────────────────────────────────────────────────

export type LiquidityType = "buyside" | "sellside";
export type StopVolume = "heavy" | "moderate" | "light";

export interface LiquidityPool {
  type: LiquidityType;
  level: number;
  equalPoints: number;
  estimatedStopVolume: StopVolume;
  swept: boolean;
  distanceFromCurrent: number;
  trendlineLiquidity: boolean;
}

export interface LiquiditySweep {
  pool: LiquidityPool;
  sweepCandle: { index: number; time: string; high: number; low: number; close: number };
  penetrationPips: number;
  rejectionType: "wick_only" | "body_and_reversal" | "full_close_beyond";
  reversalStrength: "strong" | "moderate" | "weak";
  direction: "bullish_reversal" | "bearish_reversal";
  followedByEngulfing: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Patterns
// ─────────────────────────────────────────────────────────────────────────────

export type PatternGrade = "A+" | "A" | "B" | "C";

export interface PatternResult {
  type: string;
  index: number;
  time: string;
  direction: "bullish" | "bearish";
  grade: PatternGrade;
  atZone: boolean;
  zoneId?: string;
  details: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Volume & Momentum
// ─────────────────────────────────────────────────────────────────────────────

export interface VolumeData {
  currentVolume: number;
  averageVolume: number;
  ratio: number;
  trend: "increasing" | "decreasing" | "flat";
  climax: boolean;
  dryUp: boolean;
}

export interface ATRResult {
  atr: number;
  atrPips: number;
  percentile: number;
  expanding: boolean;
  contracting: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fibonacci
// ─────────────────────────────────────────────────────────────────────────────

export interface FibLevel {
  level: string;  // "0.236", "0.382", etc.
  price: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Institutional Levels
// ─────────────────────────────────────────────────────────────────────────────

export type InstitutionalLevelType =
  | "PDH" | "PDL" | "PWH" | "PWL" | "PMH" | "PML"
  | "daily_open" | "weekly_open" | "monthly_open"
  | "round_number" | "half_round" | "quarter_round";

export type LevelSignificance = "major" | "moderate" | "minor";

export interface InstitutionalLevel {
  type: InstitutionalLevelType;
  price: number;
  distanceFromCurrent: number;
  asResistance: boolean;
  asSupport: boolean;
  significance: LevelSignificance;
}

// ─────────────────────────────────────────────────────────────────────────────
// Blocker (obstacle between entry and TP)
// ─────────────────────────────────────────────────────────────────────────────

export interface Blocker {
  level: number;
  type: string;
  strength: number;
  distance: number;
  likelyToPause: boolean;
  likelyToReverse: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Setup & Trade
// ─────────────────────────────────────────────────────────────────────────────

export type SetupStatus = "CREATED" | "ACTIVE" | "TRIGGERED" | "CLOSED" | "INVALIDATED" | "EXPIRED";

export interface Setup {
  id: string;
  symbol: string;
  timeframe: string;
  direction: "long" | "short";
  trend: TrendResult;
  zones: Zone[];
  signal: PatternResult;
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2?: number;
  takeProfit3?: number;
  status: SetupStatus;
  score: number;
  confidenceScore: number;
  createdAt: string;
  expiryTime: string;
  zoneIds: string[];
  trendId?: string;
  hash: string;
  narrative?: string;
}

export type TradeOutcome = "win" | "loss" | "breakeven";

export interface CompletedTrade {
  tradeId: string;
  setupId: string;
  symbol: string;
  direction: "long" | "short";
  entryPrice: number;
  exitPrice: number;
  outcome: TradeOutcome;
  entryTime: string;
  exitTime: string;
  holdDuration: number;
  maxFavorableExcursion: number;
  maxAdverseExcursion: number;
  managementActions: string[];
  setupType: string;
  score: number;
  pnlPips: number;
  pnlPercent: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Session & News
// ─────────────────────────────────────────────────────────────────────────────

export type TradingSession = "sydney" | "tokyo" | "london" | "newyork" | "closed";
export type SessionQuality = "prime" | "acceptable" | "low" | "dead";

export type NewsImpact = "high" | "medium" | "low";

export interface NewsEvent {
  name: string;
  time: string;
  currency: string;
  impact: NewsImpact;
  minutesUntil: number;
  minutesSince: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Confluence
// ─────────────────────────────────────────────────────────────────────────────

export interface ConfluenceFactor {
  type: string;
  exactLevel: number;
  weight: number;
  direction: "bullish" | "bearish" | "neutral";
}

export interface ConfluenceZone {
  centerPrice: number;
  width: number;
  factors: ConfluenceFactor[];
  factorCount: number;
  totalWeight: number;
  allBullish: boolean;
  allBearish: boolean;
  hasConflict: boolean;
  grade: PatternGrade;
}

// ─────────────────────────────────────────────────────────────────────────────
// Score
// ─────────────────────────────────────────────────────────────────────────────

export type Verdict = "TAKE" | "SKIP" | "BLOCKED";

export interface ScoreBreakdown {
  trend: number;
  zone: number;
  pattern: number;
  confluence: number;
  volume: number;
  rr: number;
  session: number;
  deductions: number;
  deductionDetails: Array<{ factor: string; penalty: number }>;
}
