/**
 * marketContextBlock — pre-trade situational awareness for the LLM agent.
 *
 * Built once per tick and attached to InitialBundle as `marketContext`.
 * Encodes what a professional intraday trader checks BEFORE arming any
 * setup: where am I in the session, how much daily fuel remains, where
 * are the magnets and the stop-clusters, what's momentum saying, and
 * what has this symbol already done for/against me today?
 *
 * Pure & best-effort: every sub-block is wrapped so a missing data point
 * collapses to `null`/empty rather than throwing the whole bundle.
 */

import type { OHLC, Timeframe } from "../../types.js";
import { priceToPips } from "../../utils.js";
import { classifySession, type SessionPhase } from "../../worker/sessionClassifier.js";
import { calculateDailyRangeRemaining } from "../../tools/data-quality/calculateDailyRangeRemaining.js";
import { getKeyInstitutionalLevels } from "../../tools/zones/getKeyInstitutionalLevels.js";
import { detectLiquidityPools } from "../../tools/imbalance/detectLiquidityPools.js";
import { identifySwingPoints } from "../../tools/structure/identifySwingPoints.js";
import { calculateRSI } from "../../tools/momentum/calculateRSI.js";
import { calculateVWAP } from "../../tools/momentum/calculateVWAP.js";
import { calculatePremiumDiscount } from "../../tools/entry-confirm/calculatePremiumDiscount.js";

// ── Public types ──────────────────────────────────────────────────────────

export interface SessionContext {
  phase: SessionPhase;
  utcHm: string;
  isOpenWindow: boolean;
  openWindow: "london_open" | "ny_open" | null;
  /** Minutes until the next major session open (London 07:00 / NY 12:30 UTC). */
  minutesToNextOpen: number | null;
}

export interface DailyRangeContext {
  /** ADR in pips over the last 14 daily candles. */
  adrPips: number;
  /** Today's high-low range in pips so far. */
  todayRangePips: number;
  /** % of ADR consumed today. */
  usedPct: number;
  /** ADR − today's range, floored at 0, in pips. */
  remainingPips: number;
  /** True iff usedPct > 85. */
  exhausted: boolean;
  todayHigh: number;
  todayLow: number;
}

export interface RangeContext {
  /** Reference HTF range (4h preferred) used to compute premium/discount. */
  swingHigh: number;
  swingLow: number;
  /** Where the current price sits in the range (0=low, 100=high). */
  percentLevel: number;
  position: "premium" | "equilibrium" | "discount";
  tradingImplication: "buy_only" | "sell_only" | "neutral";
}

export interface KeyLevelEntry {
  type: string;
  price: number;
  distancePips: number;
  side: "above" | "below";
  significance: "major" | "moderate" | "minor";
}

export interface LiquidityPoolEntry {
  level: number;
  equalPoints: number;
  estimatedStopVolume: "heavy" | "moderate" | "light";
  swept: boolean;
  distancePips: number;
}

export interface LiquidityContext {
  /** Buyside pools above current price (resistance / sell-side targets). */
  above: LiquidityPoolEntry[];
  /** Sellside pools below current price (support / buy-side targets). */
  below: LiquidityPoolEntry[];
}

export interface MomentumContext {
  /** RSI(14) on the entry timeframe. */
  rsiLtf: number;
  rsiLtfZone: "overbought" | "neutral" | "oversold";
  /** RSI(14) on 1h, when 1h candles available. */
  rsi1h: number | null;
  rsi1hZone: "overbought" | "neutral" | "oversold" | null;
  /** Intraday VWAP from today's LTF candles. */
  vwap: number | null;
  vwapSide: "above" | "below" | "at" | null;
  vwapDistancePips: number | null;
}

export interface SessionPnlContext {
  closedWins: number;
  closedLosses: number;
  realizedR: number;
  openCount: number;
}

export interface MarketContextBlock {
  session: SessionContext;
  dailyRange: DailyRangeContext | null;
  range: RangeContext | null;
  /** Top-N institutional levels nearest the current price. */
  keyLevels: KeyLevelEntry[];
  liquidity: LiquidityContext;
  momentum: MomentumContext | null;
  /** Today's account-level reality on this symbol. */
  sessionPnl: SessionPnlContext;
}

// ── Inputs ────────────────────────────────────────────────────────────────

export interface BuildMarketContextInput {
  symbol: string;
  /** UTC instant the bundle is being built. */
  builtAt: Date;
  /** Daily candles (1d), at least 15 bars for ADR(14). */
  dailyCandles?: OHLC[];
  /** Weekly candles or null. */
  weeklyCandles?: OHLC[];
  /** 4h candles for HTF range / premium-discount. */
  htf4hCandles?: OHLC[];
  /** 1h candles for RSI 1h. */
  htf1hCandles?: OHLC[];
  /** Entry-timeframe candles (LTF). */
  ltfCandles: OHLC[];
  /** Entry timeframe label for swing-point identification. */
  entryTimeframe: Timeframe;
  /** Pre-fetched session P&L for this symbol (today UTC). */
  sessionPnl: SessionPnlContext;
}

// ── Helpers ───────────────────────────────────────────────────────────────

/** Minutes until the next of [London 07:00, NY 12:30] UTC. Returns null at weekends. */
function minutesToNextOpen(ts: Date): number | null {
  const dow = ts.getUTCDay(); // 0=Sun, 6=Sat
  if (dow === 0 || dow === 6) return null;
  const mod = ts.getUTCHours() * 60 + ts.getUTCMinutes();
  const opens = [7 * 60, 12 * 60 + 30];
  for (const o of opens) {
    if (o > mod) return o - mod;
  }
  // Past NY open; next open is London tomorrow (or Monday if Friday).
  const minsToMidnight = 24 * 60 - mod;
  return minsToMidnight + 7 * 60;
}

/** Candles whose UTC date matches `dateUTC` (YYYY-MM-DD). */
function candlesForUtcDate(candles: OHLC[], dateUTC: string): OHLC[] {
  return candles.filter((c) => c.timestamp.slice(0, 10) === dateUTC);
}

/** Last candle of each previous UTC day (most recent N), excluding today. */
function previousDailies(daily: OHLC[], todayDateUTC: string): OHLC[] {
  return daily.filter((c) => c.timestamp.slice(0, 10) < todayDateUTC);
}

function toDistance(price: number, ref: number): { distancePips: number; side: "above" | "below" } {
  const diff = price - ref;
  return { distancePips: 0, side: diff >= 0 ? "above" : "below" }; // distance filled by caller
}
void toDistance;

// ── Sub-builders ──────────────────────────────────────────────────────────

function buildSession(ts: Date): SessionContext {
  const s = classifySession(ts);
  return {
    phase: s.phase,
    utcHm: s.utcHm,
    isOpenWindow: s.isOpenWindow,
    openWindow: s.openWindow,
    minutesToNextOpen: minutesToNextOpen(ts),
  };
}

function buildDailyRange(symbol: string, daily: OHLC[] | undefined, ltf: OHLC[], todayDateUTC: string): DailyRangeContext | null {
  try {
    // Today's high/low: prefer the LTF accumulator (more current than the
    // forming daily bar); fall back to today's daily candle if present.
    const todayLtf = candlesForUtcDate(ltf, todayDateUTC);
    let todayHigh: number | null = null;
    let todayLow: number | null = null;
    if (todayLtf.length > 0) {
      todayHigh = Math.max(...todayLtf.map((c) => c.high));
      todayLow = Math.min(...todayLtf.map((c) => c.low));
    } else if (daily && daily.length > 0) {
      const todayDaily = daily.find((c) => c.timestamp.slice(0, 10) === todayDateUTC);
      if (todayDaily) {
        todayHigh = todayDaily.high;
        todayLow = todayDaily.low;
      }
    }
    if (todayHigh == null || todayLow == null) return null;

    const prior = daily ? previousDailies(daily, todayDateUTC).slice(-14) : [];
    const dailyRanges = prior.map((c) => c.high - c.low);
    const out = calculateDailyRangeRemaining({
      symbol,
      todayHigh,
      todayLow,
      adrPeriod: 14,
      dailyRanges,
    });
    return {
      adrPips: out.averageDailyRange,
      todayRangePips: out.todayRange,
      usedPct: out.rangeUsedPercent,
      remainingPips: out.estimatedRemaining,
      exhausted: out.exhausted,
      todayHigh,
      todayLow,
    };
  } catch {
    return null;
  }
}

function buildRange(currentPrice: number, htf4h: OHLC[] | undefined): RangeContext | null {
  try {
    if (!htf4h || htf4h.length < 20) return null;
    const tail = htf4h.slice(-60);
    const swingHigh = Math.max(...tail.map((c) => c.high));
    const swingLow = Math.min(...tail.map((c) => c.low));
    const out = calculatePremiumDiscount({ swingHigh, swingLow, currentPrice });
    return {
      swingHigh,
      swingLow,
      percentLevel: out.percentLevel,
      position: out.position,
      tradingImplication: out.tradingImplication,
    };
  } catch {
    return null;
  }
}

function buildKeyLevels(
  symbol: string,
  currentPrice: number,
  daily: OHLC[] | undefined,
  weekly: OHLC[] | undefined,
  todayDateUTC: string,
  topN = 6,
): KeyLevelEntry[] {
  try {
    const prevDailies = daily ? previousDailies(daily, todayDateUTC) : [];
    const prevDay = prevDailies[prevDailies.length - 1];
    const prevWeekly = weekly && weekly.length > 1 ? weekly[weekly.length - 2] : undefined;
    const todayDaily = daily?.find((c) => c.timestamp.slice(0, 10) === todayDateUTC);

    const out = getKeyInstitutionalLevels({
      symbol,
      currentPrice,
      previousDayHigh: prevDay?.high,
      previousDayLow: prevDay?.low,
      previousDayClose: prevDay?.close,
      previousWeekHigh: prevWeekly?.high,
      previousWeekLow: prevWeekly?.low,
      dailyOpen: todayDaily?.open,
      weeklyOpen: weekly && weekly.length > 0 ? weekly[weekly.length - 1].open : undefined,
    });

    return out.levels.slice(0, topN).map((l) => ({
      type: String(l.type),
      price: Math.round(l.price * 1e5) / 1e5,
      distancePips: priceToPips(l.distanceFromCurrent, symbol),
      side: l.distanceFromCurrent >= 0 ? "above" : "below",
      significance: l.significance,
    }));
  } catch {
    return [];
  }
}

function buildLiquidity(
  symbol: string,
  ltf: OHLC[],
  entryTimeframe: Timeframe,
  currentPrice: number,
  topN = 3,
): LiquidityContext {
  try {
    if (ltf.length < 30) return { above: [], below: [] };
    const swings = identifySwingPoints({
      candles: ltf,
      timeframe: entryTimeframe,
      strength: 3,
      classifySwingType: false,
    });
    const out = detectLiquidityPools({
      candles: ltf,
      swingPoints: swings.swings,
      timeframe: entryTimeframe,
      symbol,
      currentPrice,
    });

    const above: LiquidityPoolEntry[] = [];
    const below: LiquidityPoolEntry[] = [];
    for (const p of out.pools) {
      const entry: LiquidityPoolEntry = {
        level: Math.round(p.level * 1e5) / 1e5,
        equalPoints: p.equalPoints,
        estimatedStopVolume: p.estimatedStopVolume,
        swept: Boolean((p as { swept?: boolean }).swept),
        distancePips: priceToPips(p.level - currentPrice, symbol),
      };
      if (p.level > currentPrice) above.push(entry);
      else if (p.level < currentPrice) below.push(entry);
    }
    above.sort((a, b) => a.distancePips - b.distancePips);
    below.sort((a, b) => a.distancePips - b.distancePips);
    return { above: above.slice(0, topN), below: below.slice(0, topN) };
  } catch {
    return { above: [], below: [] };
  }
}

function buildMomentum(
  symbol: string,
  ltf: OHLC[],
  htf1h: OHLC[] | undefined,
  todayDateUTC: string,
  currentPrice: number,
): MomentumContext | null {
  try {
    if (ltf.length < 20) return null;
    const ltfRsi = calculateRSI({ candles: ltf, period: 14 });
    const h1Rsi = htf1h && htf1h.length > 15
      ? calculateRSI({ candles: htf1h, period: 14 })
      : null;

    // Intraday VWAP — only over today's UTC LTF candles for a meaningful
    // "are we above today's value-area mean" signal.
    let vwap: number | null = null;
    let vwapSide: "above" | "below" | "at" | null = null;
    let vwapDistancePips: number | null = null;
    const todayLtf = candlesForUtcDate(ltf, todayDateUTC);
    if (todayLtf.length >= 5) {
      const vw = calculateVWAP({ candles: todayLtf, showBands: false });
      if (vw.vwap > 0) {
        vwap = Math.round(vw.vwap * 1e5) / 1e5;
        vwapSide = vw.priceRelativeToVWAP;
        vwapDistancePips = priceToPips(currentPrice - vw.vwap, symbol);
      }
    }

    return {
      rsiLtf: Math.round(ltfRsi.rsi * 10) / 10,
      rsiLtfZone: ltfRsi.zone,
      rsi1h: h1Rsi ? Math.round(h1Rsi.rsi * 10) / 10 : null,
      rsi1hZone: h1Rsi ? h1Rsi.zone : null,
      vwap,
      vwapSide,
      vwapDistancePips,
    };
  } catch {
    return null;
  }
}

// ── Public assembler ──────────────────────────────────────────────────────

export function buildMarketContextBlock(input: BuildMarketContextInput): MarketContextBlock {
  const ts = input.builtAt;
  const todayDateUTC = ts.toISOString().slice(0, 10);
  const currentPrice = input.ltfCandles.length > 0
    ? input.ltfCandles[input.ltfCandles.length - 1].close
    : 0;

  return {
    session: buildSession(ts),
    dailyRange: buildDailyRange(input.symbol, input.dailyCandles, input.ltfCandles, todayDateUTC),
    range: buildRange(currentPrice, input.htf4hCandles),
    keyLevels: buildKeyLevels(input.symbol, currentPrice, input.dailyCandles, input.weeklyCandles, todayDateUTC),
    liquidity: buildLiquidity(input.symbol, input.ltfCandles, input.entryTimeframe, currentPrice),
    momentum: buildMomentum(input.symbol, input.ltfCandles, input.htf1hCandles, todayDateUTC, currentPrice),
    sessionPnl: input.sessionPnl,
  };
}
