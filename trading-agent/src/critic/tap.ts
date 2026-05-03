/**
 * Tap helpers — thin functions called from inside the trading worker
 * to emit WAL events to the critic.
 *
 * These are the ONLY surface area the trading code touches. Keeping the
 * surface small means we can audit / fault-isolate in one place.
 *
 * Performance contract:
 *  - Each function is sub-millisecond; it pushes onto the bounded queue
 *    and returns. Real I/O is batched in the WAL writer.
 *  - Failures inside the writer NEVER throw to the caller.
 */
import { emit } from "./wal/writer.js";
import { writeSnapshot, type SnapshotInput, type SnapshotMeta } from "./snapshot.js";
import { randomBytes } from "node:crypto";
import { log } from "../utils/log.js";
import type {
  WalPipelineStart, WalPipelineEnd, WalStepStart, WalStepEnd,
  WalToolCall, WalSnapshot, WalTradeEvent, WalTradeCompleted,
  WalTradeSkipped, WalTickBoundary,
} from "./wal/types.js";

/** Generate a fresh runId for a pipeline invocation. */
export function newRunId(): string {
  return `${Date.now()}-${randomBytes(6).toString("hex")}`;
}

export function tapPipelineStart(ev: Omit<WalPipelineStart, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "pipeline_start" } as Omit<WalPipelineStart, "eventId" | "ts">);
}

export function tapPipelineEnd(ev: Omit<WalPipelineEnd, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "pipeline_end" } as Omit<WalPipelineEnd, "eventId" | "ts">);
}

export function tapStepStart(ev: Omit<WalStepStart, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "step_start" } as Omit<WalStepStart, "eventId" | "ts">);
}

export function tapStepEnd(ev: Omit<WalStepEnd, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "step_end" } as Omit<WalStepEnd, "eventId" | "ts">);
}

export function tapToolCall(ev: Omit<WalToolCall, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "tool_call" } as Omit<WalToolCall, "eventId" | "ts">);
}

export function tapTradeEvent(ev: Omit<WalTradeEvent, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "trade_event" } as Omit<WalTradeEvent, "eventId" | "ts">);
}

export function tapTradeCompleted(ev: Omit<WalTradeCompleted, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "trade_completed" } as Omit<WalTradeCompleted, "eventId" | "ts">);
}

export function tapTradeSkipped(ev: Omit<WalTradeSkipped, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "trade_skipped" } as Omit<WalTradeSkipped, "eventId" | "ts">);
}

export function tapTickBoundary(ev: Omit<WalTickBoundary, "kind" | "eventId" | "ts">): void {
  emit({ ...ev, kind: "tick_boundary" } as Omit<WalTickBoundary, "eventId" | "ts">);
}

/**
 * Lightweight always-on snapshot tap. Combines writeSnapshot() + emit().
 *
 * Caller passes pipeline state; we serialise to disk async, then push a
 * `snapshot` WAL event with the path so Layer C can find it later.
 *
 * Failures are logged + swallowed — never throws to the worker.
 */
export async function tapSnapshot(input: SnapshotInput): Promise<SnapshotMeta | null> {
  try {
    const meta = await writeSnapshot(input);
    emit({
      kind: "snapshot",
      runId: input.runId,
      symbol: input.symbol,
      outcome: input.outcome,
      path: meta.path,
      contentSha: meta.contentSha,
      bytes: meta.bytes,
    } as Omit<WalSnapshot, "eventId" | "ts">);
    return meta;
  } catch (err) {
    log.warn("snapshot tap failed", { msg: (err as Error).message, runId: input.runId });
    return null;
  }
}
