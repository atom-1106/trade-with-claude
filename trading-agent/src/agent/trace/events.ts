/**
 * Atlas v2 — agent trace event types.
 *
 * The agent runner, the multi-turn LLM client, and the tool registry all
 * emit events through one `AgentTraceEmitter` per tick. Two consumers
 * subscribe today:
 *
 *   1. `terminalRenderer` — writes coloured, hierarchical lines to
 *      worker stdout in real time (Claude-Code-style trace).
 *   2. `ringBuffer`       — keeps the last N events in memory for the
 *      dashboard's `/api/agent/trace` endpoint.
 *
 * This module deliberately defines ONLY the event union + the emitter
 * shape. The renderer and ring buffer are implemented separately so
 * they can be tested in isolation and so future consumers (file sink,
 * structured-log mirror, etc) can plug in without touching this file.
 */

// ── Event union ────────────────────────────────────────────────────────

/** Event fired when a tick begins agent processing. */
export interface TickStartEvent {
  kind: "tick_start";
  ts: string; // ISO
  symbol: string;
  runId: string;
  agentMode: "claude_code";
  model: string;
}

/** Initial bundle has been built and serialised. */
export interface ContextBuiltEvent {
  kind: "context_built";
  ts: string;
  runId: string;
  evidenceCount: number;
  candleCount: number;
  approxTokens: number;
  /** Sub-counts for each TF layer in the bundle. */
  layers: {
    htf: number;
    mtf: number;
    ltf: number;
  };
}

/** Start of one round-trip to the LLM. */
export interface TurnStartEvent {
  kind: "turn_start";
  ts: string;
  runId: string;
  turn: number;
  model: string;
}

/** A streaming chunk of model "thinking" text. */
export interface ModelTextDeltaEvent {
  kind: "model_text_delta";
  ts: string;
  runId: string;
  turn: number;
  delta: string;
}

/** The model requested a tool call. */
export interface ToolCallEvent {
  kind: "tool_call";
  ts: string;
  runId: string;
  turn: number;
  /** Stable id we use to correlate `tool_result`. */
  callId: string;
  toolName: string;
  args: unknown;
}

/** The tool returned (or failed). */
export interface ToolResultEvent {
  kind: "tool_result";
  ts: string;
  runId: string;
  turn: number;
  callId: string;
  toolName: string;
  ok: boolean;
  durationMs: number;
  result?: unknown;
  error?: string;
}

/** End of a turn — model is done emitting for this round-trip. */
export interface TurnEndEvent {
  kind: "turn_end";
  ts: string;
  runId: string;
  turn: number;
  /** Tokens used JUST for this turn (input + output for the round-trip). */
  promptTokens: number;
  completionTokens: number;
  usdCost: number;
}

/** Final envelope parsed successfully. */
export interface EnvelopeParsedEvent {
  kind: "envelope_parsed";
  ts: string;
  runId: string;
  /** Counts only — full envelope is on the result object, not in the trace. */
  armedCount: number;
  mutationCount: number;
  hasImmediate: boolean;
  uncertaintyFlags: readonly string[];
}

/** Envelope failed to parse / validate. */
export interface EnvelopeInvalidEvent {
  kind: "envelope_invalid";
  ts: string;
  runId: string;
  errors: readonly string[];
  /** First 2KB of raw model text for debugging. */
  rawSnippet: string;
}

/** End of the tick's agent run, success or failure. */
export interface TickEndEvent {
  kind: "tick_end";
  ts: string;
  runId: string;
  symbol: string;
  outcome: "ok" | "skipped" | "rejected" | "error";
  reason?: string;
  totalTurns: number;
  totalTools: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalUsdCost: number;
  durationMs: number;
}

export type AgentTraceEvent =
  | TickStartEvent
  | ContextBuiltEvent
  | TurnStartEvent
  | ModelTextDeltaEvent
  | ToolCallEvent
  | ToolResultEvent
  | TurnEndEvent
  | EnvelopeParsedEvent
  | EnvelopeInvalidEvent
  | TickEndEvent;

// ── Emitter ────────────────────────────────────────────────────────────

export type AgentTraceListener = (event: AgentTraceEvent) => void;

/**
 * Per-tick emitter. NOT a singleton. The runner creates one, passes it
 * down to the LLM client and tool registry via context, and disposes it
 * at tick end. Tests build their own and assert on captured events.
 */
export interface AgentTraceEmitter {
  /** Emit an event to all listeners. Synchronous, never throws. */
  emit(event: AgentTraceEvent): void;
  /** Subscribe; returns an unsubscribe function. */
  on(listener: AgentTraceListener): () => void;
  /** Number of currently-attached listeners (test helper). */
  listenerCount(): number;
}

export function createAgentTraceEmitter(): AgentTraceEmitter {
  const listeners = new Set<AgentTraceListener>();
  return {
    emit(event) {
      // We never let a listener throw escape — one bad consumer must
      // not break the trace pipeline mid-tick.
      for (const l of listeners) {
        try {
          l(event);
        } catch {
          // Intentionally swallowed.
        }
      }
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}
