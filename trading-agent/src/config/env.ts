/**
 * Centralised env loader.
 * Validated once at process start; the rest of the codebase imports `config`.
 *
 * Hot-reload: the cache is invalidated every `OVERLAY_TTL_MS` so values
 * written to the `app_config` table by the dashboard propagate without a
 * process restart. Subsystems that read `loadConfig()` per-tick (cost caps,
 * scheduler interval, feature flags) automatically pick up new values.
 * Subsystems that capture config at boot (DB pool, LLM client construction)
 * are unaffected and still require a restart — that's intentional.
 *
 * The DB snapshot is hydrated by `startConfigWatcher()` (src/config/dbStore.ts)
 * which is called from every entrypoint right after the DB pool is opened.
 * Until the first hydration completes we fall back to the legacy overlay
 * file (if it still exists) and then to process.env, so boot is robust
 * even if the DB is briefly unreachable.
 */
import { z } from "zod";
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { getOverlaySync } from "./dbStore.js";

const Schema = z.object({
  // Infra
  TIMESCALE_URL: z.string().url().default("postgres://trading:trading@localhost:5432/trading"),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),

  // Upstream data
  TWELVEDATA_API_KEY: z.string().min(1, "TWELVEDATA_API_KEY required"),
  TWELVEDATA_BASE_URL: z.string().url().default("https://api.twelvedata.com"),
  TWELVEDATA_RATE_PER_MIN: z.coerce.number().int().positive().default(8),

  // Watchlist + profile
  SYMBOLS: z.string().default("EUR/USD"), // comma-separated
  PROFILE: z.string().default("intraday_15min"),

  // Loop
  TICK_INTERVAL_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
  MAX_CONCURRENCY: z.coerce.number().int().positive().default(3),
  BACKFILL_DAYS: z.coerce.number().int().positive().default(30),
  /** Optional per-timeframe override for BACKFILL_DAYS, as a JSON map.
   *  Keys are Timeframe strings, values are positive integers (days).
   *  Example: '{"1min":7,"5min":30,"15min":120,"1h":365,"4h":1095,"1day":1825}'
   *  Any TF not present falls back to BACKFILL_DAYS. */
  BACKFILL_DAYS_BY_TF: z.string().default(""),

  // Notifications
  WEBHOOK_URL: z.string().url().optional(),
  WEBHOOK_MIN_GRADE: z.enum(["A+", "A", "B", "C"]).default("A"),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  DISCORD_WEBHOOK_URL: z.string().url().optional(),

  // Vertex / GCP shared credentials (used by the Critic enricher and the
  // post-mortem worker when their provider = vertex).
  /** GCP project id for Vertex. */
  VERTEX_PROJECT_ID: z.string().optional(),
  /** Vertex region pin. `us-east5` has the highest availability and is the
   *  most stable; override only for residency or capacity. */
  VERTEX_LOCATION: z.string().default("us-east5"),
  /** Optional path to a GCP service-account JSON key file. When set, the
   *  Vertex auth client uses this file instead of Application Default
   *  Credentials (gcloud login / metadata server). Standard env var name
   *  google-auth-library reads natively, exposed here so operators can set
   *  it from the dashboard without restarting/exporting. */
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),

  // Agent mode (claude_code is the only supported runtime)
  /** Mode switch. `disabled` = deterministic verdict only, no agent run;
   *  `claude_code` = Claude Code CLI headless invocation via MCP. */
  AGENT_MODE: z.enum(["disabled", "claude_code"]).default("disabled"),

  // Claude Code agent (claude_code mode)
  /** Path to the `claude` CLI binary or script. Defaults to "./dist/cli.mjs"
   *  which is resolved relative to the repo root and points at the locally-built
   *  CLI from this repo (which embeds the Gemini-on-Vertex auth bypass). For
   *  `.mjs/.cjs/.js` paths the runner spawns `node <script>` directly to get
   *  clean argv. Set to plain "claude" to use the system-installed npm binary
   *  instead (which requires an Anthropic /login even when routing to Vertex). */
  CLAUDE_CODE_CLI_PATH: z.string().default("./dist/cli.mjs"),
  /** Absolute path to the MCP config JSON for Claude Code.
   *  Defaults to empty — runner falls back to .mcp.json at the repo root. */
  CLAUDE_CODE_MCP_CONFIG: z.string().default(""),
  /** Claude model id for claude_code mode (e.g. claude-opus-4-6 for Anthropic-on-Vertex,
   *  or any Gemini model id like "gemini-3.1-pro-preview" when CLAUDE_CODE_USE_GEMINI=1). */
  CLAUDE_CODE_MODEL: z.string().default("gemini-3.1-pro-preview"),
  /** Hard daily USD spend cap for the Claude Code agent. Above this the
   *  worker falls back to deterministic verdict for the rest of the UTC day. */
  CLAUDE_CODE_DAILY_USD_CAP: z.coerce.number().nonnegative().default(25),
  /** Max model turns per tick (passed to Claude Code as --max-turns). */
  CLAUDE_CODE_TURN_CAP: z.coerce.number().int().positive().default(8),
  /** Per-tick wall-clock timeout in ms for the Claude Code CLI invocation. */
  CLAUDE_CODE_TIMEOUT_MS: z.coerce.number().int().positive().default(480_000),
  /** Vertex region for Claude Code (must be a real region — Claude is NOT
   *  available in `global`). us-east5 has highest Claude availability. This is
   *  separate from VERTEX_LOCATION which Gemini critic/postmortem use. */
  CLAUDE_CODE_VERTEX_REGION: z.string().default("us-east5"),

  // ── Gemini-on-Vertex provider for the Claude Code CLI ─────────────
  /** When true, route the Claude Code CLI through Gemini-on-Vertex instead
   *  of Anthropic-on-Vertex. Sets CLAUDE_CODE_USE_GEMINI=1 in the spawned
   *  child env and uses CLAUDE_CODE_GEMINI_PROJECT_ID / _REGION / _MODEL. */
  CLAUDE_CODE_USE_GEMINI: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(true),
  /** GCP project id for Gemini-on-Vertex (defaults to VERTEX_PROJECT_ID when unset). */
  CLAUDE_CODE_GEMINI_PROJECT_ID: z.string().default(""),
  /** Vertex region for Gemini-on-Vertex. Use "global" for preview models
   *  (gemini-3-pro-preview / gemini-3.1-pro-preview only ship there). */
  CLAUDE_CODE_GEMINI_REGION: z.string().default("global"),
  /** When true, every Claude Code invocation pops up a separate Windows
   *  console that live-tails the agent's stream-json events (text, tool
   *  calls, tool results, costs) so you can watch each step in real time.
   *  No effect on Linux/macOS. Stream-json is parsed for the final result
   *  regardless of this flag — it's purely a visibility toggle. */
  CLAUDE_CODE_DEBUG_WINDOW: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(false),
  /** Absolute or repo-relative path to the directory where ad-hoc scripts
   *  generated by the agent (via Write or Bash) are stored. The runner sets
   *  this as the spawned CLI's working directory and creates a per-tick
   *  subfolder inside it (`<symbol>-<runId>/`). Defaults to `agent-scripts/`
   *  at the repo root. Empty string falls back to the default. */
  CLAUDE_CODE_SCRIPTS_DIR: z.string().default(""),

  // Post-mortem worker (Phase 2.5b — retrospective LLM pass)
  /** Master switch. When false, the worker skips its post-mortem batch each tick. */
  LLM_POSTMORTEM_ENABLED: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(true),
  /** Gemini model id used by the post-mortem worker. */
  LLM_POSTMORTEM_MODEL: z.string().default("gemini-2.5-flash"),
  /** Hard daily USD cap for post-mortem LLM calls. Default $5/day. */
  LLM_POSTMORTEM_DAILY_USD_CAP: z.coerce.number().nonnegative().default(5),
  /** Per-call timeout in ms. */
  LLM_POSTMORTEM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /** Max post-mortems per tick (rate-limit + protect daily cap). */
  LLM_POSTMORTEM_BATCH_LIMIT: z.coerce.number().int().positive().default(3),

  // Graphiti projection (Phase 2.5c — temporal knowledge graph sidecar)
  /** Master switch. When false, the lineage helper skips XADD to the projector
   *  stream; the Python sidecar simply has nothing to consume. Pub/sub is
   *  unaffected (dashboard live view still works). */
  GRAPHITI_ENABLED: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(false),
  /** Redis stream key the Python projector consumes. */
  GRAPHITI_STREAM_KEY: z.string().default("stream:setup_lineage"),
  /** Cap stream length so a stalled projector can't fill Redis. ~XADD MAXLEN. */
  GRAPHITI_STREAM_MAXLEN: z.coerce.number().int().positive().default(50_000),
  /** Project `revalidated_unchanged` events too? Off by default (cost). */
  GRAPHITI_PROJECT_REVALIDATIONS: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(false),
  /** Sidecar HTTP base URL (search + health endpoints). */
  GRAPHITI_PROJECTOR_URL: z.string().url().default("http://localhost:8765"),
  /** Per-call timeout when the critic queries the sidecar. Short — the critic
   *  must degrade gracefully rather than block a finding. */
  GRAPHITI_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(2500),
  /** Hard daily USD cap for Graphiti's own LLM extraction (free-text fields).
   *  Enforced inside the Python sidecar; mirrored here so dashboard surfaces it. */
  LLM_GRAPHITI_DAILY_USD_CAP: z.coerce.number().nonnegative().default(5),
  /** FalkorDB connection URL. Defaults to the same Redis instance — FalkorDB
   *  is a Redis module and uses the same wire protocol. */
  FALKORDB_URL: z.string().default("redis://localhost:6379"),
  /** FalkorDB graph name used by the projector. */
  FALKORDB_GRAPH: z.string().default("atlas_lineage"),

  // Misc
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  NODE_ENV: z.string().default("development"),
});

export type Config = z.infer<typeof Schema> & { symbolList: string[] };

let cached: Config | null = null;
let cachedAt = 0;
/** How long the cached config is reused before re-reading the overlay file.
 *  2s is fast enough that "Save in UI → next tick sees it" feels instant,
 *  while still avoiding a disk read on every hot-path call. */
const OVERLAY_TTL_MS = 2000;
const OVERLAY_FILENAME = ".config-overlay.json";

function readOverlay(): Record<string, string> {
  // Test isolation: vitest sets BOTH NODE_ENV=test AND VITEST=true. We
  // require BOTH so that an accidentally-leaked `NODE_ENV=test` in a dev
  // shell (e.g. from a smoke-test session) doesn't silently bypass the
  // dashboard overlay and quietly fall back to .env defaults — that bug
  // wasted hours when SYMBOLS=BTC/USD wasn't being picked up.
  if (process.env.NODE_ENV === "test" && process.env.VITEST === "true") return {};

  // Primary: in-memory snapshot of the `app_config` table, kept fresh by
  // dbStore.startConfigWatcher(). Empty before first hydration.
  const fromDb = getOverlaySync();
  if (Object.keys(fromDb).length > 0) return fromDb;

  // Fallback during the brief boot window (or when the DB is down): the
  // legacy overlay file. Only used if it still exists — the bootstrap
  // importer renames it to `.config-overlay.json.imported-<ts>` after a
  // successful import, so this branch silently disappears once migrated.
  try {
    const p = resolvePath(process.cwd(), OVERLAY_FILENAME);
    if (!existsSync(p)) return {};
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v !== "") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const now = Date.now();
  if (cached && now - cachedAt < OVERLAY_TTL_MS) return cached;
  // Overlay is the source of truth for UI-edited values; env is the
  // bootstrap default. Match the dashboard's resolution order:
  // overlay > env > schema default. Spread env first so overlay wins on
  // collision.
  const overlay = readOverlay();
  const merged: NodeJS.ProcessEnv = { ...env, ...overlay };
  const parsed = Schema.parse(merged);
  cached = {
    ...parsed,
    symbolList: parsed.SYMBOLS.split(",").map((s) => s.trim()).filter(Boolean),
  };
  cachedAt = now;
  return cached;
}

/** Reset cache — tests only. */
export function _resetConfig(): void {
  cached = null;
  cachedAt = 0;
}
