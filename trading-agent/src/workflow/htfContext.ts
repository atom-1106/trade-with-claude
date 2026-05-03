/**
 * HTFContext — built once per tick, threaded into every step.
 *
 * Centralises HTF bias + projected HTF zones + exhaustion flag, plus a
 * Redis cache so multiple LTF runs in the same tick reuse the result.
 */
import type { OHLC, Timeframe } from "../types.js";
import { getHTFBias, type GetHTFBiasOutput } from "../tools/structure/getHTFBias.js";
import { getProfile } from "../optimization/profiles.js";
import {
  getHtfBias as redisGetHtfBias,
  setHtfBias as redisSetHtfBias,
  type HtfBiasSnapshot,
} from "../db/redis.js";
import { log } from "../utils/log.js";

export interface HTFContext {
  symbol: string;
  bias: "bullish" | "bearish" | "neutral";
  strength: "strong" | "moderate" | "weak";
  alignment: "aligned" | "conflicting" | "neutral";
  tradableDirections: Array<"long" | "short">;
  exhaustion: boolean;            // 4H trend exhausting
  bias4h: string;
  bias1h: string;
  rawBias: GetHTFBiasOutput;
  cached: boolean;
  builtAt: string;
}

export interface BuildHTFContextInput {
  symbol: string;
  h4Candles: OHLC[];
  h1Candles: OHLC[];
  /** If true, bypass Redis cache. Default: false. */
  forceFresh?: boolean;
}

const HTF_CACHE_TTL_SEC = 15 * 60; // 15 minutes

/**
 * Returns the timeframes a profile cares about (entry + HTFs).
 * Used by backfill + worker.
 */
export function resolveTimeframesForProfile(profileName: string): Timeframe[] {
  const p = getProfile(profileName);
  return [p.entryTimeframe as Timeframe, ...(p.htfTimeframes as Timeframe[])];
}

/**
 * Standard set of timeframes that should ALWAYS be kept in sync regardless
 * of the active profile, so users can flip profiles without re-backfilling
 * and so HTF/MTF tools always have the bars they expect.
 */
export const STANDARD_SYNC_TIMEFRAMES: readonly Timeframe[] = [
  "1min",
  "5min",
  "15min",
  "30min",
  "1h",
  "4h",
  "1day",
] as const;

/**
 * Union of the active profile's timeframes and the STANDARD_SYNC_TIMEFRAMES.
 * Use this anywhere data ingestion happens (backfill, scheduled tick) so
 * every required TF is kept current irrespective of profile.
 */
export function resolveSyncTimeframes(profileName: string): Timeframe[] {
  const profileTfs = resolveTimeframesForProfile(profileName);
  const merged = new Set<Timeframe>([...profileTfs, ...STANDARD_SYNC_TIMEFRAMES]);
  return Array.from(merged);
}

/**
 * Returns the 4H + 1H timeframes used for HTF context, falling back to
 * the profile's two highest timeframes when the literal "4h"/"1h" aren't present.
 */
export function resolveHtfPair(profileName: string): { h4: Timeframe; h1: Timeframe } {
  const p = getProfile(profileName);
  const tfs = [...p.htfTimeframes];
  if (tfs.includes("4h") && tfs.includes("1h")) return { h4: "4h", h1: "1h" };
  // Fallback: the higher of the two = "h4-equivalent"
  const sorted = tfs as Timeframe[];
  return { h4: (sorted[sorted.length - 1] ?? "4h") as Timeframe, h1: (sorted[0] ?? "1h") as Timeframe };
}

export async function buildHTFContext(input: BuildHTFContextInput): Promise<HTFContext> {
  // Cache hit?
  if (!input.forceFresh) {
    try {
      const cached = await redisGetHtfBias(input.symbol);
      if (cached) {
        const raw = JSON.parse(cached.payload) as GetHTFBiasOutput;
        return rawToContext(input.symbol, raw, true);
      }
    } catch (err) {
      log.warn("htf cache read failed", { symbol: input.symbol, msg: (err as Error).message });
    }
  }

  // Compute fresh
  const raw = getHTFBias({
    symbol: input.symbol,
    h4Candles: input.h4Candles,
    h1Candles: input.h1Candles,
  });
  const ctx = rawToContext(input.symbol, raw, false);

  // Cache for next LTF run
  try {
    const snap: HtfBiasSnapshot = {
      bias: ctx.bias,
      bias4h: ctx.bias4h,
      bias1h: ctx.bias1h,
      exhaustion: ctx.exhaustion,
      ts: ctx.builtAt,
      payload: JSON.stringify(raw),
    };
    await redisSetHtfBias(input.symbol, snap, HTF_CACHE_TTL_SEC);
  } catch (err) {
    log.warn("htf cache write failed", { symbol: input.symbol, msg: (err as Error).message });
  }

  return ctx;
}

function rawToContext(symbol: string, raw: GetHTFBiasOutput, cached: boolean): HTFContext {
  return {
    symbol,
    bias: raw.bias,
    strength: raw.strength,
    alignment: raw.alignment,
    tradableDirections: raw.tradableDirections,
    exhaustion: raw.h4.maturity === "exhausting",
    bias4h: raw.h4.trend,
    bias1h: raw.h1.trend,
    rawBias: raw,
    cached,
    builtAt: new Date().toISOString(),
  };
}

/**
 * Decide whether an entry direction conflicts with HTF bias and, if so,
 * whether the conflict qualifies as a *reversal* (HTF exhaustion + LTF CHoCH).
 */
export function classifyEntryAgainstHTF(args: {
  htfContext: HTFContext;
  proposedDirection?: "long" | "short";
  ltfChoch: boolean;
}): { aligned: boolean; tradeClass: "continuation" | "reversal" | "blocked"; reason: string } {
  const dir = args.proposedDirection;
  const bias = args.htfContext.bias;

  if (!dir) return { aligned: false, tradeClass: "blocked", reason: "no proposed direction" };
  if (bias === "neutral") return { aligned: true, tradeClass: "continuation", reason: "HTF neutral — proceed cautiously" };

  const aligned = (dir === "long" && bias === "bullish") || (dir === "short" && bias === "bearish");
  if (aligned) return { aligned: true, tradeClass: "continuation", reason: `HTF ${bias} aligned with ${dir}` };

  // Conflict — check reversal exception
  if (args.htfContext.exhaustion && args.ltfChoch) {
    return { aligned: false, tradeClass: "reversal", reason: "HTF exhaustion + LTF CHoCH → reversal class allowed" };
  }
  return { aligned: false, tradeClass: "blocked", reason: `HTF ${bias} conflicts with ${dir} and no reversal exception` };
}
