/**
 * Infer Atlas outcome + realised R when MT5 closes a position (reconciler path).
 */
import type { Outcome } from "../agent/postmortem/postmortemSchema.js";
import { getPipSize } from "../utils.js";
import type { SetupBrokerState } from "./brokerTypes.js";

export interface BrokerCloseRow {
  symbol: string;
  direction: string | null;
  entry: number | null;
  stop: number | null;
  target: number | null;
  entryRiskDistance: number | null;
  payload: Record<string, unknown>;
}

export function originalRiskDistance(row: BrokerCloseRow): number | null {
  if (row.entryRiskDistance != null && row.entryRiskDistance > 0) {
    return row.entryRiskDistance;
  }
  const payloadRisk = row.payload.originalRisk;
  if (typeof payloadRisk === "number" && payloadRisk > 0) return payloadRisk;
  if (row.entry != null && row.stop != null) {
    return Math.abs(row.entry - row.stop);
  }
  return null;
}

export function computeRealizedR(
  row: BrokerCloseRow,
  exitPrice: number,
): number | null {
  const risk = originalRiskDistance(row);
  const entry = row.entry;
  if (risk == null || risk <= 0 || entry == null) return null;
  const dir = String(row.direction ?? row.payload.direction ?? "long").toLowerCase();
  const isLong = dir !== "short";
  const r = isLong ? (exitPrice - entry) / risk : (entry - exitPrice) / risk;
  return +r.toFixed(4);
}

export function inferBrokerOutcome(
  row: BrokerCloseRow,
  exitPrice: number,
  broker: SetupBrokerState,
): Outcome {
  const tol = getPipSize(row.symbol) * 0.5;
  const stop = broker.brokerStop ?? row.stop;
  const target = broker.brokerTarget ?? row.target;
  if (stop != null && Math.abs(exitPrice - stop) <= tol) return "sl_hit";
  if (target != null && Math.abs(exitPrice - target) <= tol) return "tp_hit";
  return "manual_close";
}
