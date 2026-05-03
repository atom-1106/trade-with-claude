/**
 * I2. CalculateTPTargets — Multiple take-profit levels based on blockers.
 * Hard rule: TP1 must be inside first opposing zone; if first blocker < 1:1 RR → INVALID.
 */

import { Blocker } from "../../types.js";
import { priceToPips } from "../../utils.js";

export interface CalculateTPTargetsInput {
  entryPrice: number;
  stopLoss: number;
  direction: "long" | "short";
  targets: { price: number; label: string }[];
  blockers: Blocker[];
  symbol?: string;
}

interface TPLevel {
  price: number;
  distancePips: number;
  rr: number;
  target: string;
  reachProbability: number;
}

export interface CalculateTPTargetsOutput {
  tp1: TPLevel | null;
  tp2: TPLevel | null;
  tp3: TPLevel | null;
  valid: boolean;
  invalidReason?: string;
}

export function calculateTPTargets(input: CalculateTPTargetsInput): CalculateTPTargetsOutput {
  const { entryPrice, stopLoss, direction, targets, blockers, symbol = "EURUSD" } = input;
  const isLong = direction === "long";
  const riskPips = priceToPips(Math.abs(entryPrice - stopLoss), symbol);

  // Sort targets by distance from entry
  const sorted = targets
    .filter(t => isLong ? t.price > entryPrice : t.price < entryPrice)
    .sort((a, b) => {
      const da = Math.abs(a.price - entryPrice);
      const db = Math.abs(b.price - entryPrice);
      return da - db;
    });

  // Check first blocker distance
  const firstBlocker = blockers
    .filter(b => isLong ? b.level > entryPrice : b.level < entryPrice)
    .sort((a, b) => {
      const da = Math.abs(a.level - entryPrice);
      const db = Math.abs(b.level - entryPrice);
      return da - db;
    })[0];

  if (firstBlocker) {
    const blockerDist = priceToPips(Math.abs(firstBlocker.level - entryPrice), symbol);
    if (blockerDist < riskPips) {
      return {
        tp1: null, tp2: null, tp3: null,
        valid: false,
        invalidReason: `First blocker at ${firstBlocker.level} is closer than 1:1 RR (${blockerDist.toFixed(1)} pips vs ${riskPips.toFixed(1)} risk)`,
      };
    }
  }

  const makeTP = (t: { price: number; label: string }, idx: number): TPLevel => {
    const dist = priceToPips(Math.abs(t.price - entryPrice), symbol);
    const rr = riskPips > 0 ? dist / riskPips : 0;
    // Probability decreases with distance and blockers in path.
    // Previous implementation used a flat per-index baseline (75/50/30) which
    // gave a 5R TP1 the same odds as a 1.6R TP1 — wrong. We now scale the
    // baseline by RR (probability decays as 1/(1+0.25×RR)) so 1R→80%, 2R→67%,
    // 3R→57%, 5R→44%, 10R→29%. Then floor by index (tier discount) and
    // subtract 10% per blocker between entry and target.
    const blockersInPath = blockers.filter(b =>
      isLong ? b.level > entryPrice && b.level < t.price : b.level < entryPrice && b.level > t.price
    ).length;
    const rrFactor = 1 / (1 + 0.25 * Math.max(0, rr));
    const indexFloor = idx === 0 ? 0.0 : idx === 1 ? -10 : -20;
    const baseProbability = 100 * rrFactor + indexFloor;
    const prob = Math.max(5, Math.round(baseProbability) - blockersInPath * 10);
    return { price: t.price, distancePips: Math.round(dist * 10) / 10, rr: Math.round(rr * 100) / 100, target: t.label, reachProbability: prob };
  };

  const tp1 = sorted[0] ? makeTP(sorted[0], 0) : null;
  const tp2 = sorted[1] ? makeTP(sorted[1], 1) : null;
  const tp3 = sorted[2] ? makeTP(sorted[2], 2) : null;

  const valid = tp1 !== null && tp1.rr >= 1.5;
  const invalidReason = !valid && tp1 ? `TP1 RR ${tp1.rr} is below minimum 1.5` : undefined;

  return { tp1, tp2, tp3, valid, invalidReason };
}
