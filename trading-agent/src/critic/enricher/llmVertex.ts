/**
 * Vertex AI adapter for Anthropic-on-GCP (Claude Opus 4.x and friends).
 *
 * Why a separate adapter from `createAnthropicProvider`:
 *   - Endpoint is region-pinned and model goes in the URL path:
 *       POST https://{LOCATION}-aiplatform.googleapis.com/v1/projects/{P}
 *            /locations/{LOCATION}/publishers/anthropic/models/{M}:rawPredict
 *   - Auth is OAuth 2.0 access tokens (Bearer), refreshed every ~60 min,
 *     **not** an `x-api-key` header.
 *   - Body shape adds `anthropic_version: "vertex-2023-10-16"` and **omits**
 *     the `model` field (it's in the URL).
 *
 * Otherwise the response shape is byte-identical to the direct API, so we
 * reuse `parseAnthropicResponse` for `content[].text` extraction and
 * usage-based cost computation.
 *
 * Auth strategy:
 *   - Uses `google-auth-library`'s `GoogleAuth` with Application Default
 *     Credentials (ADC). Honors `GOOGLE_APPLICATION_CREDENTIALS=/path/to/sa.json`
 *     out of the box; also works with `gcloud auth application-default login`
 *     and Workload Identity on GKE/Cloud Run.
 *   - The `GoogleAuth` client is created lazily and cached at module scope —
 *     subsequent calls reuse the same auth client and its access-token
 *     refresh logic. First call after a cold start does an extra OAuth
 *     round-trip (~150 ms); subsequent calls within the token lifetime
 *     are zero-overhead.
 *
 * IMPORTANT — model id format:
 *   Vertex requires the `@version` suffix, e.g. `claude-opus-4-5@20250514`.
 *   The bare alias used by the direct API (`claude-opus-4-5`) returns 404.
 */
import type { LlmCompletion, LlmProvider } from "./llm.js";
import { parseAnthropicResponse } from "./llmHttp.js";
import { getGoogleAuth, withTimeout, _resetVertexAuthClient } from "./vertexAuth.js";

// Re-export for back-compat with tests that imported the reset hook from
// the Vertex adapter file directly.
export { _resetVertexAuthClient };

export interface VertexAnthropicProviderOpts {
  projectId: string;
  /** GCP region e.g. "us-east5", "europe-west4". Region must carry the model. */
  location: string;
  /** Model id with the @version suffix Vertex expects. */
  model: string;
  /** Per-call timeout in ms. 0/undefined disables. */
  timeoutMs?: number;
  /** Override the access token (tests). When set, skips google-auth-library. */
  accessToken?: string;
  /** Override fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Override base host (tests). Defaults to "{location}-aiplatform.googleapis.com". */
  baseHost?: string;
  /** Override the anthropic_version body field. */
  anthropicVersion?: string;
  /** Maximum response tokens. Defaults to 1024 — same as direct adapter. */
  maxTokens?: number;
  /** Optional service-account JSON key file path. Forwarded to the
   *  shared `getGoogleAuth(keyFile)` cache. When omitted, falls back to
   *  Application Default Credentials. */
  keyFile?: string;
}

const DEFAULT_ANTHROPIC_VERSION = "vertex-2023-10-16";

export function createVertexAnthropicProvider(
  opts: VertexAnthropicProviderOpts,
): LlmProvider {
  if (!opts.projectId) throw new Error("vertex provider: projectId required");
  if (!opts.location)  throw new Error("vertex provider: location required");
  if (!opts.model)     throw new Error("vertex provider: model required");
  const fetchImpl = opts.fetchImpl ?? fetch;
  // The "global" endpoint is unregionalized: host is plain
  // aiplatform.googleapis.com (no "global-" prefix).
  const defaultHost =
    opts.location === "global"
      ? "aiplatform.googleapis.com"
      : `${opts.location}-aiplatform.googleapis.com`;
  const baseHost = opts.baseHost ?? defaultHost;
  const anthropicVersion = opts.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
  const maxTokens = opts.maxTokens ?? 1024;
  const url =
    `https://${baseHost}/v1/projects/${encodeURIComponent(opts.projectId)}` +
    `/locations/${encodeURIComponent(opts.location)}` +
    `/publishers/anthropic/models/${encodeURIComponent(opts.model)}:rawPredict`;

  async function resolveToken(): Promise<string> {
    if (opts.accessToken) return opts.accessToken;
    const auth = await getGoogleAuth(opts.keyFile);
    const token = await auth.getAccessToken();
    if (!token) throw new Error("vertex auth: getAccessToken returned empty token");
    return token;
  }

  return {
    name: "vertex-anthropic",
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
            anthropic_version: anthropicVersion,
            max_tokens: maxTokens,
            temperature: 0,
            messages: [{ role: "user", content: prompt }],
          }),
          signal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          throw new Error(`vertex ${res.status}: ${body.slice(0, 200)}`);
        }
        const json = await res.json();
        return parseAnthropicResponse(json, opts.model, prompt.length);
      } finally {
        cancel();
      }
    },
  };
}
