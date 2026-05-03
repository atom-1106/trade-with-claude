/**
 * L4. ManagePartialClose — Close portions at TP levels.
 *
 * `profitBanked` is the per-pip(price-units) gain locked in by closing this
 * partial slice from the original entry. NOTE: this is the per-unit gain
 * (price difference), not currency P&L — multiply by lot size + pip value
 * upstream to convert to account currency.
 */

export interface ManagePartialCloseInput {
  currentPrice: number;
  direction: "long" | "short";
  /** Original entry price. If omitted, `profitBanked` will be reported as 0. */
  entry?: number;
  tp1: number;
  tp2: number;
  tp3: number;
  positionSize: number;
  partialStrategy: "50_50" | "33_33_33" | "70_30";
  tp1Hit?: boolean;
  tp2Hit?: boolean;
}

export interface ManagePartialCloseOutput {
  action: "hold" | "close_partial";
  closePercent: number;
  closeLots: number;
  remainingLots: number;
  tpLevel: "tp1" | "tp2" | "tp3" | "none";
  /** Price-unit gain on the closed slice (TP level − entry, abs).
   *  Multiply by lots and pip value upstream for currency P&L. */
  profitBanked: number;
}

export function managePartialClose(input: ManagePartialCloseInput): ManagePartialCloseOutput {
  const {
    currentPrice, direction, entry, tp1, tp2, tp3, positionSize, partialStrategy,
    tp1Hit = false, tp2Hit = false,
  } = input;
  const isLong = direction === "long";

  const reachedTP1 = !tp1Hit && (isLong ? currentPrice >= tp1 : currentPrice <= tp1);
  const reachedTP2 = tp1Hit && !tp2Hit && (isLong ? currentPrice >= tp2 : currentPrice <= tp2);
  const reachedTP3 = tp1Hit && tp2Hit && (isLong ? currentPrice >= tp3 : currentPrice <= tp3);

  const splits = partialStrategy === "50_50" ? [50, 50, 0]
    : partialStrategy === "70_30" ? [70, 30, 0]
    : [33, 33, 34];

  // Helper: realised gain on the closed slice in price units (0 if entry missing)
  const sliceGain = (tp: number) => (entry !== undefined ? Math.abs(tp - entry) : 0);

  if (reachedTP1) {
    const pct = splits[0];
    const lots = Math.round(positionSize * pct / 100 * 100) / 100;
    return {
      action: "close_partial", closePercent: pct, closeLots: lots,
      remainingLots: Math.round((positionSize - lots) * 100) / 100,
      tpLevel: "tp1", profitBanked: sliceGain(tp1),
    };
  }
  if (reachedTP2) {
    const pct = splits[1];
    const remaining = positionSize * (1 - splits[0] / 100);
    // Slice = pct of ORIGINAL position (100‑based), expressed against the
    // remaining balance after TP1. Previous implementation rebased to the
    // remaining-share basis which produced inconsistent closeLots vs closePercent.
    const lots = Math.round(positionSize * pct / 100 * 100) / 100;
    return {
      action: "close_partial", closePercent: pct, closeLots: lots,
      remainingLots: Math.round((remaining - lots) * 100) / 100,
      tpLevel: "tp2", profitBanked: sliceGain(tp2),
    };
  }
  if (reachedTP3) {
    // Final TP: close whatever is left. Report closePercent as the actual
    // remaining share (which equals splits[2] for the 33_33_33 strategy and
    // 0% for 50_50 / 70_30 — in those cases nothing is left to close).
    const remaining = positionSize * (1 - (splits[0] + splits[1]) / 100);
    const lots = Math.round(remaining * 100) / 100;
    const actualPct = positionSize > 0 ? Math.round((lots / positionSize) * 1000) / 10 : 0;
    return {
      action: lots > 0 ? "close_partial" : "hold",
      closePercent: actualPct, closeLots: lots, remainingLots: 0,
      tpLevel: "tp3", profitBanked: sliceGain(tp3),
    };
  }

  return { action: "hold", closePercent: 0, closeLots: 0, remainingLots: positionSize, tpLevel: "none", profitBanked: 0 };
}
