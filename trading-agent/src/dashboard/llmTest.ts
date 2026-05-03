/**
 * One-shot LLM connectivity probe used by the dashboard "Test Connection"
 * button on the Reasoner / Critic Path cards.
 *
 * Design rules:
 *   - Accepts UNSAVED credentials in the request body so users can verify
 *     before persisting to the overlay (avoids the write-restart-debug loop).
 *   - Builds a throwaway `LlmProvider`, calls `complete("ping")` with a
 *     small `max_tokens` and a hard timeout, returns a structured result.
 *   - NEVER touches `.config-overlay.json`, the WAL, the per-day cost
 *     bucket, or any module-level state owned by the reasoner.
 *   - Process-local rate limit (per IP, sliding window) so the button
 *     can't be turned into a free probe of arbitrary GCP projects.
 *
 * Response contract (always JSON, always 200; errors live in the body):
 *   { ok: true,  latencyMs, model, usdCost, sample }
 *   { ok: false, latencyMs, errorCode, errorMessage }
 */
import {
  createAnthropicProvider,
  createOpenAiProvider,
  type AnthropicProviderOpts,
  type OpenAiProviderOpts,
} from "../critic/enricher/llmHttp.js";
import { createVertexAnthropicProvider } from "../critic/enricher/llmVertex.js";
import { createVertexGeminiProvider } from "../critic/enricher/llmGemini.js";
import type { LlmProvider } from "../critic/enricher/llm.js";

export type TestProvider = "anthropic" | "vertex" | "openai";
export type TestRole = "reasoner" | "critic";
export type TestVertexFlavor = "anthropic" | "gemini";

export interface LlmTestRequest {
  role?: TestRole;
  provider: TestProvider;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  projectId?: string;
  location?: string;
  /** Only meaningful when provider="vertex". Defaults to "anthropic". */
  flavor?: TestVertexFlavor;
  /** Only meaningful when provider="vertex". Optional service-account JSON
   *  key file path. When empty, the auth client falls back to ADC. */
  keyFile?: string;
}

export interface LlmTestResponse {
  ok: boolean;
  latencyMs: number;
  provider: TestProvider;
  model: string;
  usdCost?: number;
  sample?: string;
  errorCode?: string;
  errorMessage?: string;
}

/** Tight per-IP sliding-window limiter. 6 req / 60 s. */
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 6;
const _ipHits: Map<string, number[]> = new Map();

export function rateLimitKey(req: { socket?: { remoteAddress?: string } | null; headers?: Record<string, unknown> }): string {
  const xff = req.headers && (req.headers["x-forwarded-for"] as string | undefined);
  return (xff ? xff.split(",")[0].trim() : req.socket?.remoteAddress) || "unknown";
}

export function checkRateLimit(ip: string, now: number = Date.now()): { ok: boolean; retryAfterMs?: number } {
  const arr = _ipHits.get(ip) ?? [];
  const fresh = arr.filter((t) => now - t < RATE_WINDOW_MS);
  if (fresh.length >= RATE_LIMIT) {
    const retry = RATE_WINDOW_MS - (now - fresh[0]);
    _ipHits.set(ip, fresh);
    return { ok: false, retryAfterMs: Math.max(retry, 0) };
  }
  fresh.push(now);
  _ipHits.set(ip, fresh);
  return { ok: true };
}

/** Test seam — clears the rate-limit table. */
export function _resetLlmTestRateLimit(): void {
  _ipHits.clear();
}

/** Validate the request payload shape. Returns null if ok, or an error string. */
export function validateRequest(body: unknown): { ok: true; req: LlmTestRequest } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be an object" };
  const b = body as Record<string, unknown>;
  const provider = String(b.provider ?? "");
  if (provider !== "anthropic" && provider !== "vertex" && provider !== "openai") {
    return { ok: false, error: "provider must be one of anthropic|vertex|openai" };
  }
  if (provider === "vertex") {
    if (!b.projectId) return { ok: false, error: "vertex requires projectId" };
  } else {
    if (!b.apiKey) return { ok: false, error: provider + " requires apiKey" };
  }
  const flavorRaw = typeof b.flavor === "string" ? b.flavor.toLowerCase() : "anthropic";
  if (provider === "vertex" && flavorRaw !== "anthropic" && flavorRaw !== "gemini") {
    return { ok: false, error: "vertex flavor must be one of anthropic|gemini" };
  }
  const out: LlmTestRequest = {
    role: b.role === "critic" ? "critic" : "reasoner",
    provider: provider as TestProvider,
    apiKey: typeof b.apiKey === "string" ? b.apiKey : undefined,
    model: typeof b.model === "string" && b.model ? b.model : undefined,
    baseUrl: typeof b.baseUrl === "string" && b.baseUrl ? b.baseUrl : undefined,
    projectId: typeof b.projectId === "string" ? b.projectId : undefined,
    location: typeof b.location === "string" && b.location ? b.location : undefined,
    flavor: provider === "vertex" ? (flavorRaw as TestVertexFlavor) : undefined,
    keyFile:
      provider === "vertex" && typeof b.keyFile === "string" && b.keyFile
        ? b.keyFile
        : undefined,
  };
  return { ok: true, req: out };
}

const PING_PROMPT =
  "Respond with the single word: pong";
// Gemini 2.5+ and 3.x are "thinking" models that consume part of the
// maxOutputTokens budget on internal reasoning before emitting any
// visible text. A ping budget under ~256 frequently returns an empty
// candidate with finishReason=MAX_TOKENS. 1024 keeps cost trivial
// (sub-cent at preview prices) while reliably yielding a "pong".
const PING_TIMEOUT_MS = 30_000;
const PING_MAX_TOKENS = 1024;

function buildProvider(req: LlmTestRequest): LlmProvider {
  switch (req.provider) {
    case "anthropic": {
      const opts: AnthropicProviderOpts = {
        apiKey: req.apiKey ?? "",
        model: req.model ?? "claude-3-5-haiku-latest",
        baseUrl: req.baseUrl,
        timeoutMs: PING_TIMEOUT_MS,
      };
      return createAnthropicProvider(opts);
    }
    case "openai": {
      const opts: OpenAiProviderOpts = {
        apiKey: req.apiKey ?? "",
        model: req.model ?? "gpt-4o-mini",
        baseUrl: req.baseUrl,
        timeoutMs: PING_TIMEOUT_MS,
      };
      return createOpenAiProvider(opts);
    }
    case "vertex": {
      if (req.flavor === "gemini") {
        return createVertexGeminiProvider({
          projectId: req.projectId ?? "",
          location: req.location ?? "us-east5",
          model: req.model ?? "gemini-2.5-flash",
          timeoutMs: PING_TIMEOUT_MS,
          maxTokens: PING_MAX_TOKENS,
          keyFile: req.keyFile,
        });
      }
      return createVertexAnthropicProvider({
        projectId: req.projectId ?? "",
        location: req.location ?? "us-east5",
        model: req.model ?? "claude-opus-4-5@20250514",
        timeoutMs: PING_TIMEOUT_MS,
        maxTokens: PING_MAX_TOKENS,
        keyFile: req.keyFile,
      });
    }
  }
}

export async function runLlmTest(req: LlmTestRequest): Promise<LlmTestResponse> {
  const t0 = Date.now();
  let provider: LlmProvider;
  try {
    provider = buildProvider(req);
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      provider: req.provider,
      model: req.model ?? "",
      errorCode: "build_failed",
      errorMessage: (err as Error).message,
    };
  }
  try {
    const out = await provider.complete(PING_PROMPT);
    return {
      ok: true,
      latencyMs: Date.now() - t0,
      provider: req.provider,
      model: provider.modelId ?? req.model ?? "",
      usdCost: out.usdCost,
      sample: (out.text ?? "").slice(0, 80),
    };
  } catch (err) {
    const msg = (err as Error).message;
    // Try to surface HTTP status when available — adapters embed it as
    // "openai 401: ...", "anthropic 429: ...", "vertex 403: ...".
    const m = /^(openai|anthropic|vertex)\s+(\d{3})/.exec(msg);
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      provider: req.provider,
      model: req.model ?? "",
      errorCode: m ? m[2] : "request_failed",
      errorMessage: msg.slice(0, 240),
    };
  }
}
