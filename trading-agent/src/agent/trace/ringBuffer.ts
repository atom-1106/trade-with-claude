/**
 * Atlas v2 — fixed-size ring buffer of agent trace events.
 *
 * Subscribed to an `AgentTraceEmitter`. Keeps the last N events in memory
 * for the dashboard's `/api/agent/trace` endpoint and for tests that
 * want to assert on event sequences after a runner pass.
 *
 * Process-local. Cleared on restart by design.
 */
import type {
  AgentTraceEmitter,
  AgentTraceEvent,
  AgentTraceListener,
} from "./events.js";

export interface AgentTraceRingBuffer {
  attach(emitter: AgentTraceEmitter): () => void;
  /** Snapshot of the last N events (oldest → newest). */
  snapshot(): AgentTraceEvent[];
  /** Drop everything. */
  clear(): void;
  /** Current size (≤ capacity). */
  size(): number;
}

export function createAgentTraceRingBuffer(capacity = 200): AgentTraceRingBuffer {
  if (capacity < 1) throw new Error("ringBuffer: capacity must be >= 1");
  const buf: AgentTraceEvent[] = [];

  return {
    attach(emitter) {
      const listener: AgentTraceListener = (e) => {
        buf.push(e);
        if (buf.length > capacity) buf.splice(0, buf.length - capacity);
      };
      return emitter.on(listener);
    },
    snapshot() {
      return buf.slice();
    },
    clear() {
      buf.length = 0;
    },
    size() {
      return buf.length;
    },
  };
}
