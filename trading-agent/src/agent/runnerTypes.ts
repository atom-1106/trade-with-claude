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
import { PROMPT_VERSION } from "./prompts/atlas.system.v2.js";

export interface RunnerTotals {
  usdCost: number;
  turns: number;
  tools: number;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
}

export type RunnerOutcome =
  | ({ kind: "ok"; envelope: AgentEnvelope } & RunnerTotals)
  | ({ kind: "envelope_invalid"; errors: string[]; raw?: string } & RunnerTotals)
  | ({ kind: "exhausted"; reason: "turn_cap" | "usd_cap" | "timeout" } & RunnerTotals)
  | ({ kind: "error"; message: string } & RunnerTotals);

/** Build the opening user message embedded in the agent prompt. */
export function buildOpeningUserMessage(bundle: InitialBundle): string {
  return [
    `Symbol: ${bundle.symbol}`,
    `UTC date: ${bundle.utcDate}`,
    `Built at: ${bundle.builtAt}`,
    `Prompt version: ${PROMPT_VERSION}`,
    "",
    "Pre-computed bundle (head start — explore beyond it via tools when useful):",
    "```json",
    JSON.stringify(bundle, null, 2),
    "```",
    "",
    "Produce the atlas.v2 envelope per the system prompt. Output ONE JSON object only.",
  ].join("\n");
}
