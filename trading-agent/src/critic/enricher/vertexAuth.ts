/**
 * Shared GCP Vertex AI auth helper.
 *
 * Both `llmVertex.ts` (Anthropic-on-Vertex) and `llmGemini.ts`
 * (Gemini-on-Vertex) hit `*.aiplatform.googleapis.com` with the same
 * `cloud-platform` OAuth scope, so they share `GoogleAuth` clients
 * cached at module scope.
 *
 * Cache is keyed by:
 *   - "adc"         — Application Default Credentials (env var
 *                     GOOGLE_APPLICATION_CREDENTIALS, gcloud login,
 *                     metadata server, etc.)
 *   - "<keyFile>"   — explicit service-account JSON path passed in.
 *
 * Operators using the dashboard can paste a path into
 * GOOGLE_APPLICATION_CREDENTIALS on the Config tab; that value is
 * forwarded into the provider builder, which forwards it here, so the
 * worker doesn't need a process-wide env var or a restart.
 *
 * `google-auth-library` is dynamically imported so projects that never
 * use the Vertex path don't pay its import cost.
 */
import { existsSync } from "node:fs";

const VERTEX_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

export type GoogleAuthLike = {
  getAccessToken(): Promise<string | null | undefined>;
};

const _clients: Map<string, GoogleAuthLike> = new Map();
let _authImportError: string | null = null;

export async function getGoogleAuth(keyFile?: string): Promise<GoogleAuthLike> {
  const cacheKey = keyFile && keyFile.trim() ? keyFile.trim() : "adc";
  const cached = _clients.get(cacheKey);
  if (cached) return cached;
  if (_authImportError) throw new Error(_authImportError);
  if (cacheKey !== "adc" && !existsSync(cacheKey)) {
    throw new Error(
      "vertex auth: GOOGLE_APPLICATION_CREDENTIALS path does not exist: " + cacheKey,
    );
  }
  try {
    const mod = (await import("google-auth-library")) as {
      GoogleAuth: new (opts: { scopes: string[]; keyFile?: string }) => GoogleAuthLike;
    };
    const opts: { scopes: string[]; keyFile?: string } = { scopes: [VERTEX_SCOPE] };
    if (cacheKey !== "adc") opts.keyFile = cacheKey;
    const client = new mod.GoogleAuth(opts);
    _clients.set(cacheKey, client);
    return client;
  } catch (err) {
    _authImportError =
      "google-auth-library not installed — `npm i google-auth-library` " +
      "to use the Vertex provider. (" + (err as Error).message + ")";
    throw new Error(_authImportError);
  }
}

/** Reset the cached auth clients — tests only. */
export function _resetVertexAuthClient(): void {
  _clients.clear();
  _authImportError = null;
}

/** Tiny helper so adapter modules don't each reinvent abort wiring. */
export function withTimeout(timeoutMs: number | undefined): { signal?: AbortSignal; cancel: () => void } {
  if (!timeoutMs || timeoutMs <= 0) return { cancel: () => {} };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  return { signal: ac.signal, cancel: () => clearTimeout(t) };
}
