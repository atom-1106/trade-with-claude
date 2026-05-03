/**
 * Hermetic replay context (C3).
 *
 * Tools accept an OPTIONAL `replayCtx` argument. When undefined → live mode
 * (current behaviour, pulls from real sources). When defined → tools MUST
 * use the values inside the context and MUST NOT call any external service.
 *
 * Layer C replay harness builds a ReplayCtx from a snapshot and threads it
 * through the pipeline so two replays of the same snapshot produce
 * identical output.
 *
 * Phase 0 ships the type contract + a no-op helper. Tools are migrated to
 * accept the arg incrementally in Phase 1; until then the type is dead code
 * which is the safe default (no behaviour change).
 */

export interface ReplayCtx {
  /** Frozen wall-clock for "now". */
  now: Date;
  /** Symbol-specific spread at signal time, in pips. */
  spreadAtSignal?: number;
  /** Spread at fill time (worst case for replay). */
  spreadAtFill?: number;
  /** News calendar events overlapping replay window. */
  newsEvents?: Array<{
    ts: string;
    impact: "high" | "medium" | "low";
    currency?: string;
    title: string;
  }>;
  /** Broker state snapshot — open positions, drawdown, consecutive losses. */
  brokerState?: {
    openPositions?: Array<{ symbol: string; direction: "long" | "short"; size: number }>;
    drawdownToday?: number;
    consecutiveLosses?: number;
    accountBalance?: number;
  };
  /** Optional: deterministic random seed for any tool that uses RNG. */
  rngSeed?: number;
}

/** Tools call this to read "now" — uses replayCtx if present. */
export function ctxNow(ctx?: ReplayCtx): Date {
  return ctx?.now ?? new Date();
}

/** Tools call this to check replay mode for branching. */
export function isReplay(ctx?: ReplayCtx): ctx is ReplayCtx {
  return ctx !== undefined;
}
