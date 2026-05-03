/**
 * HTTP `LlmProvider` adapters — real OpenAI + Anthropic clients that
 * implement the `LlmProvider` contract from `./llm.ts`.
 *
 * Design notes:
 *   - Zero SDK deps. Uses native `fetch` (Node 18+).
 *   - Throws on any non-2xx — the existing `llmEnrichFinding` catches
 *     and falls back to `heuristicEnrich` automatically when
 *     `opts.heuristicFallback !== false` (default).
 *   - Cost is computed from prompt + completion token counts using a
 *     small per-model price table. When the API does not return token
 *     usage we estimate prompt tokens as `len/4` (rough but stable).
 *
 * Price table is in USD per 1K tokens (input / output). Source:
 *   https://openai.com/api/pricing/         (checked 2025-04)
 *   https://www.anthropic.com/pricing        (checked 2025-04)
 * Prices are best-effort; missing model -> usdCost = 0.
 */
import type { LlmCompletion, LlmProvider } from "./llm.js";

interface PricePer1K { in: number; out: number }

const OPENAI_PRICES: Record<string, PricePer1K> = {
  "gpt-4o":         { in: 0.0025, out: 0.01 },
  "gpt-4o-mini":    { in: 0.00015, out: 0.0006 },
  "gpt-4.1":        { in: 0.002,  out: 0.008 },
  "gpt-4.1-mini":   { in: 0.0004, out: 0.0016 },
};

const ANTHROPIC_PRICES: Record<string, PricePer1K> = {
  "claude-3-5-sonnet-latest":   { in: 0.003,  out: 0.015 },
  "claude-3-5-sonnet-20241022": { in: 0.003,  out: 0.015 },
  "claude-3-5-haiku-latest":    { in: 0.0008, out: 0.004 },
  "claude-3-7-sonnet-latest":   { in: 0.003,  out: 0.015 },
  // Claude Opus 4.x family — direct + Vertex pricing matches.
  // (Vertex passes through Anthropic list price.)
  "claude-opus-4-5":             { in: 0.015,  out: 0.075 },
  "claude-opus-4-5@20250514":    { in: 0.015,  out: 0.075 },
  "claude-opus-4-7":             { in: 0.015,  out: 0.075 },
  "claude-opus-4-7@20260301":    { in: 0.015,  out: 0.075 },
};

// Gemini-on-Vertex pricing. Source: https://ai.google.dev/gemini-api/docs/pricing
// Numbers reflect the standard ≤200K-context tier; long-context jumps not
// modeled here (the reasoner sends ~few KB prompts so we never approach it).
export const GEMINI_PRICES: Record<string, PricePer1K> = {
  "gemini-2.5-pro":         { in: 0.00125,    out: 0.005    },
  "gemini-2.5-flash":       { in: 0.000075,   out: 0.0003   },
  "gemini-2.5-flash-lite":  { in: 0.00001875, out: 0.000075 },
  "gemini-3-pro-preview":   { in: 0.00125,    out: 0.005    },
  "gemini-3.1-pro-preview": { in: 0.00125,    out: 0.005    },
};

export interface OpenAiProviderOpts {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  /** Defaults to native `fetch`. Overridable for tests. */
  fetchImpl?: typeof fetch;
  /** Request timeout (ms). 0/undefined disables. */
  timeoutMs?: number;
}

export interface AnthropicProviderOpts {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Estimate token count for cost when the API omits usage. ~4 chars/token. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function priceUsd(
  table: Record<string, PricePer1K>,
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const p = table[model];
  if (!p) return 0;
  return (promptTokens / 1000) * p.in + (completionTokens / 1000) * p.out;
}

function withTimeout(timeoutMs: number | undefined): { signal?: AbortSignal; cancel: () => void } {
  if (!timeoutMs || timeoutMs <= 0) return { cancel: () => {} };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  return { signal: ac.signal, cancel: () => clearTimeout(t) };
}

/** Parser exposed for tests. */
export function parseOpenAiResponse(json: unknown, model: string): LlmCompletion {
  const j = json as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const text = j?.choices?.[0]?.message?.content;
  if (typeof text !== "string") {
    throw new Error("openai response missing choices[0].message.content");
  }
  const promptTokens = j?.usage?.prompt_tokens ?? 0;
  const completionTokens = j?.usage?.completion_tokens ?? estimateTokens(text);
  return { text, usdCost: priceUsd(OPENAI_PRICES, model, promptTokens, completionTokens) };
}

/** Parser exposed for tests. */
export function parseAnthropicResponse(
  json: unknown,
  model: string,
  promptCharCountFallback: number,
): LlmCompletion {
  const j = json as {
    content?: Array<{ type?: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const block = (j?.content ?? []).find((b) => b?.type === "text" && typeof b.text === "string");
  const text = block?.text;
  if (typeof text !== "string") {
    throw new Error("anthropic response missing content[].text");
  }
  const promptTokens = j?.usage?.input_tokens ?? estimateTokens(String(promptCharCountFallback ? "x".repeat(promptCharCountFallback) : ""));
  const completionTokens = j?.usage?.output_tokens ?? estimateTokens(text);
  return { text, usdCost: priceUsd(ANTHROPIC_PRICES, model, promptTokens, completionTokens) };
}

export function createOpenAiProvider(opts: OpenAiProviderOpts): LlmProvider {
  const model = opts.model ?? "gpt-4o-mini";
  const baseUrl = opts.baseUrl ?? "https://api.openai.com/v1";
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    name: "openai",
    modelId: model,
    async complete(prompt: string): Promise<LlmCompletion> {
      const { signal, cancel } = withTimeout(opts.timeoutMs);
      try {
        const res = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${opts.apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            response_format: { type: "json_object" },
            temperature: 0,
          }),
          signal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          throw new Error(`openai ${res.status}: ${body.slice(0, 200)}`);
        }
        const json = await res.json();
        return parseOpenAiResponse(json, model);
      } finally {
        cancel();
      }
    },
  };
}

export function createAnthropicProvider(opts: AnthropicProviderOpts): LlmProvider {
  const model = opts.model ?? "claude-3-5-haiku-latest";
  const baseUrl = opts.baseUrl ?? "https://api.anthropic.com/v1";
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    name: "anthropic",
    modelId: model,
    async complete(prompt: string): Promise<LlmCompletion> {
      const { signal, cancel } = withTimeout(opts.timeoutMs);
      try {
        const res = await fetchImpl(`${baseUrl}/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": opts.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: 1024,
            temperature: 0,
            messages: [{ role: "user", content: prompt }],
          }),
          signal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          throw new Error(`anthropic ${res.status}: ${body.slice(0, 200)}`);
        }
        const json = await res.json();
        return parseAnthropicResponse(json, model, prompt.length);
      } finally {
        cancel();
      }
    },
  };
}

/**
 * Build a provider from environment variables, or `null` when no keys
 * are present (caller should fall back to the heuristic enricher).
 *
 * Honored env vars (all unified under the `CRITIC_LLM_*` namespace):
 *   CRITIC_LLM_PROVIDER       "openai" | "anthropic" | "vertex" | "deepseek" | "ollama" | "disabled"
 *   CRITIC_LLM_API_KEY        required for openai/anthropic (not used for vertex — ADC)
 *   CRITIC_LLM_MODEL          optional; provider-specific defaults applied
 *   CRITIC_LLM_BASE_URL       optional; only for ollama / OpenAI-compatible proxies
 *   CRITIC_LLM_TIMEOUT_MS     optional; default 30 000
 *   VERTEX_PROJECT_ID         required for vertex
 *   VERTEX_LOCATION           optional; default us-east5
 *   CRITIC_VERTEX_FLAVOR      optional; "anthropic" (default) | "gemini"
 *
 * Returns `null` when the provider is unset / `disabled` / missing creds —
 * the caller falls back to the heuristic enricher.
 */
let _legacyEnvWarned = false;
function warnLegacyEnvOnce(env: NodeJS.ProcessEnv): void {
  if (_legacyEnvWarned) return;
  const hasLegacy =
    !!env.OPENAI_API_KEY || !!env.OPENAI_MODEL ||
    !!env.ANTHROPIC_API_KEY || !!env.ANTHROPIC_MODEL;
  if (!hasLegacy) return;
  if (env.CRITIC_LLM_API_KEY) return; // operator already migrated; stay quiet
  _legacyEnvWarned = true;
  // eslint-disable-next-line no-console
  console.warn(
    "[critic] legacy env vars OPENAI_API_KEY / ANTHROPIC_API_KEY / *_MODEL are no longer honored. " +
    "Set CRITIC_LLM_PROVIDER + CRITIC_LLM_API_KEY (+ optional CRITIC_LLM_MODEL) instead.",
  );
}

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): LlmProvider | null {
  warnLegacyEnvOnce(env);
  const want = (env.CRITIC_LLM_PROVIDER ?? "").toLowerCase();
  if (!want || want === "disabled") return null;
  const timeoutMs = env.CRITIC_LLM_TIMEOUT_MS ? Number(env.CRITIC_LLM_TIMEOUT_MS) : 30_000;
  const apiKey = env.CRITIC_LLM_API_KEY;
  const model = env.CRITIC_LLM_MODEL;
  if (want === "vertex") {
    if (!env.VERTEX_PROJECT_ID) return null;
    // Lazy import keeps google-auth-library out of the cold-import path
    // for the (common) non-vertex case. The provider builds its auth
    // client on first `complete()` call.
    const projectId = env.VERTEX_PROJECT_ID;
    const location = env.VERTEX_LOCATION || "us-east5";
    const keyFile = env.GOOGLE_APPLICATION_CREDENTIALS || undefined;
    const flavor = (env.CRITIC_VERTEX_FLAVOR ?? "anthropic").toLowerCase();
    if (flavor === "gemini") {
      const gmodel = model || "gemini-2.5-flash";
      let cached: LlmProvider | null = null;
      return {
        name: "vertex-gemini",
        modelId: gmodel,
        async complete(prompt: string) {
          if (!cached) {
            const mod = await import("./llmGemini.js");
            cached = mod.createVertexGeminiProvider({ projectId, location, model: gmodel, timeoutMs, keyFile });
          }
          return cached.complete(prompt);
        },
      };
    }
    const vmodel = model || "claude-opus-4-5@20250514";
    let cached: LlmProvider | null = null;
    return {
      name: "vertex-anthropic",
      modelId: vmodel,
      async complete(prompt: string) {
        if (!cached) {
          const mod = await import("./llmVertex.js");
          cached = mod.createVertexAnthropicProvider({ projectId, location, model: vmodel, timeoutMs, keyFile });
        }
        return cached.complete(prompt);
      },
    };
  }
  if (want === "openai") {
    if (!apiKey) return null;
    return createOpenAiProvider({ apiKey, model, timeoutMs });
  }
  if (want === "anthropic") {
    if (!apiKey) return null;
    return createAnthropicProvider({ apiKey, model, timeoutMs });
  }
  // deepseek / ollama / unknown providers are handled by other code paths
  // (or not at all) — this builder only covers the HTTP adapters here.
  return null;
}
