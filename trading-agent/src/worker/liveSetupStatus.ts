/**
 * T15 (2026-05-21) — compute a live status snapshot for each active
 * (armed / triggered_open) setup so the LLM can actually *manage* it,
 * not just see its arming geometry.
 *
 * Motivation: the 2026-05-21 forensic review of 26 failed tools-mode
 * setups found 8 SL-hit setups that reached >= +1.0R MFE before
 * reversing into stop-out, and 2 (#360, #379) where the agent ignored
 * a clear M5 close beyond the invalidation level. Root cause: the
 * `activeWatchlist[]` bundle entry only carries the *arming-time*
 * fields (entry/stop/target/rr/clientSetupId). The LLM had no way to
 * see current unrealized R, MFE, MAE, bars-since-arm, or whether the
 * stop was already breached intra-bar by a sweep that closed back.
 *
 * This helper takes the entry-tf candle tail (already in scope in
 * tick.ts) and projects each active setup forward from its `ts` to
 * give the LLM:
 *
 *  - currentSpot
 *  - unrealizedR  (sign × |spot - entry| / |entry - stop|)
 *  - mfeR / maeR  (peak favourable / adverse R since arm)
 *  - barsSinceArm
 *  - pctToStop / pctToTarget  (0..100 along the entry→SL or entry→TP leg)
 *  - breached.{stop,target}   (intra-bar wick touched it since arm)
 *  - staleness                (fresh / aging / stale vs expectedHoldMinutes)
 *
 * All numbers are best-effort; if the setup's `ts` predates the tail
 * we return null and the LLM falls back to arming-time fields only.
 */

import type { OHLC } from "../types.js";

export interface LiveSetupStatus {
  /**
   * T19 (2026-05-22) — true iff the setup has actually been filled
   * (`status === "triggered_open"`). When false, the in-trade metrics
   * (`unrealizedR`/`mfeR`/`maeR`/`pctToTarget`/`breached.target`) are
   * forced to 0/null and MUST NOT be used to drive trade-management
   * decisions (BE trail, MFE lock, target skim). Armed rows expose
   * `distanceToEntryR` and `entrySideTouched` instead so the LLM can
   * decide cancel-vs-hold on PRE-FILL evidence only.
   *
   * Before T19 the helper computed in-trade metrics for armed rows too,
   * causing the LLM to "manage" never-filled pending orders (see #432).
   */
  triggered: boolean;
  currentSpot: number;
  /** Signed `(spot - entry)/riskUnit`: +ve spot above entry, -ve below. */
  distanceToEntryR: number;
  /** True iff any candle since arm wicked through entry on the trade side. */
  entrySideTouched: boolean;
  /** Unrealized R since fill. **Always 0 when `triggered === false`.** */
  unrealizedR: number;
  /** Max favourable R since fill. **Always 0 when `triggered === false`.** */
  mfeR: number;
  /** Max adverse R since fill. **Always 0 when `triggered === false`.** */
  maeR: number;
  barsSinceArm: number;
  /** F-4 (2026-06-05 fix-effectiveness) — minutes since the FILL
   *  (`triggeredAt`, else the first entry-cross). Null when not
   *  triggered. Pair with `mgmtEligible` to suppress instant post-fill
   *  management on a single trigger-bar wick. */
  minutesSinceTrigger: number | null;
  /** F-4 — entry-tf bars elapsed since fill. Null when not triggered. */
  barsSinceTrigger: number | null;
  /** F-4 — false until the trade has aged past the anti-instant guard
   *  (>=2 bars AND >=2 min since fill), and always false for armed rows.
   *  When false the LLM MUST NOT apply MFE-giveback closes, BE trails, or
   *  partials: a 1-min trigger wick is not a managed excursion. #656
   *  panic-closed a GBP/USD short 21s after fill on the trigger bar's own
   *  spike (cited mfeR=1.04 giveback), booking -0.15R on a thesis whose
   *  post-exit MFE was +7.62R. */
  mgmtEligible: boolean;
  pctToStop: number;
  /** % of entry→TP leg covered since FILL. Null when not triggered. */
  pctToTarget: number | null;
  /** `stop` reflects wick beyond invalidation level (applies to armed too). */
  breached: { stop: boolean; target: boolean };
  staleness: "fresh" | "aging" | "stale";
  /** Minutes elapsed since the setup was armed (best-effort, from candle ts). */
  ageMinutes: number;
  /**
   * P0.2 #5 (audit-fix-plan-may26) — "what the trail has guaranteed".
   * Computed as `(currentStop - entry) * dirSign / entryRiskDistance`.
   * Distinct from `unrealizedR` (which is mark-to-market on spot):
   *   • >0 means the SL has been moved past entry on the trade side,
   *     so a stop-out now locks in profit;
   *   • 0 means SL still at-or-worse-than entry (no lock yet);
   *   • <0 means SL has been LOOSENED past entry on the wrong side
   *     (should never happen with `M1_TightenOnly`).
   * Always 0 when not triggered. Never overloaded onto realized_r.
   */
  trailLockedR: number;
}

export interface LiveSetupInput {
  ts: string;                  // setup's armed-at timestamp (ISO)
  /** T19: required so we can gate in-trade metrics on actual fill. */
  status: "armed" | "triggered_open" | string | null;
  direction: "long" | "short" | string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  /** Optional explicit fill timestamp (preferred for MFE/MAE scan start). */
  triggeredAt?: string | null;
  /** P0.2 (audit-fix-plan-may26): frozen |entry-stop| at create time.
   *  When provided, used as the R denominator instead of the live
   *  `|entry - stop|` (which is wrong after the SL has been trailed).
   *  Callers that read from `setups` should pass
   *  `entry_risk_distance` here. */
  entryRiskDistance?: number | null;
}

/**
 * @param setup      Active watchlist row (entry/stop/target/direction/ts).
 * @param candles    Entry-tf candle tail (ascending by ts).
 * @param expectedHoldMinutes  [min, max] from profile.expectedHoldMinutes.
 *                             Defaults to [15, 240] if omitted.
 */
export function computeLiveSetupStatus(
  setup: LiveSetupInput,
  candles: OHLC[],
  expectedHoldMinutes?: [number, number],
): LiveSetupStatus | null {
  if (!candles || candles.length === 0) return null;
  const dir = setup.direction === "long" || setup.direction === "short" ? setup.direction : null;
  if (!dir) return null;
  if (setup.entry == null || setup.stop == null) return null;
  if (!Number.isFinite(setup.entry) || !Number.isFinite(setup.stop)) return null;

  const armedAt = Date.parse(setup.ts);
  if (!Number.isFinite(armedAt)) return null;

  // Slice candles >= armedAt. Tail is small (≤ a few hundred), linear is fine.
  const since: OHLC[] = [];
  for (const c of candles) {
    const t = Date.parse(c.timestamp);
    if (Number.isFinite(t) && t >= armedAt) since.push(c);
  }
  if (since.length === 0) return null;

  const last = since[since.length - 1];
  const currentSpot = last.close;
  // P0.2: prefer the frozen create-time risk distance. Live
  // |entry - stop| is wrong after a trail and inflates R numbers (the
  // #454 bug). Fall back to live only when caller did not supply.
  const riskUnit =
    typeof setup.entryRiskDistance === "number"
      && Number.isFinite(setup.entryRiskDistance)
      && setup.entryRiskDistance > 0
        ? setup.entryRiskDistance
        : Math.abs(setup.entry - setup.stop);
  if (!Number.isFinite(riskUnit) || riskUnit <= 0) return null;

  // T19: in-trade metrics only valid when the setup has actually filled.
  // For armed rows we expose distance-to-entry instead so the LLM can
  // reason about pre-fill state (cancel vs wait) without being told the
  // pending order is "in profit".
  const triggered = setup.status === "triggered_open";

  // distanceToEntryR — signed gap from spot to entry, in stop-units.
  // Convention: `(spot - entry) / riskUnit`. Sign tells the LLM where
  // price sits relative to the order regardless of direction:
  //   • short fade at 159.18 with spot 159.10 → -0.53R (below entry)
  //   • long limit at 1.0850 with spot 1.0860 →  +0.10R (above entry)
  // Pair with `entrySideTouched` for the binary "has any wick reached
  // entry since arm" signal.
  const distanceToEntryR = (currentSpot - setup.entry) / riskUnit;

  // entrySideTouched — true iff any candle since arm wicked through entry
  // on the trade side (long: low <= entry; short: high >= entry). Useful
  // for diagnosing "why armed but not triggered" gaps.
  let entrySideTouched = false;
  for (const c of since) {
    if (dir === "long" && c.low <= setup.entry) { entrySideTouched = true; break; }
    if (dir === "short" && c.high >= setup.entry) { entrySideTouched = true; break; }
  }

  // MFE / MAE / unrealizedR — computed only for triggered rows. Scan
  // starts from the explicit `triggeredAt` if provided, else the first
  // candle that crossed entry on the trade side, else the first bar in
  // `since` (degraded fallback — should not happen for valid triggered
  // rows). For armed rows all four are forced to 0.
  let unrealizedR = 0;
  let bestFavourable = 0;
  let worstAdverse = 0;
  let pctToTarget: number | null = null;
  let targetBreached = false;
  // F-4 (2026-06-05) — anti-instant-management signals. Null/false until
  // the row is both filled AND aged past the guard (set inside the
  // triggered branch below).
  let minutesSinceTrigger: number | null = null;
  let barsSinceTrigger: number | null = null;
  let mgmtEligible = false;

  if (triggered) {
    const fillStartMs = (() => {
      if (setup.triggeredAt) {
        const t = Date.parse(setup.triggeredAt);
        if (Number.isFinite(t)) return t;
      }
      // Fallback: first bar since arm that wicked through entry.
      for (const c of since) {
        if (dir === "long" && c.low <= setup.entry) return Date.parse(c.timestamp);
        if (dir === "short" && c.high >= setup.entry) return Date.parse(c.timestamp);
      }
      return Date.parse(since[0].timestamp);
    })();

    // F-4 (2026-06-05 fix-effectiveness) — time-since-FILL + management
    // eligibility. #656 panic-closed 21s after fill reacting to the
    // trigger bar's own 1-min wick (a fill spike is NOT a managed
    // excursion). Expose bars/minutes since fill and a hard `mgmtEligible`
    // flag the prompt uses to forbid MFE-giveback closes, BE trails, and
    // partials until the trade has aged past one bar / two minutes.
    const lastBarMs = Date.parse(last.timestamp);
    barsSinceTrigger = since.reduce((n, c) => {
      const t = Date.parse(c.timestamp);
      return Number.isFinite(t) && t >= fillStartMs ? n + 1 : n;
    }, 0);
    minutesSinceTrigger = Number.isFinite(fillStartMs) && Number.isFinite(lastBarMs)
      ? Math.max(0, Math.round((lastBarMs - fillStartMs) / 60_000))
      : null;
    const mgmtMinMinutes = (() => {
      const raw = Number(process.env.MGMT_MIN_MINUTES_SINCE_FILL);
      return Number.isFinite(raw) && raw >= 0 ? raw : 2;
    })();
    mgmtEligible = barsSinceTrigger >= 2 && (minutesSinceTrigger ?? 0) >= mgmtMinMinutes;

    const move = dir === "long" ? currentSpot - setup.entry : setup.entry - currentSpot;
    unrealizedR = move / riskUnit;

    for (const c of since) {
      const t = Date.parse(c.timestamp);
      if (Number.isFinite(t) && t < fillStartMs) continue;
      const favPrice = dir === "long" ? c.high : c.low;
      const advPrice = dir === "long" ? c.low : c.high;
      const fav = (dir === "long" ? favPrice - setup.entry : setup.entry - favPrice) / riskUnit;
      const adv = (dir === "long" ? advPrice - setup.entry : setup.entry - advPrice) / riskUnit;
      if (fav > bestFavourable) bestFavourable = fav;
      if (adv < worstAdverse) worstAdverse = adv;
      if (setup.target != null && Number.isFinite(setup.target)) {
        if (dir === "long" && c.high >= setup.target) targetBreached = true;
        if (dir === "short" && c.low <= setup.target) targetBreached = true;
      }
    }

    if (setup.target != null && Number.isFinite(setup.target)) {
      const targetLeg = Math.abs(setup.target - setup.entry);
      if (targetLeg > 0) {
        const toTarget = dir === "long" ? currentSpot - setup.entry : setup.entry - currentSpot;
        pctToTarget = Math.max(0, Math.min(100, (toTarget / targetLeg) * 100));
      }
    }
  }

  // Stop-side breach (invalidation wick) — applies to armed rows too: a
  // close beyond the invalidation level is grounds to cancel even before
  // fill, per the "honour invalidation" rule.
  let stopBreached = false;
  for (const c of since) {
    if (dir === "long" && c.low <= setup.stop) { stopBreached = true; break; }
    if (dir === "short" && c.high >= setup.stop) { stopBreached = true; break; }
  }

  // pctToStop along the entry→SL leg (0 = at entry, 100 = at SL). Defined
  // for both armed and triggered — for armed it represents how close the
  // invalidation wick has come even without a fill.
  const toStop = dir === "long" ? setup.entry - currentSpot : currentSpot - setup.entry;
  const pctToStop = Math.max(0, Math.min(100, (toStop / riskUnit) * 100));

  // Bars-since-arm + age (use first candle in `since` as the arming bar).
  const firstSinceTs = Date.parse(since[0].timestamp);
  const lastTs = Date.parse(last.timestamp);
  const ageMinutes = Number.isFinite(firstSinceTs) && Number.isFinite(lastTs)
    ? Math.max(0, Math.round((lastTs - firstSinceTs) / 60_000))
    : 0;
  const barsSinceArm = since.length;

  // Staleness vs profile.expectedHoldMinutes (defaults intraday).
  const [holdMin, holdMax] = expectedHoldMinutes ?? [15, 240];
  let staleness: LiveSetupStatus["staleness"];
  if (ageMinutes <= holdMin) staleness = "fresh";
  else if (ageMinutes <= holdMax) staleness = "aging";
  else staleness = "stale";

  return {
    triggered,
    currentSpot: round(currentSpot, 6),
    distanceToEntryR: round(distanceToEntryR, 2),
    entrySideTouched,
    unrealizedR: round(unrealizedR, 2),
    mfeR: round(bestFavourable, 2),
    maeR: round(worstAdverse, 2),
    barsSinceArm,
    minutesSinceTrigger,
    barsSinceTrigger,
    mgmtEligible,
    pctToStop: round(pctToStop, 1),
    pctToTarget: pctToTarget == null ? null : round(pctToTarget, 1),
    breached: { stop: stopBreached, target: targetBreached },
    staleness,
    ageMinutes,
    // P0.2 #5: trail_locked_r = (current_sl - entry) * dirSign / R.
    // setup.stop is the LIVE (possibly trailed) SL; riskUnit is the
    // create-time frozen denominator (preferred) or live |E-SL| fallback.
    trailLockedR: triggered
      ? round(
          ((dir === "long" ? setup.stop - setup.entry : setup.entry - setup.stop)
            / riskUnit),
          2,
        )
      : 0,
  };
}

function round(n: number, decimals: number): number {
  if (!Number.isFinite(n)) return n;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}
