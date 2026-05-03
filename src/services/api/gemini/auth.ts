/**
 * Gemini-on-Vertex auth helper.
 *
 * Mirrors the Vertex (Anthropic-on-Vertex) auth flow in
 * `services/api/client.ts` so users get the same Application Default
 * Credentials experience for Gemini that they already have for Claude:
 *   - GOOGLE_APPLICATION_CREDENTIALS  → service-account JSON
 *   - gcloud auth application-default login → user ADC at standard path
 *   - Workload Identity / GCE metadata server (running on GCP)
 *
 * Project + region resolution priority:
 *   1. Explicit env vars (CLAUDE_CODE_GEMINI_PROJECT_ID / _REGION)
 *   2. Standard Google env vars (GOOGLE_CLOUD_PROJECT / _LOCATION)
 *   3. gcloud config / ADC project
 *
 * Region defaults to "global" because Gemini preview models
 * (gemini-3-pro-preview, gemini-3.1-pro-preview, etc.) only ship there.
 */

import { isEnvTruthy } from '../../../utils/envUtils.js'

// google-auth-library has no shipped types in this workspace (the dev tree
// stubs the package). client.ts gets away with `import type` because of
// declaration merging from the Vertex SDK; we declare a minimal local type
// so this module stands on its own.
type GoogleAuth = {
  getProjectId(): Promise<string>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getAccessToken?: () => Promise<string | null | undefined>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getClient(): Promise<any>
}

const VERTEX_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

let cachedAuth: GoogleAuth | null = null

export function resetGeminiAuthCache(): void {
  cachedAuth = null
}

/** Lazily construct a cached GoogleAuth client.  */
export async function getGeminiGoogleAuth(): Promise<GoogleAuth> {
  if (cachedAuth) return cachedAuth

  // Match client.ts:228 pattern — esbuild only resolves the named export
  // correctly when it's destructured at the import-await expression itself.
  // The fallback chain we used before (`mod.GoogleAuth ?? mod.default?.GoogleAuth`)
  // produces "GoogleAuth is not a constructor" in the bundled output.
  const { GoogleAuth } = await import('google-auth-library')

  // Match the Vertex client's logic for picking up project from env.
  const hasProjectEnvVar =
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.gcloud_project ||
    process.env.google_cloud_project ||
    process.env.CLAUDE_CODE_GEMINI_PROJECT_ID

  const hasKeyFile =
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    process.env.google_application_credentials

  // Only set projectId as a last resort to avoid the 12s metadata-server
  // timeout when nothing is configured.
  const fallbackProjectId =
    process.env.CLAUDE_CODE_GEMINI_PROJECT_ID ||
    process.env.ANTHROPIC_VERTEX_PROJECT_ID ||
    undefined

  cachedAuth = new GoogleAuth({
    scopes: [VERTEX_SCOPE],
    ...(hasProjectEnvVar || hasKeyFile
      ? {}
      : { projectId: fallbackProjectId }),
  }) as GoogleAuth

  return cachedAuth
}

/** Ordered project-id resolution.  */
export async function resolveGeminiProjectId(): Promise<string> {
  // 1. Explicit overrides win.
  const explicit =
    process.env.CLAUDE_CODE_GEMINI_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCLOUD_PROJECT
  if (explicit) return explicit

  // 2. Otherwise ask GoogleAuth to discover it (ADC / gcloud / metadata).
  try {
    const auth = await getGeminiGoogleAuth()
    const projectId = await auth.getProjectId()
    if (projectId) return projectId
  } catch {
    /* fall through */
  }

  throw new Error(
    'Gemini provider: no project id found. Set CLAUDE_CODE_GEMINI_PROJECT_ID or GOOGLE_CLOUD_PROJECT, ' +
      'or run `gcloud auth application-default login` with a project configured.',
  )
}

/**
 * Region resolution.
 *
 * Defaults to "global" because preview models (gemini-3-pro-preview,
 * gemini-3.1-pro-preview, etc.) are only available there. Override with
 * CLAUDE_CODE_GEMINI_REGION or GOOGLE_CLOUD_LOCATION when using a GA model
 * pinned to a regional endpoint (e.g. "us-central1").
 */
export function resolveGeminiRegion(): string {
  return (
    process.env.CLAUDE_CODE_GEMINI_REGION ||
    process.env.GOOGLE_CLOUD_LOCATION ||
    'global'
  )
}

/** Vertex AI host for a given region. The "global" endpoint is unregionalized. */
export function vertexHostForRegion(region: string): string {
  return region === 'global'
    ? 'aiplatform.googleapis.com'
    : `${region}-aiplatform.googleapis.com`
}

/**
 * Build the streaming endpoint URL for `:streamGenerateContent`.
 * `?alt=sse` enables Server-Sent Events framing (one event per line).
 */
export function buildStreamUrl(
  projectId: string,
  region: string,
  model: string,
): string {
  const host = vertexHostForRegion(region)
  return (
    `https://${host}/v1/projects/${encodeURIComponent(projectId)}` +
    `/locations/${encodeURIComponent(region)}` +
    `/publishers/google/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
  )
}

/**
 * Build the non-streaming endpoint URL for `:generateContent`.
 */
export function buildGenerateUrl(
  projectId: string,
  region: string,
  model: string,
): string {
  const host = vertexHostForRegion(region)
  return (
    `https://${host}/v1/projects/${encodeURIComponent(projectId)}` +
    `/locations/${encodeURIComponent(region)}` +
    `/publishers/google/models/${encodeURIComponent(model)}:generateContent`
  )
}

/** Returns true when CLAUDE_CODE_USE_GEMINI is set to a truthy value.  */
export function isGeminiEnabled(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_USE_GEMINI)
}
