/**
 * Shared snapshot/evidence types consumed by the agent context bundle and
 * the reasonerSnapshots helper. Originally lived alongside the legacy
 * Gemini-driven decision-envelope prompt; the prompt itself is gone but
 * these type definitions are reused by the Claude Code agent's context
 * builder and by the postmortem worker.
 */

// ── Input shape (kept loose so the pipeline can evolve without thrashing)

export interface EvidenceRef {
  /** e.g. "zone", "pattern", "risk", "breaker" */
  kind: string;
  /** e.g. "z_42", "p_7", "slPlacement", "B4" */
  id: string;
  /** Short human-readable one-liner the model can consume. */
  summary: string;
  /** Optional structured payload rendered as JSON under the id. */
  data?: unknown;
}

export interface AccountState {
  equity: number;
  balance: number;
  openPositions: number;
  dailyPnlPct: number;
  weeklyPnlPct: number;
  consecutiveLosses: number;
}

export interface BreakerState {
  id: "B1" | "B2" | "B3" | "B4";
  tripped: boolean;
  reason?: string;
}

export interface PipelineResultSummary {
  finalVerdict: "TRADE" | "BLOCK" | "ABORTED";
  abortReason?: string;
  score?: number | null;
  grade?: "A+" | "A" | "B" | "C" | null;
  deductions?: Array<{ code: string; weight: number; label: string }>;
  direction?: "long" | "short" | null;
  tradeClass?: "continuation" | "reversal" | null;
}

export interface PrecomputedRisk {
  entry?: number | null;
  stopLossAggressive?: number | null;
  stopLossStandard?: number | null;
  stopLossConservative?: number | null;
  takeProfit1?: number | null;
  takeProfit2?: number | null;
  takeProfit3?: number | null;
  riskRewardTP1?: number | null;
  positionSizeLots?: number | null;
  riskPercentApplied?: number | null;
  spread?: number | null;
  averageSpread?: number | null;
}
