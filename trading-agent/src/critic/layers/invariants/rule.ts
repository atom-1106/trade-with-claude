/**
 * Layer A — Invariant rule contract.
 *
 * Each rule is a pure function over a SINGLE pipeline run's events. The
 * runner groups WAL events by `runId` and feeds the bundle to every rule.
 *
 * Contract:
 *  - `detect()` is PURE and DETERMINISTIC over `RunBundle`. No I/O.
 *  - Returns 0..N findings — usually 0; rules describe one specific bug.
 *  - Findings carry `clusterSig` so the store can group occurrences.
 *  - Rules MUST declare `escalates`; only `escalates: true` rules are
 *    affected by the recurrence escalator.
 *  - Rules SHOULD include at least one CodePointer so the bundler can
 *    snapshot source. Pointers without `symbol_name` will be rejected.
 */
import type {
  WalEvent,
  WalPipelineStart,
  WalPipelineEnd,
  WalStepStart,
  WalStepEnd,
  WalToolCall,
  WalSnapshot,
  WalTradeEvent,
  WalTradeCompleted,
  WalTradeSkipped,
} from "../../wal/types.js";
import type { Severity, CodePointer, AcceptanceCriterion } from "../../store/issueReport.js";

/** All events for a single runId, partitioned by kind for fast access. */
export interface RunBundle {
  runId: string;
  symbol: string;
  events: WalEvent[];
  pipelineStart?: WalPipelineStart;
  pipelineEnd?: WalPipelineEnd;
  steps: Array<{ start?: WalStepStart; end?: WalStepEnd }>;
  toolCalls: WalToolCall[];
  snapshots: WalSnapshot[];
  tradeEvents: WalTradeEvent[];
  tradesCompleted: WalTradeCompleted[];
  tradesSkipped: WalTradeSkipped[];
}

/** What a rule emits on detection. */
export interface RuleFinding {
  /** Rule that fired (must match its declared id). */
  ruleId: string;
  title: string;
  oneLine: string;
  detailed: string;
  /** Severity for THIS occurrence; usually rule.baseSeverity. */
  severity: Severity;
  codePointers: CodePointer[];
  acceptanceCriteria: AcceptanceCriterion[];
  /** Cluster signature; rule helper provides this. */
  clusterSig: string;
  /** Optional structured payload for UI/ enricher to consume. */
  extra?: Record<string, unknown>;
}

export interface InvariantRule {
  id: string;
  name: string;
  category: string;
  baseSeverity: Severity;
  escalates: boolean;
  /** Pure detector. */
  detect: (bundle: RunBundle) => RuleFinding[];
}

/** Group raw events into a RunBundle. Used by the runner. */
export function groupEvents(runId: string, events: WalEvent[]): RunBundle {
  const symbol = events.find((e) => "symbol" in e && typeof e.symbol === "string")?.symbol as string ?? "";
  const stepsMap = new Map<number, { start?: WalStepStart; end?: WalStepEnd }>();
  let pipelineStart: WalPipelineStart | undefined;
  let pipelineEnd: WalPipelineEnd | undefined;
  const toolCalls: WalToolCall[] = [];
  const snapshots: WalSnapshot[] = [];
  const tradeEvents: WalTradeEvent[] = [];
  const tradesCompleted: WalTradeCompleted[] = [];
  const tradesSkipped: WalTradeSkipped[] = [];

  for (const ev of events) {
    switch (ev.kind) {
      case "pipeline_start": pipelineStart = ev; break;
      case "pipeline_end":   pipelineEnd = ev; break;
      case "step_start": {
        const s = stepsMap.get(ev.stepId) ?? {};
        s.start = ev;
        stepsMap.set(ev.stepId, s);
        break;
      }
      case "step_end": {
        const s = stepsMap.get(ev.stepId) ?? {};
        s.end = ev;
        stepsMap.set(ev.stepId, s);
        break;
      }
      case "tool_call":      toolCalls.push(ev); break;
      case "snapshot":       snapshots.push(ev); break;
      case "trade_event":    tradeEvents.push(ev); break;
      case "trade_completed": tradesCompleted.push(ev); break;
      case "trade_skipped":  tradesSkipped.push(ev); break;
      default: /* tick_boundary, wal_overflow_dropped — ignored here */ break;
    }
  }

  const steps = Array.from(stepsMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v);

  return {
    runId, symbol, events,
    pipelineStart, pipelineEnd, steps,
    toolCalls, snapshots, tradeEvents, tradesCompleted, tradesSkipped,
  };
}
