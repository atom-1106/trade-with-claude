/**
 * Critic worker configuration.
 *
 * Loaded once at process start. Reads CRITIC_* env vars and exposes typed
 * settings for every subsystem (WAL writer, store, layers, enricher, etc.).
 *
 * Design rules:
 *  - All filesystem paths are RESOLVED to absolute at load time so no
 *    subsystem accidentally writes relative to its own cwd.
 *  - All numeric envs are coerced + validated. Bad config = fail fast.
 *  - Critic uses an ISOLATED postgres database (`critic_db`). It NEVER
 *    touches the trading database. (H2)
 */
import { z } from "zod";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";

const Schema = z.object({
  // ── Storage isolation (H2) ───────────────────────────────────────────────
  /**
   * Postgres URL for `critic_db`. Default points at the same instance as
   * trading but a separate logical DB so a critic migration bug cannot
   * touch trading data.
   */
  CRITIC_DB_URL: z
    .string()
    .url()
    .default("postgres://trading:trading@localhost:5432/critic_db"),

  // ── WAL ──────────────────────────────────────────────────────────────────
  /** Root directory for WAL files + sqlite index. */
  CRITIC_WAL_DIR: z.string().default("./.critic/wal"),
  /** Bounded async queue size. Overflow → drop-oldest + alarm. (H8) */
  CRITIC_WAL_QUEUE_MAX: z.coerce.number().int().positive().default(10_000),
  /** Flush every N events OR every M ms, whichever first. */
  CRITIC_WAL_FLUSH_EVERY_N: z.coerce.number().int().positive().default(50),
  CRITIC_WAL_FLUSH_EVERY_MS: z.coerce.number().int().positive().default(2_000),

  // ── Snapshots (C4) ───────────────────────────────────────────────────────
  /** Always-on lightweight snapshot dir (every pipeline run, not just exec). */
  CRITIC_SNAPSHOT_DIR: z.string().default("./.critic/snapshots"),

  // ── Evidence bundles (P2) ────────────────────────────────────────────────
  CRITIC_EVIDENCE_DIR: z.string().default("./.critic/evidence"),
  /** Warn at this disk-usage fraction. 0..1. */
  CRITIC_DISK_WARN_FRAC: z.coerce.number().min(0).max(1).default(0.7),
  /** Auto-archive resolved findings older than N days. */
  CRITIC_EVIDENCE_ARCHIVE_DAYS: z.coerce.number().int().positive().default(7),

  // ── ts-morph cache (H7) ──────────────────────────────────────────────────
  CRITIC_INDEX_CACHE_DIR: z.string().default("./.critic/cache"),
  /** Path to the trading agent source (RO mount in docker). */
  CRITIC_SOURCE_ROOT: z.string().default("./src"),

  // ── LLM enricher ─────────────────────────────────────────────────────────
  /** Daily USD cap for DeepSeek enrichment. UI-configurable; this is the
   *  bootstrap default before the DB row exists. */
  CRITIC_LLM_DAILY_USD_CAP_DEFAULT: z.coerce.number().nonnegative().default(0.5),
  CRITIC_LLM_PROVIDER: z.enum(["openai", "anthropic", "vertex", "deepseek", "ollama", "disabled"]).default("disabled"),
  /** When CRITIC_LLM_PROVIDER=vertex, picks the Vertex model family.
   *  `anthropic` (default) = Claude on Vertex; `gemini` = Gemini on Vertex.
   *  Reuses VERTEX_PROJECT_ID + VERTEX_LOCATION from the reasoner schema. */
  CRITIC_VERTEX_FLAVOR: z.enum(["anthropic", "gemini"]).default("anthropic"),
  CRITIC_LLM_API_KEY: z.string().optional(),
  CRITIC_LLM_BASE_URL: z.string().url().optional(),
  CRITIC_LLM_MODEL: z.string().default("deepseek-reasoner"),

  // ── Layer C replay budget (H6) ───────────────────────────────────────────
  CRITIC_REPLAY_WALL_CLOCK_MAX_MS: z.coerce.number().int().positive().default(30 * 60_000),
  CRITIC_REPLAY_PARALLEL: z.coerce.number().int().positive().default(2),

  // ── Health endpoint (P4) ─────────────────────────────────────────────────
  CRITIC_HEALTH_PORT: z.coerce.number().int().positive().default(9100),

  // ── Misc ─────────────────────────────────────────────────────────────────
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  NODE_ENV: z.string().default("development"),
});

export type CriticConfig = Omit<z.infer<typeof Schema>,
  "CRITIC_WAL_DIR" | "CRITIC_SNAPSHOT_DIR" | "CRITIC_EVIDENCE_DIR" |
  "CRITIC_INDEX_CACHE_DIR" | "CRITIC_SOURCE_ROOT"
> & {
  /** Absolute paths (resolved + ensured). */
  walDir: string;
  snapshotDir: string;
  evidenceDir: string;
  indexCacheDir: string;
  sourceRoot: string;
};

let cached: CriticConfig | null = null;

export function loadCriticConfig(env: NodeJS.ProcessEnv = process.env): CriticConfig {
  if (cached) return cached;
  const parsed = Schema.parse(env);

  const walDir = resolve(parsed.CRITIC_WAL_DIR);
  const snapshotDir = resolve(parsed.CRITIC_SNAPSHOT_DIR);
  const evidenceDir = resolve(parsed.CRITIC_EVIDENCE_DIR);
  const indexCacheDir = resolve(parsed.CRITIC_INDEX_CACHE_DIR);
  const sourceRoot = resolve(parsed.CRITIC_SOURCE_ROOT);

  // Ensure RW dirs exist. Source root is read-only by contract.
  for (const d of [walDir, snapshotDir, evidenceDir, indexCacheDir]) {
    mkdirSync(d, { recursive: true });
  }

  const {
    CRITIC_WAL_DIR: _w, CRITIC_SNAPSHOT_DIR: _s,
    CRITIC_EVIDENCE_DIR: _e, CRITIC_INDEX_CACHE_DIR: _i,
    CRITIC_SOURCE_ROOT: _r,
    ...rest
  } = parsed;

  cached = { ...rest, walDir, snapshotDir, evidenceDir, indexCacheDir, sourceRoot };
  return cached;
}

/** Reset cache — tests only. */
export function _resetCriticConfig(): void {
  cached = null;
}
