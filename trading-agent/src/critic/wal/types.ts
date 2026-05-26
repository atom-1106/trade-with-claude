/**
 * WAL (Write-Ahead Log) event types.
 *
 * Every event the trading worker emits to the critic flows through this
 * discriminated union. Adding a new event type:
 *   1. Add to WalEventKind below
 *   2. Add the corresponding payload interface
 *   3. Add to the WalEvent union
 *   4. Critic layers consume via switch on `kind`
 *
 * Design rules:
 *  - Every event has `runId` (correlates to a single pipeline invocation)
 *    and `ts` (ISO-8601). These are MANDATORY — no exceptions.
 *  - Payloads are flat where possible; if nested, use `data: Record<…>`.
 *  - Trade-execution events MUST include execution-quality fields (M2):
 *    requestedPrice, filledPrice, spreadAtSignal, spreadAtFill, signalToFillMs.
 *  - Skipped-run events MUST include the next-N candles ring buffer (M7)
 *    populated lazily by the worker as new candles arrive.
 */

export type WalEventKind =
  | "pipeline_start"
  | "pipeline_end"
  | "step_start"
  | "step_end"
  | "tool_call"
  | "snapshot"           // C4: lightweight snapshot at every pipeline run
  | "trade_event"        // trade execution/mgmt event (emitted via critic/tap.ts)
  | "trade_completed"    // mirror of O1 LogCompletedTrade (includes M2 fields)
  | "trade_skipped"      // M7: pipeline ran but no execution; candles backfilled later
  | "tick_boundary"      // worker tick start/end
  | "wal_overflow_dropped"; // H8: overflow alarm

export interface WalCommon {
  /** Unique per-event id (uuid-ish; just `${ts}-${rand}`). */
  eventId: string;
  /** ISO-8601 with millis. */
  ts: string;
  /** Correlates all events for a single pipeline invocation. */
  runId: string;
  /** Event kind discriminator. */
  kind: WalEventKind;
  /** Symbol when relevant; undefined for global events (e.g. wal_overflow). */
  symbol?: string;
}

export interface WalPipelineStart extends WalCommon {
  kind: "pipeline_start";
  symbol: string;
  profile: string;
  entryTimeframe: string;
  htfTimeframes: string[];
  candleCount: number;
}

export interface WalPipelineEnd extends WalCommon {
  kind: "pipeline_end";
  symbol: string;
  finalVerdict: "TRADE" | "BLOCK" | "ABORTED";
  abortedAt?: string;
  abortReason?: string;
  durationMs: number;
  stepsCompleted: number;
  /** Pointer to snapshot file (relative to walDir/../snapshots). */
  snapshotPath?: string;
  /** Brief summary fields (full state lives in snapshot). */
  summary?: Record<string, unknown>;
}

export interface WalStepStart extends WalCommon {
  kind: "step_start";
  symbol: string;
  stepId: number;
  stepName: string;
  phase: string;
  isGate: boolean;
}

export interface WalStepEnd extends WalCommon {
  kind: "step_end";
  symbol: string;
  stepId: number;
  status: "passed" | "warned" | "gate_blocked" | "failed";
  durationMs: number;
  errors?: string[];
  gateReason?: string;
}

export interface WalToolCall extends WalCommon {
  kind: "tool_call";
  symbol: string;
  toolId: string;
  /** Truncated input (first 2KB serialized). Full input in snapshot if needed. */
  inputSummary?: Record<string, unknown>;
  /** Truncated output. */
  outputSummary?: Record<string, unknown>;
  durationMs: number;
  errored: boolean;
  errorMessage?: string;
}

export interface WalSnapshot extends WalCommon {
  kind: "snapshot";
  symbol: string;
  /** "executed" | "skipped" | "aborted" — drives Layer C reachability. */
  outcome: "executed" | "skipped" | "aborted";
  /** Path to the gzipped JSONL snapshot, relative to snapshotDir. */
  path: string;
  /** SHA-256 of the snapshot content for integrity. */
  contentSha?: string;
  /** Bytes on disk (for capacity tracking). */
  bytes?: number;
}

export interface WalTradeEvent extends WalCommon {
  kind: "trade_event";
  symbol: string;
  setupId?: string;
  event: string; // "entry" | "partial_taken" | "be_moved" | "sl_widened" | …
  data: Record<string, unknown>;
}

/** M2: Execution-quality fields are mandatory on trade_completed. */
export interface WalTradeCompleted extends WalCommon {
  kind: "trade_completed";
  symbol: string;
  setupId: string;
  tradeId: string;
  direction: "long" | "short";
  entryPrice: number;
  exitPrice: number;
  outcome: "win" | "loss" | "breakeven";
  entryTime: string;
  exitTime: string;
  holdDurationMs: number;
  maxFavorableExcursion: number;
  maxAdverseExcursion: number;
  managementActions: string[];
  setupType: string;
  score: number;
  pnlPips: number;
  // ── M2 execution-quality (required) ──
  requestedPrice?: number;
  filledPrice?: number;
  spreadAtSignal?: number;
  spreadAtFill?: number;
  signalToFillMs?: number;
}

/**
 * M7: pipeline ran but did NOT execute (skipped, gate-blocked).
 * Worker populates `nextCandles` LATER as new bars arrive (ring buffer).
 * Layer C uses this for "what-if score threshold was lower" analyses.
 */
export interface WalTradeSkipped extends WalCommon {
  kind: "trade_skipped";
  symbol: string;
  reason: string; // gate name or skip cause
  proposedDirection?: "long" | "short" | "none";
  proposedEntry?: number;
  /**
   * Setup type if the pipeline got far enough to classify one. Optional
   * because very early gate rejects skip before classification.
   */
  setupType?: string;
  score?: number;
  /** Snapshot pointer for replay. */
  snapshotPath: string;
  /** Filled lazily by worker; up to N forward candles for outcome simulation. */
  nextCandles?: Array<{ ts: string; o: number; h: number; l: number; c: number }>;
}

export interface WalTickBoundary extends WalCommon {
  kind: "tick_boundary";
  symbol: string;
  phase: "start" | "end";
  fetched?: number;
  ingested?: number;
  durationMs?: number;
  verdict?: string;
}

export interface WalOverflowDropped extends WalCommon {
  kind: "wal_overflow_dropped";
  droppedCount: number;
  queueMax: number;
  /** What event kind was dropped (for diagnostic). */
  droppedKind?: WalEventKind;
}

export type WalEvent =
  | WalPipelineStart
  | WalPipelineEnd
  | WalStepStart
  | WalStepEnd
  | WalToolCall
  | WalSnapshot
  | WalTradeEvent
  | WalTradeCompleted
  | WalTradeSkipped
  | WalTickBoundary
  | WalOverflowDropped;
