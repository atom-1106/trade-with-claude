/**
 * Phase R1+R2+R3+R4+R6 — RR-rejection countermeasures.
 *
 * Background: 91.5% of last-24h setup rejections were `rr_below_threshold`
 * (mean rejected RR=1.52). Root cause: the LLM was flying blind to its
 * own past rejections AND picking the nearest pool as TP instead of the
 * next stacked pool. This module ships:
 *
 *   R1 fetchRecentRejections   — last-N rejected setups (per symbol) to
 *                                 surface in next tick's bundle so the
 *                                 LLM stops repeating identical sub-RR
 *                                 geometry.
 *   R2 computeRrCeilingByZone  — pre-compute the *max achievable RR* to
 *                                 the furthest viable structural target
 *                                 for each candidate S/D zone, so the
 *                                 LLM can pick TPs that actually pass
 *                                 the floor.
 *   R3 tryStretchTakeProfit    — when 1.8 ≤ planned RR < MIN_RR and a
 *                                 structural target exists within
 *                                 0.4×ATR beyond the proposed TP, push
 *                                 TP to that target.
 *   R4 tryDeepenEntry          — when RR is still short, pull entry up
 *                                 to 0.25×ATR deeper into the zone using
 *                                 the same SL.
 *   R6 dynamicMinRr            — adjust MIN_RR by session regime
 *                                 (london_open / ny_open get a small
 *                                 discount so we don't lock out the
 *                                 highest-volume hours; closed/tokyo
 *                                 demand the full floor).
 *
 * All helpers are pure where possible; the only side-effect is the
 * Redis `lrange` in fetchRecentRejections (best-effort, swallowed).
 */

import type { EvidenceRef } from "../prompts/tradingAgent.user.js";
import { getRedis, k } from "../db/redis.js";
import { log } from "../utils/log.js";
import type { SessionPhase } from "./sessionClassifier.js";

/* ── R1 — recentRejections[] ───────────────────────────────────────── */

export interface RecentRejection {
  /** ISO timestamp the rejection was recorded. */
  ts: string;
  reason: string;
  symbol: string;
  direction: string | null;
  rr: number | null;
  minRr: number | null;
  entry: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  message: string;
}

/**
 * Pull the most recent rejection events for a symbol from the Redis ring
 * buffer (`setup_rejections:recent`). Returns up to `limit` rows, newest
 * first. Errors are swallowed → []; this is a context-builder primitive
 * and must never crash a tick.
 */
export async function fetchRecentRejections(
  symbol: string,
  limit = 10,
): Promise<RecentRejection[]> {
  const clamped = Math.max(1, Math.min(50, Math.floor(limit) || 10));
  try {
    const r = getRedis();
    // Read more than we need so we can filter by symbol without missing rows.
    const raw = await r.lrange(k.setupRejectionsRecent, 0, clamped * 4 - 1);
    const out: RecentRejection[] = [];
    for (const s of raw) {
      try {
        const o = JSON.parse(s) as Record<string, unknown>;
        if (typeof o.symbol !== "string" || o.symbol !== symbol) continue;
        out.push({
          ts: typeof o.ts === "string" ? o.ts : new Date().toISOString(),
          reason: typeof o.reason === "string" ? o.reason : "unknown",
          symbol: o.symbol,
          direction: typeof o.direction === "string" ? o.direction : null,
          rr: typeof o.rr === "number" ? o.rr : null,
          minRr: typeof o.minRr === "number" ? o.minRr : null,
          entry: typeof o.entry === "number" ? o.entry : null,
          stopLoss: typeof o.stopLoss === "number" ? o.stopLoss : null,
          takeProfit: typeof o.takeProfit === "number" ? o.takeProfit : null,
          message: typeof o.message === "string" ? o.message : "",
        });
        if (out.length >= clamped) break;
      } catch {
        /* skip malformed entry */
      }
    }
    return out;
  } catch (err) {
    log.warn("fetchRecentRejections failed", {
      symbol,
      msg: (err as Error).message,
    });
    return [];
  }
}

/* ── R2 — rrCeilingByZone[] ────────────────────────────────────────── */

export interface RrCeilingByZone {
  zoneId: string;
  /** "long" if zone supports a buy (demand zone or bullish OB), "short"
   *  for a sell (supply zone or bearish OB). */
  direction: "long" | "short";
  /** The candidate entry price (mid of zone for limits). */
  entry: number;
  /** Structural SL anchor implied by the zone's far edge (price). */
  stop: number;
  /** Best (furthest) structural TP price found in the same evidence. */
  bestTp: number;
  /** abs(bestTp-entry) / abs(entry-stop), 2dp. */
  rrCeiling: number;
  /** Evidence id of the chosen TP target so the LLM can cite it. */
  tpTargetId: string;
}

interface ZoneEvidence {
  id: string;
  high: number;
  low: number;
  direction: "long" | "short" | null;
}

interface PointEvidence {
  id: string;
  /** Price level that can serve as a TP (pool, swing high/low, opposite zone). */
  price: number;
  /** Whether this point is suitable as a long-side TP (above) or short-side (below). */
  side: "above" | "below";
}

function readZoneFromEvidence(e: EvidenceRef): ZoneEvidence | null {
  if (e.kind !== "zone") return null;
  const data = (e.data as Record<string, unknown> | undefined) ?? {};
  const high = typeof data.high === "number" ? data.high : null;
  const low = typeof data.low === "number" ? data.low : null;
  if (high == null || low == null || !Number.isFinite(high) || !Number.isFinite(low)) return null;
  // Direction: demand → long, supply → short. Falls back to null when
  // the zone is mixed/unknown so we treat it as a both-sided level.
  const t = String(data.type ?? data.direction ?? "").toLowerCase();
  let direction: "long" | "short" | null = null;
  if (t.includes("demand") || t.includes("bullish") || t === "buy") direction = "long";
  else if (t.includes("supply") || t.includes("bearish") || t === "sell") direction = "short";
  return { id: e.id, high, low, direction };
}

function collectPotentialTargets(evidence: EvidenceRef[]): PointEvidence[] {
  const pts: PointEvidence[] = [];
  for (const e of evidence) {
    const data = (e.data as Record<string, unknown> | undefined) ?? {};
    const price =
      typeof data.price === "number"
        ? data.price
        : typeof data.level === "number"
          ? data.level
          : null;
    if (price != null && Number.isFinite(price)) {
      // Pools, sweeps, swings — usable from either side; the caller
      // chooses by relative position.
      pts.push({ id: `${e.kind}.${e.id}`, price, side: "above" });
      pts.push({ id: `${e.kind}.${e.id}`, price, side: "below" });
    }
  }
  return pts;
}

/**
 * For each candidate zone in `evidence[]`, compute the highest-RR pairing
 * of (entry=zone mid, stop=zone far edge, tp=furthest valid structural
 * point on the right side).
 *
 * `htfHighs` / `htfLows` come from `bundle.htfBias.keySwingHighs/Lows`
 * and are merged into the target pool so HTF anchors aren't ignored.
 *
 * Returns up to `topN` zones sorted by `rrCeiling` desc.
 */
export function computeRrCeilingByZone(
  evidence: EvidenceRef[],
  htfHighs: number[] = [],
  htfLows: number[] = [],
  topN = 8,
): RrCeilingByZone[] {
  const zones = evidence.map(readZoneFromEvidence).filter((z): z is ZoneEvidence => z !== null);
  if (zones.length === 0) return [];

  const evidenceTargets = collectPotentialTargets(evidence);
  const htfTargets: PointEvidence[] = [
    ...htfHighs.map((p, i) => ({ id: `htf.swingHigh:${i}`, price: p, side: "above" as const })),
    ...htfLows.map((p, i) => ({ id: `htf.swingLow:${i}`, price: p, side: "below" as const })),
  ];
  const allTargets = [...evidenceTargets, ...htfTargets];
  if (allTargets.length === 0) return [];

  const out: RrCeilingByZone[] = [];
  for (const z of zones) {
    const entry = (z.high + z.low) / 2;
    // Long: SL at zone low, TP somewhere above entry.
    // Short: SL at zone high, TP somewhere below entry.
    const directions: Array<"long" | "short"> =
      z.direction != null ? [z.direction] : ["long", "short"];

    for (const dir of directions) {
      const stop = dir === "long" ? z.low : z.high;
      const risk = Math.abs(entry - stop);
      if (!(risk > 0)) continue;

      // Pick the FURTHEST valid TP (max RR). "Valid" = on the correct
      // side of entry and not absurdly far (cap at 6R to avoid an HTF
      // wick artifact dominating).
      let bestTp: number | null = null;
      let bestRr = 0;
      let bestId = "";
      for (const tgt of allTargets) {
        const onCorrectSide =
          dir === "long" ? tgt.price > entry : tgt.price < entry;
        if (!onCorrectSide) continue;
        const reward = Math.abs(tgt.price - entry);
        const rr = reward / risk;
        if (rr > bestRr && rr <= 6) {
          bestRr = rr;
          bestTp = tgt.price;
          bestId = tgt.id;
        }
      }
      if (bestTp == null || bestRr < 0.5) continue;
      out.push({
        zoneId: z.id,
        direction: dir,
        entry: round5(entry),
        stop: round5(stop),
        bestTp: round5(bestTp),
        rrCeiling: Math.round(bestRr * 100) / 100,
        tpTargetId: bestId,
      });
    }
  }
  out.sort((a, b) => b.rrCeiling - a.rrCeiling);
  return out.slice(0, Math.max(1, topN));
}

function round5(n: number): number {
  return Math.round(n * 1e5) / 1e5;
}

/* ── R3 — auto-stretch TP ──────────────────────────────────────────── */

export interface StretchTpInput {
  direction: "long" | "short";
  entry: number;
  stopLoss: number;
  takeProfit: number;
  rr: number;
  minRr: number;
  atr: number | null;
  /** Candidate structural targets (price levels) sourced from evidence
   *  + HTF swings. The helper finds the closest one *beyond* the current
   *  TP (in the trade's profit direction) within `atr*0.4` and snaps to
   *  it iff the resulting RR meets `minRr`. */
  candidates: number[];
}

export interface StretchTpResult {
  applied: boolean;
  newTakeProfit: number;
  newRr: number;
  /** Distance the TP moved, in price units (0 when not applied). */
  movedBy: number;
  reason: string;
}

/**
 * R3 — when the LLM proposes 1.8 ≤ RR < MIN_RR and a structural target
 * exists within 0.4×ATR beyond the proposed TP, snap TP to that target
 * so the setup clears the floor without changing the structural premise.
 * No-op when the band is wrong, ATR is missing, no candidate qualifies,
 * or the new RR still fails to meet MIN_RR.
 */
export function tryStretchTakeProfit(input: StretchTpInput): StretchTpResult {
  const { direction, entry, stopLoss, takeProfit, rr, minRr, atr, candidates } = input;
  const noop = (reason: string): StretchTpResult => ({
    applied: false,
    newTakeProfit: takeProfit,
    newRr: rr,
    movedBy: 0,
    reason,
  });
  if (!(minRr > 0)) return noop("minRr disabled");
  if (!(rr >= 1.8 && rr < minRr)) return noop("rr outside 1.8-minRr band");
  if (atr == null || !(atr > 0)) return noop("atr missing");
  const risk = Math.abs(entry - stopLoss);
  if (!(risk > 0)) return noop("zero risk");
  const limit = atr * 0.4;
  const wantAbove = direction === "long";
  // Closest candidate strictly beyond TP in profit direction, within `limit`.
  let chosen: number | null = null;
  let chosenDelta = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    if (!Number.isFinite(c)) continue;
    const delta = wantAbove ? c - takeProfit : takeProfit - c;
    if (delta <= 0) continue; // already passed it
    if (delta > limit) continue;
    if (delta < chosenDelta) {
      chosenDelta = delta;
      chosen = c;
    }
  }
  if (chosen == null) return noop("no candidate within 0.4*ATR");
  // H1 (audit-fix-plan-may26): require ≥0.5×ATR of airspace beyond the
  // chosen candidate so the stretched TP isn't immediately capped by the
  // next structural level. When the chosen candidate is the furthest one
  // in the profit direction, treat it as open-ended (no obstacle).
  if (process.env.GATE_STRICT_V1 === "true") {
    const clearance = atr * 0.5;
    let nextBeyond: number | null = null;
    for (const c of candidates) {
      if (!Number.isFinite(c)) continue;
      const delta = wantAbove ? c - chosen : chosen - c;
      if (delta <= 0) continue;
      if (nextBeyond == null || delta < (wantAbove ? nextBeyond - chosen : chosen - nextBeyond)) {
        nextBeyond = c;
      }
    }
    if (nextBeyond != null) {
      const gap = wantAbove ? nextBeyond - chosen : chosen - nextBeyond;
      if (gap < clearance) {
        return noop(`stretched TP would have only ${gap.toFixed(5)} clearance (<0.5*ATR=${clearance.toFixed(5)}) to next level`);
      }
    }
  }
  const newTp = chosen;
  const newRr = Math.round((Math.abs(newTp - entry) / risk) * 100) / 100;
  if (newRr < minRr) return noop(`stretched RR=${newRr} still below MIN_RR=${minRr}`);
  return {
    applied: true,
    newTakeProfit: round5(newTp),
    newRr,
    movedBy: round5(chosenDelta),
    reason: `stretched TP by ${chosenDelta.toFixed(5)} (<=0.4*ATR=${limit.toFixed(5)}) to lift RR ${rr.toFixed(2)}→${newRr.toFixed(2)}`,
  };
}

/* ── R4 — auto-deepen entry ────────────────────────────────────────── */

export interface DeepenEntryInput {
  direction: "long" | "short";
  entry: number;
  stopLoss: number;
  takeProfit: number;
  rr: number;
  minRr: number;
  atr: number | null;
  /** Zone the entry is anchored to. When provided, entry is clamped to
   *  the side closer to SL so the deepen never crosses the zone edge. */
  zoneHigh?: number | null;
  zoneLow?: number | null;
  /** I1 (2026-05-30) — current spot price. When provided, the deepen is
   *  SKIPPED if `|spot - newEntry| / |entry - stopLoss| > 0.5R`. The 30-
   *  setup forensic review (S547 +4.96R missed, S538 +2.71R, S532 +3.13R,
   *  S529, S527, S544, S543, S542, S536) showed cosmetic RR round-up
   *  pushing entries outside their volatility envelope; price ran to TP
   *  unfilled. Counter-evidence S523 (deepen → fast fill → +2R TP) shows
   *  the mechanism is fine when fill latency is short. The 0.5R cap
   *  preserves S523-class fast-fills while killing S547-class no-fills.
   *  Null/undefined ⇒ legacy behaviour (no striking-distance check). */
  currentSpot?: number | null;
}

export interface DeepenEntryResult {
  applied: boolean;
  newEntry: number;
  newRr: number;
  movedBy: number;
  reason: string;
}

/**
 * R4 — when planned RR < MIN_RR (and R3 stretch wasn't enough), try
 * pulling the entry up to 0.25×ATR deeper into the zone using the SAME
 * stop-loss and take-profit. This widens the reward leg while leaving
 * the structural SL premise unchanged. No-op when the move would cross
 * the zone edge or when even the maximum 0.25×ATR adjustment doesn't
 * lift RR over the floor.
 */
export function tryDeepenEntry(input: DeepenEntryInput): DeepenEntryResult {
  const { direction, entry, stopLoss, takeProfit, rr, minRr, atr, zoneHigh, zoneLow } = input;
  const noop = (reason: string): DeepenEntryResult => ({
    applied: false,
    newEntry: entry,
    newRr: rr,
    movedBy: 0,
    reason,
  });
  if (!(minRr > 0) || !(rr < minRr)) return noop("rr already meets floor");
  if (atr == null || !(atr > 0)) return noop("atr missing");
  const risk = Math.abs(entry - stopLoss);
  if (!(risk > 0)) return noop("zero risk");

  // Move entry TOWARDS the SL (this is "deeper into the zone" for both
  // sides because the SL anchors the far edge of the zone).
  // For long: entry moves DOWN (closer to zone low / SL).
  // For short: entry moves UP (closer to zone high / SL).
  const maxMove = atr * 0.25;
  const sign = direction === "long" ? -1 : 1;

  // Compute the move that EXACTLY hits MIN_RR (then clamp).
  // newRisk = |newEntry - stopLoss| ; newReward = |takeProfit - newEntry|
  // Solve: newReward / newRisk = minRr  with newEntry = entry + sign*x
  // For long (sign=-1): newRisk = (entry - x) - stopLoss = risk - x
  //                    newReward = takeProfit - (entry - x) = reward + x
  //   → (reward + x) = minRr * (risk - x)  →  x*(1+minRr) = minRr*risk - reward
  // For short (sign=+1): newRisk = stopLoss - (entry + x) = risk - x
  //                     newReward = (entry + x) - takeProfit = reward + x
  // Same algebra → identical solution.
  const reward = Math.abs(takeProfit - entry);
  const xExact = (minRr * risk - reward) / (1 + minRr);
  if (!(xExact > 0)) return noop("rr already met (numerical)");
  const x = Math.min(xExact, maxMove);
  const newEntry = entry + sign * x;

  // Zone-edge clamp: never push entry past the SL side of the zone.
  if (direction === "long" && zoneLow != null && newEntry < zoneLow) {
    return noop("would cross zoneLow");
  }
  if (direction === "short" && zoneHigh != null && newEntry > zoneHigh) {
    return noop("would cross zoneHigh");
  }

  const newRisk = Math.abs(newEntry - stopLoss);
  const newReward = Math.abs(takeProfit - newEntry);
  if (!(newRisk > 0)) return noop("clamp produced zero risk");
  const newRr = Math.round((newReward / newRisk) * 100) / 100;
  if (newRr < minRr) {
    return noop(`max deepen 0.25*ATR lifts RR only to ${newRr} (<${minRr})`);
  }
  // I1 (2026-05-30) — striking-distance guard. If the deepened entry would
  // sit more than 0.5 × original-R away from current spot, the limit is
  // outside the volatility envelope; price is far more likely to run to
  // TP than to retrace to fill the deepened entry. Skip the deepen and
  // let the caller's minRR gate decide what to do (reject as
  // rr_below_threshold, which is the correct outcome — these proposals
  // were never going to fill).
  if (
    typeof input.currentSpot === "number"
    && Number.isFinite(input.currentSpot)
    && input.currentSpot > 0
  ) {
    const distanceR = Math.abs(input.currentSpot - newEntry) / risk;
    if (distanceR > 0.5) {
      return noop(
        `striking_distance_exceeded: |spot-newEntry|/R=${distanceR.toFixed(2)} > 0.5 (spot=${input.currentSpot}, newEntry=${round5(newEntry)}, R=${risk.toFixed(5)})`,
      );
    }
  }
  return {
    applied: true,
    newEntry: round5(newEntry),
    newRr,
    movedBy: round5(x),
    reason: `deepened entry by ${x.toFixed(5)} (<=0.25*ATR=${maxMove.toFixed(5)}) to lift RR ${rr.toFixed(2)}→${newRr.toFixed(2)}`,
  };
}

/* ── R6 — dynamic MIN_RR by session phase ──────────────────────────── */

/**
 * Adjust the configured MIN_RR by session regime so we don't lock out
 * the highest-volume hours where 1.8R structural setups are common, while
 * still demanding the full floor in low-quality liquidity.
 *
 * Multipliers (applied to base MIN_RR, default 1.5):
 *   london_open / ny_open / london_main / ny_main : 0.9   (e.g. 1.8)
 *   london_premarket                              : 1.0
 *   tokyo                                         : 1.0
 *   closed                                        : 1.1   (e.g. 2.2)
 *
 * Capped to never go below 1.5 — that is the absolute trader-side floor.
 */
export function dynamicMinRr(baseMinRr: number, phase: SessionPhase): number {
  if (!(baseMinRr > 0)) return baseMinRr;
  const mult: Record<SessionPhase, number> = {
    london_open: 0.9,
    london_main: 0.9,
    ny_open: 0.9,
    ny_main: 0.9,
    london_premarket: 1.0,
    tokyo: 1.0,
    closed: 1.1,
  };
  const adjusted = baseMinRr * mult[phase];
  return Math.max(1.5, Math.round(adjusted * 100) / 100);
}

/* ── R7 — adaptive floor (ceiling-aware) ───────────────────────────── */

/** Hard absolute floor — below this RR no adaptive concession is granted. */
export const ABSOLUTE_RR_FLOOR = 1.3;

/**
 * R7 — when the structural ceiling in the bundle proves no zone can
 * achieve `configuredMinRr`, yield the floor down to (ceiling − slack)
 * but never below `ABSOLUTE_RR_FLOOR`.
 *
 * Rationale: tight FX ranges with a 5-pip stop genuinely max out at
 * 1.5–1.7R. Refusing every such setup means refusing every London/NY
 * range day. We accept the structural reality, but trade it smaller
 * (see `proportionalSize`) so reward-on-equity is comparable.
 *
 * Returns `configuredMinRr` unchanged when the ceiling is already ≥ it
 * (no concession needed) or when the ceiling is unknown.
 */
export function adaptiveMinRr(
  configuredMinRr: number,
  bestStructuralCeiling: number | null,
  slack = 0.05,
): number {
  if (!(configuredMinRr > 0)) return configuredMinRr;
  if (bestStructuralCeiling == null || !(bestStructuralCeiling > 0)) {
    return configuredMinRr;
  }
  if (bestStructuralCeiling >= configuredMinRr) return configuredMinRr;
  const yielded = bestStructuralCeiling - slack;
  const floor = Math.max(ABSOLUTE_RR_FLOOR, yielded);
  return Math.round(Math.min(configuredMinRr, floor) * 100) / 100;
}

/**
 * Convenience: pick the best `rrCeiling` from a `computeRrCeilingByZone`
 * result, optionally filtered to a direction. Returns `null` for empty.
 */
export function bestStructuralCeiling(
  rrCeilingByZone: RrCeilingByZone[],
  direction?: "long" | "short",
): number | null {
  if (!rrCeilingByZone || rrCeilingByZone.length === 0) return null;
  const filtered = direction
    ? rrCeilingByZone.filter((z) => z.direction === direction)
    : rrCeilingByZone;
  if (filtered.length === 0) return null;
  let best = 0;
  for (const z of filtered) if (z.rrCeiling > best) best = z.rrCeiling;
  return best > 0 ? best : null;
}

/* ── R8 — proportional size when RR < configured ───────────────────── */

/**
 * R8 — when an armed setup clears the *adaptive* floor but not the
 * *configured* floor, scale `sizeHint` down by `armedRr / configuredMinRr`
 * so reward-on-equity remains comparable to a full-size setup at floor.
 *
 * Floors at `minSizeFraction` (default 0.4) so we never ship dust.
 * Returns the original size when armedRr ≥ configuredMinRr.
 */
export function proportionalSize(
  baseSizeHint: number,
  armedRr: number,
  configuredMinRr: number,
  minSizeFraction = 0.4,
): number {
  if (!(baseSizeHint > 0) || !(armedRr > 0) || !(configuredMinRr > 0)) {
    return baseSizeHint;
  }
  if (armedRr >= configuredMinRr) return baseSizeHint;
  const ratio = Math.max(minSizeFraction, armedRr / configuredMinRr);
  return Math.round(baseSizeHint * ratio * 100) / 100;
}
