/**
 * Per-tick agent orchestrator (atlas.v2, claude_code mode).
 *
 *   - feature flag (cfg.AGENT_MODE === "claude_code")
 *   - hard daily USD cap (in-memory; resets at UTC midnight)
 *   - error-safe: never throws; all failure modes return a typed result
 *
 * The integrator (worker/tick.ts) decides what to do with the envelope;
 * this module never persists, never publishes.
 *
 * Cap scope is process-local — same trade-off as the historical reasoner.
 */

import { loadConfig } from "../config/env.js";
import { log } from "../utils/log.js";
import {
  buildInitialBundle,
  trimBundleForBudget,
  type BuildBundleInput,
  type InitialBundle,
} from "../agent/context/initialBundle.js";
import type { RunnerOutcome } from "../agent/runnerTypes.js";
import { spawnClaudeCode } from "../agent/claudeCodeRunner.js";
import {
  createAgentTraceEmitter,
  type AgentTraceEmitter,
} from "../agent/trace/events.js";
import { createTerminalRenderer } from "../agent/trace/renderer.js";
import { forwardEmitterToGlobalBus } from "./agentTraceBus.js";
import type { PipelineConfig } from "../workflow/types.js";

/** Agent-level outcome surfaced to tick.ts. */
export type AgentTickOutcome =
  | { kind: "disabled" }
  | { kind: "skipped"; reason: "daily_cap_reached" }
  | (RunnerOutcome & { reason?: string });

export interface AgentTickInput {
  symbol: string;
  runId: string;
  bundleInput: BuildBundleInput;
  /** Live PipelineConfig — kept on the input for parity with prior shape. */
  pipelineConfig?: PipelineConfig;
  /** Optional: pass a pre-built emitter (e.g. attached to a ring buffer). */
  trace?: AgentTraceEmitter;
}

// ── Daily cost tracker ─────────────────────────────────────────────────

interface CostBucket { dayKey: string; usd: number }
let bucket: CostBucket = { dayKey: "", usd: 0 };

function currentDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function _resetAgentCost(): void {
  bucket = { dayKey: "", usd: 0 };
}

export function getAgentCostToday(): { dayKey: string; usd: number } {
  const today = currentDayKey();
  if (bucket.dayKey !== today) return { dayKey: today, usd: 0 };
  return { ...bucket };
}

function addCost(usd: number): void {
  const today = currentDayKey();
  if (bucket.dayKey !== today) bucket = { dayKey: today, usd: 0 };
  bucket.usd += usd;
}

// ── Token-budget for the bundle ────────────────────────────────────────

/** Max bytes of the JSON bundle embedded in the first user message. */
const BUNDLE_MAX_BYTES = 25_000;

// ── Public entry ───────────────────────────────────────────────────────

export async function runLlmAgentTick(input: AgentTickInput): Promise<AgentTickOutcome> {
  const cfg = loadConfig();
  if (cfg.AGENT_MODE !== "claude_code") return { kind: "disabled" };

  const today = currentDayKey();
  if (bucket.dayKey === today && bucket.usd >= cfg.CLAUDE_CODE_DAILY_USD_CAP) {
    return { kind: "skipped", reason: "daily_cap_reached" };
  }

  const remaining = Math.max(
    0,
    cfg.CLAUDE_CODE_DAILY_USD_CAP - (bucket.dayKey === today ? bucket.usd : 0),
  );
  const trace = input.trace ?? createAgentTraceEmitter();

  let detachRenderer: (() => void) | null = null;
  let detachGlobalBus: (() => void) | null = null;
  if (!input.trace) {
    try {
      detachGlobalBus = forwardEmitterToGlobalBus(trace);
    } catch (err) {
      log.warn("agent trace bus failed to attach", { msg: (err as Error).message });
    }
  }
  if (!input.trace) {
    try {
      const renderer = createTerminalRenderer({
        sink: (line: string) => process.stderr.write(line),
        level: "normal",
        fieldMaxBytes: 2048,
      });
      detachRenderer = renderer.attach(trace);
    } catch (err) {
      log.warn("agent trace renderer failed to attach", { msg: (err as Error).message });
    }
  }

  let bundle: InitialBundle;
  try {
    const raw = buildInitialBundle(input.bundleInput);
    bundle = trimBundleForBudget(raw, BUNDLE_MAX_BYTES);
  } catch (err) {
    detachRenderer?.();
    detachGlobalBus?.();
    return {
      kind: "error",
      message: `bundle_build_failed: ${(err as Error).message}`,
      usdCost: 0,
      turns: 0,
      tools: 0,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      durationMs: 0,
    };
  }

  let outcome: RunnerOutcome;
  try {
    outcome = await spawnClaudeCode({
      symbol: input.symbol,
      runId: input.runId,
      bundle,
      trace,
      limits: {
        maxTurns: cfg.CLAUDE_CODE_TURN_CAP,
        dailyUsdCapRemaining: remaining,
        wallClockMs: cfg.CLAUDE_CODE_TIMEOUT_MS,
      },
    });
  } catch (err) {
    detachRenderer?.();
    detachGlobalBus?.();
    return {
      kind: "error",
      message: (err as Error).message,
      usdCost: 0,
      turns: 0,
      tools: 0,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      durationMs: 0,
    };
  }

  detachRenderer?.();
  detachGlobalBus?.();

  if (outcome.usdCost > 0) addCost(outcome.usdCost);

  log.info("claude_code tick", {
    symbol: input.symbol,
    runId: input.runId,
    kind: outcome.kind,
    turns: outcome.turns,
    tools: outcome.tools,
    usd: outcome.usdCost,
    durationMs: outcome.durationMs,
  });

  return outcome;
}
