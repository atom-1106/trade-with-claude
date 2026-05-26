/**
 * Shared agent-runner types and helpers.
 *
 * Originally lived in `runner.ts` (the Gemini multi-turn loop). Extracted
 * here when the Gemini path was removed in favour of the Claude Code CLI
 * runner so the remaining helpers (totals shape, outcome union, opening
 * user message) stay decoupled from any specific transport.
 */

import type { AgentEnvelope } from "./contracts/agentEnvelope.js";
import type { InitialBundle } from "./context/initialBundle.js";

export interface RunnerTotals {
  usdCost: number;
  turns: number;
  tools: number;
  promptTokens: number;
  completionTokens: number;
  /** Cache-read input tokens reported by the provider (already counted
   *  inside `promptTokens` — broken out here so `analyses.payload.agentMeta`
   *  can show the cache-hit ratio without re-parsing CLI output. Gemini-on-
   *  Vertex returned 0 across 118 samples on 2026-05-17, which is what
   *  motivated Stage 0.2's caching investigation. */
  cacheReadTokens: number;
  /** Cache-creation input tokens reported by the provider (NOT in
   *  `promptTokens`; provider bills separately at a discounted rate). */
  cacheCreationTokens: number;
  durationMs: number;
}

export type RunnerOutcome =
  | ({ kind: "ok"; envelope: AgentEnvelope } & RunnerTotals)
  | ({ kind: "envelope_invalid"; errors: string[]; raw?: string } & RunnerTotals)
  | ({ kind: "exhausted"; reason: "turn_cap" | "usd_cap" | "timeout" } & RunnerTotals)
  | ({ kind: "error"; message: string } & RunnerTotals);

/** Build the opening user message embedded in the agent prompt.
 *  `promptVersion` is injected by the caller so we don't bake an
 *  assumption about which atlas.system.vX module is in use. */
export function buildOpeningUserMessage(bundle: InitialBundle, promptVersion: string): string {
  return [
    `Symbol: ${bundle.symbol}`,
    `UTC date: ${bundle.utcDate}`,
    `Built at: ${bundle.builtAt}`,
    `Prompt version: ${promptVersion}`,
    "",
    "Pre-computed bundle (head start — explore beyond it via tools when useful):",
    "```json",
    JSON.stringify(bundle, null, 2),
    "```",
    "",
    "Produce the atlas.v2 envelope per the system prompt. Output ONE JSON object only.",
  ].join("\n");
}
