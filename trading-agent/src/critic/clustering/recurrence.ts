/**
 * Recurrence-based severity escalator.
 *
 * Rules:
 *   - Only rules with `escalates: true` participate.
 *   - 3+/24h or 5+/7d  → +1 level
 *   - 10+/7d           → +2 levels
 *   - critical never escalates further
 *   - escalation operates on the PARENT row's `severity`; `base_severity`
 *     is preserved so we can de-escalate later if recurrence drops.
 *
 * This module exposes a pure function so it's trivial to unit-test.
 * The actual UPDATE happens in a periodic job (Phase 1.3 runner).
 */
import type { Severity } from "../store/issueReport.js";

const SEV_ORDER: Severity[] = ["info", "low", "medium", "high", "critical"];

export interface EscalationDecision {
  newSeverity: Severity;
  changed: boolean;
  reason: string;
}

export function escalateBySeverityRule(args: {
  baseSeverity: Severity;
  currentSeverity: Severity;
  escalates: boolean;
  count24h: number;
  count7d: number;
}): EscalationDecision {
  if (!args.escalates) {
    return { newSeverity: args.currentSeverity, changed: false, reason: "rule does not escalate" };
  }
  if (args.currentSeverity === "critical") {
    return { newSeverity: "critical", changed: false, reason: "already critical" };
  }

  let bump = 0;
  let reason = "no escalation thresholds met";
  if (args.count7d >= 10) {
    bump = 2;
    reason = `7d count ${args.count7d} ≥ 10 → +2`;
  } else if (args.count24h >= 3 || args.count7d >= 5) {
    bump = 1;
    reason = args.count24h >= 3
      ? `24h count ${args.count24h} ≥ 3 → +1`
      : `7d count ${args.count7d} ≥ 5 → +1`;
  }

  if (bump === 0) {
    // Allow de-escalation back toward base if recurrence faded.
    if (args.currentSeverity !== args.baseSeverity) {
      return { newSeverity: args.baseSeverity, changed: true, reason: "recurrence faded → reset to base" };
    }
    return { newSeverity: args.currentSeverity, changed: false, reason };
  }

  const baseIdx = SEV_ORDER.indexOf(args.baseSeverity);
  const targetIdx = Math.min(SEV_ORDER.length - 1, baseIdx + bump);
  const next = SEV_ORDER[targetIdx];
  return {
    newSeverity: next,
    changed: next !== args.currentSeverity,
    reason,
  };
}
