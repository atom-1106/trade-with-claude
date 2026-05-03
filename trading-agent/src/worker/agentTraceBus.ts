/**
 * Atlas v2 — process-level agent trace bus + ring buffer.
 *
 * The runner (`runLlmAgentTick`) creates a fresh `AgentTraceEmitter` per
 * tick. To expose a unified view across ticks for the dashboard's
 * `/api/agent/trace` endpoint, every per-tick emitter forwards its events
 * into this singleton bus. A ring buffer (capacity 200) is permanently
 * attached to the bus and provides the snapshot the HTTP handler returns.
 *
 * Process-local. Cleared on restart by design.
 */
import {
  createAgentTraceEmitter,
  type AgentTraceEmitter,
} from "../agent/trace/events.js";
import {
  createAgentTraceRingBuffer,
  type AgentTraceRingBuffer,
} from "../agent/trace/ringBuffer.js";

const DEFAULT_CAPACITY = 200;

let bus: AgentTraceEmitter = createAgentTraceEmitter();
let buffer: AgentTraceRingBuffer = createAgentTraceRingBuffer(DEFAULT_CAPACITY);
let detachBuffer: () => void = buffer.attach(bus);

export function getGlobalAgentTraceBus(): AgentTraceEmitter {
  return bus;
}

export function getGlobalAgentTraceBuffer(): AgentTraceRingBuffer {
  return buffer;
}

/**
 * Subscribe a per-tick emitter so that every event it emits is also
 * forwarded into the global bus. Returns an unsubscribe function the
 * caller MUST invoke at the end of the tick to avoid listener leaks.
 */
export function forwardEmitterToGlobalBus(emitter: AgentTraceEmitter): () => void {
  return emitter.on((event) => {
    try {
      bus.emit(event);
    } catch {
      // bus.emit() already swallows listener errors; this catch is defence in depth.
    }
  });
}

/**
 * Test seam: discard the buffered events and re-create the bus so any
 * stale per-tick listeners are gone. Capacity remains at the default.
 */
export function _resetAgentTraceBus(): void {
  try { detachBuffer(); } catch { /* ignore */ }
  bus = createAgentTraceEmitter();
  buffer = createAgentTraceRingBuffer(DEFAULT_CAPACITY);
  detachBuffer = buffer.attach(bus);
}
