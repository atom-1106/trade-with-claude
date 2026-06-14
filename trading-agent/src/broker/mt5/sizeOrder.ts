/**
 * Pure position-sizing helper. Decoupled from order placement so callers can
 * log the computed lots before placing.
 *
 *  riskUSD ── caller's risk budget in account currency.
 *  entry, stop ── absolute prices.
 *  spec ── from `getSymbolSpec()` (must include tickSize, tickValue, lotStep,
 *          minLot, maxLot).
 *  quoteToAccountFx ── multiplier converting profit-currency to account currency.
 *          Default 1.0 (correct when account currency ≡ symbol's profit currency,
 *          which is true for any *USD pair on a USD account). The integration
 *          layer should pass a real FX rate when they differ (e.g. USD/JPY on a
 *          USD account: profit currency is JPY, so multiplier ≈ 1/USDJPY).
 *
 * Returns lots rounded DOWN to lot_step. Refuses if even min_lot would exceed
 * the risk budget (caller decides whether to bump risk or skip).
 *
 * NOTE: This helper is intentionally side-effect-free and does NOT enforce
 * stops_level — that check belongs at the broker (and the sidecar surfaces
 * INVALID_STOPS if SL is too close).
 */

import type { SymbolSpec } from "./types.js";

export interface SizeOrderInput {
  spec: Pick<
    SymbolSpec,
    "tickSize" | "tickValue" | "lotStep" | "minLot" | "maxLot"
  >;
  /** Account-currency risk budget for this trade (e.g. 15 = $15). Must be > 0. */
  riskUSD: number;
  /** Pending entry price. */
  entry: number;
  /** Stop-loss price. */
  stop: number;
  /** Optional FX multiplier; see header. Defaults to 1.0. */
  quoteToAccountFx?: number;
}

export type SizeOrderResult =
  | {
      ok: true;
      lots: number;
      /** Actual risk after lot rounding (≤ riskUSD, or higher when capped at max_lot). */
      riskActualUSD: number;
      /** Distance entry→stop expressed in ticks. */
      riskActualTicks: number;
      /** True when raw sizing exceeded max_lot and lots were capped to max_lot. */
      cappedAtMaxLot?: boolean;
    }
  | {
      ok: false;
      reason:
        | "invalid_input"
        | "zero_distance"
        | "min_lot_exceeds_risk"
        | "above_max_lot";
      message: string;
    };

const EPS = 1e-9;

export function sizeOrder(input: SizeOrderInput): SizeOrderResult {
  const { spec, riskUSD, entry, stop } = input;
  const fx = input.quoteToAccountFx ?? 1.0;

  if (!Number.isFinite(riskUSD) || riskUSD <= 0) {
    return { ok: false, reason: "invalid_input", message: "riskUSD must be > 0" };
  }
  if (!Number.isFinite(entry) || !Number.isFinite(stop)) {
    return { ok: false, reason: "invalid_input", message: "entry/stop must be finite numbers" };
  }
  if (spec.tickSize <= 0 || spec.tickValue <= 0 || spec.lotStep <= 0) {
    return {
      ok: false,
      reason: "invalid_input",
      message: "spec.{tickSize,tickValue,lotStep} must all be > 0",
    };
  }

  const distance = Math.abs(entry - stop);
  if (distance < spec.tickSize - EPS) {
    return {
      ok: false,
      reason: "zero_distance",
      message: `entry-stop distance ${distance} smaller than tickSize ${spec.tickSize}`,
    };
  }

  const ticks = distance / spec.tickSize;
  // riskPerLot in account currency.
  const riskPerLot = ticks * spec.tickValue * fx;
  if (riskPerLot <= 0) {
    return {
      ok: false,
      reason: "invalid_input",
      message: "computed riskPerLot ≤ 0; check tickValue/fx",
    };
  }

  const rawLots = riskUSD / riskPerLot;

  // Round DOWN to lot_step.
  const stepped = Math.floor((rawLots + EPS) / spec.lotStep) * spec.lotStep;
  // Re-quantise to avoid 0.30000000000000004-style noise.
  const decimals = lotStepDecimals(spec.lotStep);
  let lots = Number(stepped.toFixed(decimals));
  let cappedAtMaxLot = false;

  if (lots > spec.maxLot + EPS) {
    lots = Number(spec.maxLot.toFixed(decimals));
    cappedAtMaxLot = true;
  }

  if (lots + EPS < spec.minLot) {
    return {
      ok: false,
      reason: "min_lot_exceeds_risk",
      message: `min_lot ${spec.minLot} requires ≥ $${(spec.minLot * riskPerLot).toFixed(
        2,
      )} risk; budget was $${riskUSD.toFixed(2)}`,
    };
  }

  return {
    ok: true,
    lots,
    riskActualUSD: lots * riskPerLot,
    riskActualTicks: ticks,
    cappedAtMaxLot: cappedAtMaxLot || undefined,
  };
}

/** Determine how many decimals lot_step has so we can round cleanly. */
function lotStepDecimals(step: number): number {
  if (step >= 1) return 0;
  // 0.01 → 2, 0.001 → 3, 0.1 → 1
  const s = step.toString();
  if (s.includes("e")) return 8;
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}
