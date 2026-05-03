/**
 * Vertex AI adapter for Gemini-on-GCP (gemini-2.5-{pro,flash,flash-lite}).
 *
 * Wire format differs from Anthropic-on-Vertex in three ways:
 *   - URL ends in `:generateContent` under `publishers/google/models/{m}`.
 *   - Body uses Gemini's `contents[].parts[].text` shape and
 *     `generationConfig.maxOutputTokens` (not `max_tokens`).
 *   - Response carries `candidates[].content.parts[].text` and
 *     `usageMetadata.{promptTokenCount, candidatesTokenCount}`.
 *
 * Auth + scope are identical to the Anthropic-on-Vertex path, so we reuse
 * the shared cached `GoogleAuth` client from `./vertexAuth.ts`.
 *
 * Cost is computed from the same `priceUsd()` helper as the other
 * adapters, against the `GEMINI_PRICES` table in `./llmHttp.ts`. Models
 * not in the table return `usdCost = 0` (same fail-soft behavior as the
 * Anthropic / OpenAI parsers).
 */
import type { LlmCompletion, LlmProvider } from "./llm.js";
import { GEMINI_PRICES, estimateTokens, priceUsd } from "./llmHttp.js";
import { getGoogleAuth, withTimeout } from "./vertexAuth.js";

export interface VertexGeminiProviderOpts {
  projectId: string;
  /** GCP region e.g. "us-east5", "europe-west4". Region must carry the model. */
  location: string;
  /** Model id, e.g. `gemini-2.5-flash`. No `@version` suffix needed. */
  model: string;
  /** Per-call timeout in ms. 0/undefined disables. */
  timeoutMs?: number;
  /** Override the access token (tests). When set, skips google-auth-library. */
  accessToken?: string;
  /** Override fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Override base host (tests). Defaults to "{location}-aiplatform.googleapis.com". */
  baseHost?: string;
  /** Maximum response tokens. Defaults to 1024 — same as the other adapters. */
  maxTokens?: number;
  /** Optional service-account JSON key file path. Forwarded to the
   *  shared `getGoogleAuth(keyFile)` cache. When omitted, falls back to
   *  Application Default Credentials. */
  keyFile?: string;
}

/** Parser exposed for tests. */
export function parseGeminiResponse(
  json: unknown,
  model: string,
  promptCharCountFallback: number,
): LlmCompletion {
  const j = json as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
      finishReason?: string;
    }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    promptFeedback?: { blockReason?: string };
  };
  const cand = j?.candidates?.[0];
  const parts = cand?.content?.parts ?? [];
  const text = parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("");
  if (!text) {
    const reason = cand?.finishReason ?? j?.promptFeedback?.blockReason ?? "unknown";
    const hint =
      reason === "MAX_TOKENS"
        ? " (raise maxOutputTokens — thinking models like gemini-2.5/3.x burn budget on reasoning before emitting text)"
        : "";
    throw new Error(
      `gemini response empty: finishReason=${reason}${hint}`,
    );
  }
  const promptTokens =
    j?.usageMetadata?.promptTokenCount ??
    estimateTokens(promptCharCountFallback ? "x".repeat(promptCharCountFallback) : "");
  const completionTokens = j?.usageMetadata?.candidatesTokenCount ?? estimateTokens(text);
  return { text, usdCost: priceUsd(GEMINI_PRICES, model, promptTokens, completionTokens) };
}

export function createVertexGeminiProvider(opts: VertexGeminiProviderOpts): LlmProvider {
  if (!opts.projectId) throw new Error("vertex provider: projectId required");
  if (!opts.location)  throw new Error("vertex provider: location required");
  if (!opts.model)     throw new Error("vertex provider: model required");
  const fetchImpl = opts.fetchImpl ?? fetch;
  // The "global" endpoint is unregionalized: host is plain
  // aiplatform.googleapis.com (no "global-" prefix). Required for
  // preview models like gemini-3-pro-preview that only ship on global.
  const defaultHost =
    opts.location === "global"
      ? "aiplatform.googleapis.com"
      : `${opts.location}-aiplatform.googleapis.com`;
  const baseHost = opts.baseHost ?? defaultHost;
  const maxTokens = opts.maxTokens ?? 1024;
  const url =
    `https://${baseHost}/v1/projects/${encodeURIComponent(opts.projectId)}` +
    `/locations/${encodeURIComponent(opts.location)}` +
    `/publishers/google/models/${encodeURIComponent(opts.model)}:generateContent`;

  async function resolveToken(): Promise<string> {
    if (opts.accessToken) return opts.accessToken;
    const auth = await getGoogleAuth(opts.keyFile);
    const token = await auth.getAccessToken();
    if (!token) throw new Error("vertex auth: getAccessToken returned empty token");
    return token;
  }

  return {
    name: "vertex-gemini",
    modelId: opts.model,
    async complete(prompt: string): Promise<LlmCompletion> {
      const token = await resolveToken();
      const { signal, cancel } = withTimeout(opts.timeoutMs);
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: maxTokens,
            },
          }),
          signal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          throw new Error(`vertex ${res.status}: ${body.slice(0, 200)}`);
        }
        const json = await res.json();
        return parseGeminiResponse(json, opts.model, prompt.length);
      } finally {
        cancel();
      }
    },
  };
}
