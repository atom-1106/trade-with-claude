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
  /** T10 (2026-05-20) — comma-separated list of IST hours (0-23) to
   *  skip ticking. Empty string disables the mask. Day-3 review showed
   *  12-13 IST and 16-17 IST as net-losing low-vol windows (avg ~-1.0R)
   *  while 21-22 IST printed +1.6-2.0R. Default empty (no mask) — opt
   *  in per deployment via env. Example: SKIP_HOURS_IST="12,13". */
  SKIP_HOURS_IST: z.string().default(""),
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
  /** Verbose notifier mode: send every armed/mutated/expired event with
   *  a Changed-fields diff + Active Watchlist snapshot to Telegram,
   *  ignoring WEBHOOK_MIN_GRADE. Default false (preserves quiet behaviour).
   *  Only affects the Telegram transport; webhook/discord remain plain. */
  NOTIFY_VERBOSE: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1" || v === "yes"),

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

  /** Phase 0 / Stage 0.4b (2026-05-17) — setup-creation interface flag.
   *  - `envelope` (default): legacy path. The agent returns `armedSetups[]`
   *    / `setupMutations[]` in its JSON envelope; the worker calls
   *    `persistArmedSetups` + `applySetupMutations` to gate + persist.
   *  - `tools`: the agent calls `M8_ProposeSetup` / `M9_MutateSetup`
   *    directly during the tick. The worker skips the envelope-apply
   *    blocks (the tool handlers already wrote the rows mid-turn).
   *  Flip env to revert in lockstep with the prompt selection (v2 vs v3).
   */
  AGENT_SETUP_INTERFACE: z.enum(["envelope", "tools"]).default("envelope"),

  /** Phase 0 / Stage 0.4e (2026-05-17) — per-symbol override for tools-mode
   *  shadow-run. Comma-separated list of symbols that always use the tools
   *  interface regardless of the global `AGENT_SETUP_INTERFACE` flag.
   *
   *  Format: free-form (`EUR/USD,USD/JPY` or `EUR_USD,USD_JPY` — both
   *  accepted). Matching is case-insensitive and ignores '/' / '_' so the
   *  feed-side and DB-side symbol shapes both work.
   *
   *  Use case: keep production on `envelope` while running one symbol on
   *  `tools` for a session, then compare side-by-side metrics
   *  (agentMeta.setupInterface) before flipping the default.
   *
   *  Resolver: see `resolveSetupInterface(cfg, symbol)`. */
  AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS: z.string().default(""),

  /** Minimum acceptable planned Risk:Reward (R) for any new setup to be armed.
   *  Setups whose `riskRewardR < MIN_RR` are rejected at persistence time
   *  with reason `rr_below_threshold`.
   *
   *  History:
   *  - 2026-05-17: lowered 2.0 → 1.5 per 280-setup backtest (the [1.5, 2.0)
   *    band was the only loss-making bucket; sub-1.5 was the most profitable
   *    cohort historically).
   *  - 2026-05-19: reverted 1.5 → 2.0 per tools-mode day-1 live review (52
   *    setups, win 41.7%, mean RR drifted from envelope baseline 1.98 to
   *    1.79, expectancy collapsed). User directive: keep RR floor at 2.0;
   *    treat the backtest finding as superseded by live evidence.
   *
   *  R3 auto-stretch_tp / R4 auto-deepen_entry / R8 size-scale still try
   *  to lift sub-floor proposals up before rejection fires.
   *
   *  The deterministic verdict pipeline still gates at >= 2.0 in step11;
   *  only the LLM-agent (atlas) path uses this configurable floor. */
  MIN_RR: z.coerce.number().positive().default(2.0),

  /** Daily-review opt-in (2026-05-15, softened 2026-05-16): when ON,
   *  reject any armedSetup whose `uncertaintyFlags` includes "htf_ambiguous".
   *  Default OFF — the agent now sees its own historical performance with
   *  this flag via `bundle.selfHistory.recurringMistakes` and is expected
   *  to self-filter. Enable only as an emergency hard stop. */
  BLOCK_HTF_AMBIGUOUS: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(false),

  /** Daily-review opt-in (2026-05-15, softened 2026-05-16): when ON,
   *  reject **long** armedSetups whose `uncertaintyFlags` includes
   *  "trend_maturity_late". Default OFF — agent self-filters via
   *  `bundle.selfHistory.recurringMistakes`. Hard stop only. */
  BLOCK_TREND_MATURITY_LATE_LONGS: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(false),

  /** E2 Symbol circuit breaker (Phase 6, 2026-05-17): when ≥ N `sl_hit`
   *  outcomes occur on a symbol within the trailing window, refuse to arm
   *  new setups on that symbol until older losses fall out of the window.
   *  Set CIRCUIT_BREAKER_LOSSES=0 to disable entirely. Defaults derived
   *  from session-tilt backtest data (2 losses / 2h ≈ 8% of session-day
   *  symbol-days, captures the worst R-drawdown clusters). */
  CIRCUIT_BREAKER_LOSSES: z.coerce.number().int().min(0).default(2),
  CIRCUIT_BREAKER_WINDOW_HOURS: z.coerce.number().positive().default(2),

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
   *  worker falls back to deterministic verdict for the rest of the UTC day.
   *
   *  Raised 2026-05-17 from 25 → 75 as part of Phase 0 Stage 0.2 (tool-based
   *  setup creation). The tools-mode rollout (Stage 0.4) expects the LLM to
   *  call M4_ProposeSetup / M5_MutateSetup mid-tick, which inflates average
   *  turns and tool counts (today: 1 turn / 0 tools / $0.18 per tick across
   *  118 samples ⇒ ~$21/day on a 3-symbol watchlist; cap of 25 already came
   *  within 15 % at peak). Headroom to 75 absorbs the increased turn budget
   *  without breaching the breaker; revisit once steady-state spend
   *  stabilises in tools-mode. */
  CLAUDE_CODE_DAILY_USD_CAP: z.coerce.number().nonnegative().default(75),
  /** Max model turns per tick (passed to Claude Code as --max-turns).
   *
   *  Raised 2026-05-17 from 8 → 15. Today's envelope-mode telemetry shows
   *  100 % of ticks complete in a single turn — but tools-mode (Stage 0.4)
   *  expects iterative gate-feedback loops: propose → reject with
   *  context → mutate → propose again. 15 gives the model room for ~3
   *  full propose/mutate cycles per setup attempt before hitting the cap. */
  CLAUDE_CODE_TURN_CAP: z.coerce.number().int().positive().default(15),
  /** Per-tick wall-clock timeout in ms for the Claude Code CLI invocation. */
  CLAUDE_CODE_TIMEOUT_MS: z.coerce.number().int().positive().default(480_000),
  /** T4 (2026-05-19) — issue one disposable warm-up call to the LLM at
   *  worker boot to populate the Vertex / Gemini implicit prompt cache
   *  before the first real tick fires. Tools-mode day-1 review showed
   *  hourly cache reads drop to 0 every worker restart (3 restarts/day
   *  observed) costing ~$5–10 inflated spend on the next ~30 ticks per
   *  cold-start. The warm-up sends the same system prompt with a tiny
   *  user message "ok" so the system-prompt prefix lands in the cache.
   *  Default ON; auto-skips when AGENT_MODE !== "claude_code". */
  CLAUDE_CODE_CACHE_WARMUP: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(v.trim())))
    .default(true),
  /** Hard cost cap (USD) for a single warm-up call. If the call returns
   *  total_cost_usd above this, future boots log a warning (but do not
   *  auto-disable). Default $0.15 — observed preview-Gemini warm-up with
   *  the v3.0 system prompt (~40 KB) runs ~$0.09–0.10. Tighten only if
   *  switching to a cheaper model. */
  CLAUDE_CODE_CACHE_WARMUP_MAX_USD: z.coerce.number().nonnegative().default(0.15),
  /** Wall-clock timeout for the warm-up call (ms). Kept tight so a stuck
   *  warm-up never blocks the first tick beyond this window. */
  CLAUDE_CODE_CACHE_WARMUP_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /** T9 (2026-05-20) — periodic cache keep-alive interval in ms. After the
   *  initial boot warm-up, run another no-op warmupCache() every N ms to
   *  keep the Vertex implicit cache hot between low-traffic intervals.
   *  Day-3 review showed cache hit rate ≈8% (avg 4 210 cache_read /
   *  51 992 prompt tokens) — eviction happens within the 5-min idle gap
   *  between ticks. 180 000 ms (3 min) keeps the prefix warm without
   *  doubling spend. Set to 0 to disable (boot warm-up still runs). */
  CLAUDE_CODE_CACHE_KEEPALIVE_MS: z.coerce.number().int().nonnegative().default(180_000),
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
  /** Per-call timeout when the critic queries the sidecar. The critic
   *  must degrade gracefully rather than block a finding, but 2.5s was
   *  far too aggressive — vector search + LLM rerank routinely take
   *  10-15s on a cold projector (FalkorDB query + Gemini embedding +
   *  Gemini rerank). 15s gives healthy responses room to land while
   *  still failing fast on a genuinely hung sidecar. */
  GRAPHITI_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  /** Hard daily USD cap for Graphiti's own LLM extraction (free-text fields).
   *  Enforced inside the Python sidecar; mirrored here so dashboard surfaces it. */
  LLM_GRAPHITI_DAILY_USD_CAP: z.coerce.number().nonnegative().default(5),
  /** FalkorDB connection URL. Defaults to the same Redis instance — FalkorDB
   *  is a Redis module and uses the same wire protocol. */
  FALKORDB_URL: z.string().default("redis://localhost:6379"),
  /** FalkorDB graph name used by the projector. */
  FALKORDB_GRAPH: z.string().default("atlas_lineage"),
  /** Provider used by the projector for Gemini calls. "gemini_api" uses
   *  GOOGLE_API_KEY; "vertex" uses ADC + GOOGLE_CLOUD_PROJECT/LOCATION. */
  GRAPHITI_LLM_PROVIDER: z.enum(["gemini_api", "vertex"]).default("gemini_api"),
  /** Gemini model name used by the projector for entity/edge extraction. */
  GRAPHITI_LLM_MODEL: z.string().default("gemini-2.5-flash"),
  /** Embedding model used by the projector. */
  GRAPHITI_EMBEDDING_MODEL: z.string().default("text-embedding-004"),
  /** Reranker (cross-encoder) model used by the projector. */
  GRAPHITI_RERANKER_MODEL: z.string().default("gemini-2.5-flash-lite"),
  /** GCP project for Vertex AI when GRAPHITI_LLM_PROVIDER=vertex. */
  GOOGLE_CLOUD_PROJECT: z.string().optional(),
  /** GCP region for Vertex AI. */
  GOOGLE_CLOUD_LOCATION: z.string().default("us-central1"),
  /** Host directory holding gcloud ADC creds (bind-mounted into the projector
   *  container at /gcp). Linux/macOS: ~/.config/gcloud   Windows: %APPDATA%/gcloud */
  GCLOUD_ADC_DIR: z.string().optional(),

  // MT5 broker sidecar (standalone — not yet wired into propose/outcome flow).
  /** Base URL of the MT5 broker FastAPI sidecar. Empty disables the integration. */
  MT5_BROKER_URL: z.string().url().default("http://127.0.0.1:8770"),
  /** HTTP timeout for broker calls. */
  MT5_BROKER_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  /** Magic number stamped on every order. Per-env: 420691=prod, 420692=demo,
   *  420693=integration-test. Reconciliation filters by this magic. */
  MT5_BROKER_MAGIC: z.coerce.number().int().nonnegative().default(420692),

  /** Master toggle: when true, armed setups place/modify/cancel on MT5. */
  MT5_LIVE_EXECUTION_ENABLED: z
    .union([z.boolean(), z.string()])
    .transform((v) => (typeof v === "boolean" ? v : /^(1|true|yes|on)$/i.test(String(v).trim())))
    .default(false),
  /** SL$ risk budget per trade → passed to sizeOrder(). */
  MT5_RISK_USD: z.coerce.number().positive().default(25),
  /** Optional per-symbol risk override JSON, e.g. {"BTC/USD":15,"XAU/USD":15}. */
  MT5_RISK_USD_BY_SYMBOL_JSON: z.string().default('{"BTC/USD":15,"XAU/USD":15}'),
  /** Max session loss (USD) while toggle ON; auto-OFF when breached. */
  MT5_SESSION_LOSS_CAP_USD: z.coerce.number().positive().default(100),
  /** Fail closed if |drift| exceeds this many pips at place/modify. */
  MT5_MAX_DRIFT_PIPS: z.coerce.number().positive().default(8),
  /** Reject drift if TwelveData ref candle is older than this (ms). */
  MT5_ATLAS_REF_MAX_AGE_MS: z.coerce.number().int().positive().default(120_000),
  /** Comma-separated Atlas timeframes for feed-offset drift (same-bar MT5 vs TwelveData). */
  MT5_DRIFT_TIMEFRAMES: z.string().default("5min,15min,1h"),
  /** Max age (ms) for Redis tool_gate_shape before M8/M9 falls back to MT5 tick spot. */
  MT5_TOOL_GATE_SHAPE_MAX_AGE_MS: z.coerce.number().int().positive().default(300_000),
  /** JSON map Atlas symbol → broker symbol. */
  MT5_SYMBOL_ALIAS_JSON: z.string().default(
    '{"EUR/USD":"EURUSD","GBP/USD":"GBPUSD","USD/JPY":"USDJPY","GBP/JPY":"GBPJPY","AUD/USD":"AUDUSD","USD/CAD":"USDCAD","USD/CHF":"USDCHF","NZD/USD":"NZDUSD","BTC/USD":"BTCUSD","XAU/USD":"XAUUSD"}',
  ),

  // Misc
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  NODE_ENV: z.string().default("development"),
});

export type Config = z.infer<typeof Schema> & { symbolList: string[]; skipHoursIstSet: Set<number> };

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
    skipHoursIstSet: new Set(
      parsed.SKIP_HOURS_IST
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n >= 0 && n <= 23),
    ),
  };
  cachedAt = now;
  return cached;
}

/** Reset cache — tests only. */
export function _resetConfig(): void {
  cached = null;
  cachedAt = 0;
}

/** Phase 0 / Stage 0.4e (2026-05-17) — per-symbol setup-interface resolver.
 *
 *  Returns the effective interface for one symbol:
 *  - "tools" when the symbol is in `AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS`
 *    (case-insensitive; '/' and '_' are stripped for matching so the
 *    feed-side `EUR/USD` and DB-side `EUR_USD` shapes both work).
 *  - Otherwise the global `cfg.AGENT_SETUP_INTERFACE`.
 *
 *  Single source of truth for tick.ts + claudeCodeRunner.ts. Empty / blank
 *  override list short-circuits to the global flag. */
export function resolveSetupInterface(
  cfg: Pick<Config, "AGENT_SETUP_INTERFACE" | "AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS">,
  symbol: string,
): "envelope" | "tools" {
  const raw = cfg.AGENT_SETUP_INTERFACE_TOOLS_SYMBOLS;
  if (!raw || raw.trim() === "") return cfg.AGENT_SETUP_INTERFACE;
  const norm = (s: string) => s.replace(/[/_-]/g, "").toLowerCase();
  const target = norm(symbol);
  if (!target) return cfg.AGENT_SETUP_INTERFACE;
  const overrides = raw.split(",").map((s) => norm(s.trim())).filter(Boolean);
  return overrides.includes(target) ? "tools" : cfg.AGENT_SETUP_INTERFACE;
}
