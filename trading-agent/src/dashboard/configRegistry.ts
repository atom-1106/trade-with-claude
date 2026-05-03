/**
 * Single source of truth for every configurable knob exposed by the trading
 * worker, the critic, and the operator/dashboard subsystems. The Config tab
 * in the main dashboard is rendered entirely from this registry so that
 * adding a new env-var anywhere in the codebase is a one-line change here.
 *
 * Sensitivity rules:
 *   - "secret":   value is NEVER echoed by the API; only `{ set: bool,
 *                 hint: "••••<last4>" }` is returned. Editable from UI but
 *                 stored only in the overlay file.
 *   - "readonly": value is shown but the API rejects writes (set at deploy
 *                 time only).
 *   - "editable": value is shown and writeable.
 */

export type ConfigFieldType =
  | "string"
  | "number"
  | "boolean"
  | "url"
  | "path"
  | "select"
  | "secret";

export type ConfigSensitivity = "secret" | "editable" | "readonly";

export interface ConfigField {
  key: string;
  group: string;
  /** Optional sub-card within the group. When set, the UI groups fields
   *  with the same `subgroup` together, with their own header + actions. */
  subgroup?: string;
  label: string;
  type: ConfigFieldType;
  default?: string;
  description: string;
  sensitivity: ConfigSensitivity;
  options?: string[];
  required?: boolean;
  restartRequired?: boolean;
  /** Conditional rendering. When set, the field is only displayed when the
   *  resolved value of `dependsOn.key` equals one of `dependsOn.equals`. */
  dependsOn?: { key: string; equals: string[] };
  /** OR-of-conditions. When set, the field is displayed when ANY entry
   *  matches (each entry follows the same shape as `dependsOn`). Used
   *  for fields shared between subgroups, e.g. Vertex GCP project that
   *  is relevant when EITHER Reasoner OR Critic uses Vertex. */
  dependsOnAny?: Array<{ key: string; equals: string[] }>;
  /** "file:line" pointer for the read-site (informational, not used at runtime). */
  source: string;
}

/** Subgroup metadata — declarative spec the UI uses to render sub-cards
 *  with their own headers and (optionally) a Test Connection action. */
export interface SubgroupSpec {
  group: string;
  subgroup: string;
  label: string;
  description?: string;
  /** When set, render a button that POSTs to this URL with the current form
   *  values. The body is built from `fieldMap` (request key -> config key)
   *  plus any `staticFields`. */
  testAction?: {
    url: string;
    fieldMap: Record<string, string>;
    staticFields?: Record<string, string>;
  };
}

export const SUBGROUPS: SubgroupSpec[] = [
  {
    group: "LLM / AI",
    subgroup: "critic",
    label: "Critic Path (finding-enrichment LLM)",
    description: "Used by the Critic to enrich high-severity findings with narratives and fix suggestions. Independent of the reasoner; can be a different provider/model.",
    testAction: {
      url: "/api/llm/test",
      staticFields: { role: "critic" },
      fieldMap: {
        provider: "CRITIC_LLM_PROVIDER",
        apiKey: "CRITIC_LLM_API_KEY",
        model: "CRITIC_LLM_MODEL",
        baseUrl: "CRITIC_LLM_BASE_URL",
        projectId: "VERTEX_PROJECT_ID",
        location: "VERTEX_LOCATION",
        flavor: "CRITIC_VERTEX_FLAVOR",
        keyFile: "GOOGLE_APPLICATION_CREDENTIALS",
      },
    },
  },
  {
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Graphiti / FalkorDB Projection",
    description: "Streams setup-lineage events to Redis for the Graphiti projector. The critic queries the projector for hybrid rootCause synthesis. Disable to keep the system fully SQL-backed.",
  },
  {
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Claude Code Agent (Reasoner)",
    description: "Headless Claude Code CLI invoked per tick. Routes through Anthropic-on-Vertex by default, or Gemini-on-Vertex when the toggle below is on. Each tick gets its own scripts folder for any ad-hoc analysis scripts the agent generates.",
  },
];

export const CONFIG_GROUPS = [
  "Data Providers",
  "LLM / AI",
  "Database & Cache",
  "Worker / Scheduler",
  "Trading Profile & Symbols",
  "Notifications & Webhooks",
  "Critic",
  "Operator UI / Dashboard",
  "Telemetry & Logging",
  "Atlas v2",
  "Misc",
] as const;
export type ConfigGroup = (typeof CONFIG_GROUPS)[number];

export const CONFIG_FIELDS: ConfigField[] = [
  // ── Data Providers ──────────────────────────────────────────────────
  {
    key: "TWELVEDATA_API_KEY",
    group: "Data Providers",
    label: "TwelveData API Key",
    type: "secret",
    sensitivity: "secret",
    description: "API key for the TwelveData market-data provider. Required for live ticks and historical backfill.",
    required: true,
    restartRequired: true,
    source: "src/config/env.ts:12",
  },
  {
    key: "TWELVEDATA_BASE_URL",
    group: "Data Providers",
    label: "TwelveData Base URL",
    type: "url",
    sensitivity: "readonly",
    default: "https://api.twelvedata.com",
    description: "Endpoint root for TwelveData. Override only for staging/proxy.",
    restartRequired: true,
    source: "src/config/env.ts:13",
  },
  {
    key: "TWELVEDATA_RATE_PER_MIN",
    group: "Data Providers",
    label: "TwelveData Rate Limit (req/min)",
    type: "number",
    sensitivity: "readonly",
    default: "8",
    description: "Hard limit applied by the local rate-limiter. Match your plan tier.",
    restartRequired: true,
    source: "src/config/env.ts:14",
  },

  // ── LLM / AI ────────────────────────────────────────────────────────
  // ---- Shared Vertex/GCP credentials (used by Critic + postmortem) -
  {
    key: "VERTEX_PROJECT_ID",
    group: "LLM / AI",
    subgroup: "critic",
    label: "GCP Project ID",
    type: "string",
    sensitivity: "editable",
    description: "Google Cloud project that hosts your Vertex AI quota. Used when the Critic Path is set to Vertex.",
    restartRequired: true,
    dependsOn: { key: "CRITIC_LLM_PROVIDER", equals: ["vertex"] },
    source: "src/config/env.ts",
  },
  {
    key: "VERTEX_LOCATION",
    group: "LLM / AI",
    subgroup: "critic",
    label: "Vertex Region",
    type: "string",
    sensitivity: "editable",
    default: "us-east5",
    description: "Region pin for Vertex requests. `us-east5` has the highest availability; override only for residency or capacity.",
    restartRequired: true,
    dependsOn: { key: "CRITIC_LLM_PROVIDER", equals: ["vertex"] },
    source: "src/config/env.ts",
  },
  {
    key: "GOOGLE_APPLICATION_CREDENTIALS",
    group: "LLM / AI",
    subgroup: "critic",
    label: "GCP Service-Account Key File (path)",
    type: "string",
    sensitivity: "editable",
    description: "Absolute path to a service-account JSON key file. Leave blank to use Application Default Credentials (`gcloud auth application-default login` or workload identity). Used when the Critic Path is set to Vertex.",
    restartRequired: true,
    dependsOn: { key: "CRITIC_LLM_PROVIDER", equals: ["vertex"] },
    source: "src/config/env.ts",
  },

  // ---- Critic subgroup (finding-enrichment LLM) --------------------
  {
    key: "CRITIC_LLM_PROVIDER",
    group: "LLM / AI",
    subgroup: "critic",
    label: "Critic LLM Provider",
    type: "select",
    options: ["disabled", "openai", "anthropic", "vertex", "deepseek", "ollama"],
    sensitivity: "editable",
    default: "disabled",
    description: "Backend used by the critic enricher. `disabled` skips LLM steps entirely.",
    restartRequired: true,
    source: "src/critic/config.ts:59",
  },
  {
    key: "CRITIC_VERTEX_FLAVOR",
    group: "LLM / AI",
    subgroup: "critic",
    label: "Vertex Model Family",
    type: "select",
    options: ["anthropic", "gemini"],
    sensitivity: "editable",
    default: "anthropic",
    description: "Same as the Reasoner card: choose `anthropic` for Claude-on-Vertex or `gemini` for Gemini-on-Vertex. Reuses the project + region above.",
    restartRequired: true,
    dependsOn: { key: "CRITIC_LLM_PROVIDER", equals: ["vertex"] },
    source: "src/critic/config.ts:60",
  },
  {
    key: "CRITIC_LLM_MODEL",
    group: "LLM / AI",
    subgroup: "critic",
    label: "Critic LLM Model",
    type: "string",
    sensitivity: "editable",
    default: "deepseek-reasoner",
    description: "Model name passed to the selected provider. Vertex Anthropic needs `@version` suffix (e.g. `claude-opus-4-5@20250514`); Vertex Gemini does not.",
    restartRequired: true,
    dependsOn: {
      key: "CRITIC_LLM_PROVIDER",
      equals: ["openai", "anthropic", "vertex", "deepseek", "ollama"],
    },
    source: "src/critic/config.ts:52",
  },
  {
    key: "CRITIC_LLM_API_KEY",
    group: "LLM / AI",
    subgroup: "critic",
    label: "Critic LLM API Key",
    type: "secret",
    sensitivity: "secret",
    description: "Key for the configured critic LLM provider. Not used for Vertex (uses GCP ADC) or Ollama (local).",
    restartRequired: true,
    dependsOn: {
      key: "CRITIC_LLM_PROVIDER",
      equals: ["openai", "anthropic", "deepseek"],
    },
    source: "src/critic/config.ts:50",
  },
  {
    key: "CRITIC_LLM_BASE_URL",
    group: "LLM / AI",
    subgroup: "critic",
    label: "Critic LLM Base URL",
    type: "url",
    sensitivity: "editable",
    description: "Override endpoint (e.g. self-hosted ollama, OpenAI-compatible proxy).",
    restartRequired: true,
    dependsOn: {
      key: "CRITIC_LLM_PROVIDER",
      equals: ["openai", "deepseek", "ollama"],
    },
    source: "src/critic/config.ts:51",
  },
  {
    key: "CRITIC_LLM_DAILY_USD_CAP_DEFAULT",
    group: "LLM / AI",
    subgroup: "critic",
    label: "Daily LLM Spend Cap (USD)",
    type: "number",
    sensitivity: "editable",
    default: "0.5",
    description: "Hard ceiling on critic enrichment spend per UTC day.",
    restartRequired: true,
    dependsOn: {
      key: "CRITIC_LLM_PROVIDER",
      equals: ["openai", "anthropic", "vertex", "deepseek", "ollama"],
    },
    source: "src/critic/config.ts:48",
  },
  {
    key: "CRITIC_LLM_TIMEOUT_MS",
    group: "LLM / AI",
    subgroup: "critic",
    label: "LLM Request Timeout (ms)",
    type: "number",
    sensitivity: "readonly",
    default: "30000",
    description: "Per-request timeout applied to LLM calls.",
    restartRequired: true,
    dependsOn: {
      key: "CRITIC_LLM_PROVIDER",
      equals: ["openai", "anthropic", "vertex", "deepseek", "ollama"],
    },
    source: "src/critic/enricher/llmHttp.ts:189",
  },

  // ── Database & Cache ────────────────────────────────────────────────
  {
    key: "TIMESCALE_URL",
    group: "Database & Cache",
    label: "Timescale (Trading) URL",
    type: "secret",
    sensitivity: "secret",
    default: "postgres://trading:trading@localhost:5432/trading",
    description: "Primary trading database (TimescaleDB). Holds candles, signals, decisions.",
    required: true,
    restartRequired: true,
    source: "src/config/env.ts:8",
  },
  {
    key: "REDIS_URL",
    group: "Database & Cache",
    label: "Redis URL",
    type: "secret",
    sensitivity: "secret",
    default: "redis://localhost:6379",
    description: "Cache + pub/sub bus shared by worker and operator.",
    required: true,
    restartRequired: true,
    source: "src/config/env.ts:9",
  },
  {
    key: "CRITIC_DB_URL",
    group: "Database & Cache",
    label: "Critic Database URL",
    type: "secret",
    sensitivity: "secret",
    default: "postgres://trading:trading@localhost:5432/critic_db",
    description: "Isolated postgres for critic findings + WAL replay.",
    restartRequired: true,
    source: "src/critic/config.ts:24",
  },

  // ── Worker / Scheduler ──────────────────────────────────────────────
  {
    key: "TICK_INTERVAL_MS",
    group: "Worker / Scheduler",
    label: "Tick Interval (ms)",
    type: "number",
    sensitivity: "editable",
    default: "300000",
    description: "Worker loop period. 300000 = 5 minutes.",
    restartRequired: true,
    source: "src/config/env.ts:21",
  },
  {
    key: "MAX_CONCURRENCY",
    group: "Worker / Scheduler",
    label: "Max Concurrency",
    type: "number",
    sensitivity: "editable",
    default: "3",
    description: "How many symbols are analysed in parallel each tick.",
    restartRequired: true,
    source: "src/config/env.ts:22",
  },
  {
    key: "BACKFILL_DAYS",
    group: "Worker / Scheduler",
    label: "Backfill (days)",
    type: "number",
    sensitivity: "editable",
    default: "30",
    description: "Historical candle window pulled on cold start per symbol.",
    restartRequired: true,
    source: "src/config/env.ts:23",
  },
  {
    key: "BACKFILL_DAYS_BY_TF",
    group: "Worker / Scheduler",
    label: "Backfill per TF (JSON)",
    type: "string",
    sensitivity: "editable",
    default: "",
    description:
      "Optional per-timeframe override for the backfill window, as a JSON map. " +
      "Keys: 1min,5min,15min,30min,1h,4h,1day. Values: positive integer days. " +
      "Any TF not listed falls back to BACKFILL_DAYS. Example: " +
      "`{\"1min\":7,\"5min\":30,\"15min\":120,\"30min\":180,\"1h\":365,\"4h\":1095,\"1day\":1825}`.",
    restartRequired: false,
    source: "src/config/env.ts:25",
  },

  // ── Trading Profile & Symbols ───────────────────────────────────────
  {
    key: "SYMBOLS",
    group: "Trading Profile & Symbols",
    label: "Symbols (CSV)",
    type: "string",
    sensitivity: "editable",
    default: "EUR/USD",
    description: "Comma-separated watchlist (e.g. `EUR/USD,GBP/USD,XAU/USD`).",
    restartRequired: true,
    source: "src/config/env.ts:17",
  },
  {
    key: "PROFILE",
    group: "Trading Profile & Symbols",
    label: "Trading Profile",
    type: "select",
    options: [
      "scalp_1min",
      "scalp_5min",
      "intraday_15min",
      "swing_1h",
      "position_4h",
    ],
    sensitivity: "editable",
    default: "intraday_15min",
    description: "Preset that picks entry timeframe + HTF context lengths.",
    restartRequired: true,
    source: "src/config/env.ts:18",
  },

  // ── Notifications & Webhooks ────────────────────────────────────────
  {
    key: "WEBHOOK_URL",
    group: "Notifications & Webhooks",
    label: "Webhook URL",
    type: "secret",
    sensitivity: "secret",
    description: "POST target for graded trade alerts. Leave blank to disable.",
    restartRequired: true,
    source: "src/config/env.ts:26",
  },
  {
    key: "WEBHOOK_MIN_GRADE",
    group: "Notifications & Webhooks",
    label: "Webhook Min Grade",
    type: "select",
    options: ["A+", "A", "B", "C"],
    sensitivity: "editable",
    default: "A",
    description: "Suppress webhook fan-out below this grade.",
    restartRequired: true,
    source: "src/config/env.ts:27",
  },
  {
    key: "TELEGRAM_BOT_TOKEN",
    group: "Notifications & Webhooks",
    label: "Telegram Bot Token",
    type: "secret",
    sensitivity: "secret",
    description: "Token from @BotFather. Required (with chat id) to enable Telegram alerts.",
    restartRequired: true,
    source: "src/config/env.ts:29",
  },
  {
    key: "TELEGRAM_CHAT_ID",
    group: "Notifications & Webhooks",
    label: "Telegram Chat ID",
    type: "string",
    sensitivity: "editable",
    description: "Numeric chat or channel id (e.g. -1001234567890). Both fields required.",
    restartRequired: true,
    source: "src/config/env.ts:30",
  },
  {
    key: "DISCORD_WEBHOOK_URL",
    group: "Notifications & Webhooks",
    label: "Discord Webhook URL",
    type: "secret",
    sensitivity: "secret",
    description: "Channel webhook URL. Sends rich embeds for graded setups.",
    restartRequired: true,
    source: "src/config/env.ts:31",
  },

  // ── Critic ──────────────────────────────────────────────────────────
  {
    key: "CRITIC_ENABLED",
    group: "Critic",
    label: "Critic Master Enable",
    type: "boolean",
    sensitivity: "editable",
    default: "false",
    description: "Master switch for the entire critic subsystem.",
    restartRequired: true,
    source: "src/critic/enabled.ts:15",
  },
  {
    key: "CRITIC_DAILY_ENABLED",
    group: "Critic",
    label: "Critic Daily Run",
    type: "boolean",
    sensitivity: "editable",
    default: "false",
    description: "Schedule the heavy daily analytical run.",
    restartRequired: true,
    source: "src/critic/index.ts:47",
  },
  {
    key: "CRITIC_DAILY_HOUR_UTC",
    group: "Critic",
    label: "Critic Daily Hour (UTC)",
    type: "number",
    sensitivity: "editable",
    default: "1",
    description: "Hour of day (0–23 UTC) when the daily critic run kicks off.",
    restartRequired: true,
    source: "src/critic/index.ts:48",
  },
  {
    key: "CRITIC_TRIAGE_ENABLED",
    group: "Critic",
    label: "Triage UI Enabled",
    type: "boolean",
    sensitivity: "editable",
    default: "true",
    description: "Serve the critic triage web UI.",
    restartRequired: true,
    source: "src/critic/index.ts:84",
  },
  {
    key: "CRITIC_TRIAGE_PORT",
    group: "Critic",
    label: "Triage UI Port",
    type: "number",
    sensitivity: "editable",
    default: "9101",
    description: "Bind port for the critic triage server.",
    restartRequired: true,
    source: "src/critic/triage/server.ts:58",
  },
  {
    key: "CRITIC_HEALTH_PORT",
    group: "Critic",
    label: "Critic Health Port",
    type: "number",
    sensitivity: "editable",
    default: "9100",
    description: "Bind port for the critic health endpoint.",
    restartRequired: true,
    source: "src/critic/config.ts:59",
  },
  {
    key: "CRITIC_WAL_DIR",
    group: "Critic",
    label: "WAL Directory",
    type: "path",
    sensitivity: "editable",
    default: "./.critic/wal",
    description: "Write-ahead log directory for the critic event stream.",
    restartRequired: true,
    source: "src/critic/config.ts:28",
  },
  {
    key: "CRITIC_WAL_QUEUE_MAX",
    group: "Critic",
    label: "WAL Queue Max",
    type: "number",
    sensitivity: "editable",
    default: "10000",
    description: "Bounded async queue size — backpressure trips above this.",
    restartRequired: true,
    source: "src/critic/config.ts:30",
  },
  {
    key: "CRITIC_WAL_FLUSH_EVERY_N",
    group: "Critic",
    label: "WAL Flush Every N",
    type: "number",
    sensitivity: "readonly",
    default: "50",
    description: "Event-count threshold that forces a WAL flush.",
    restartRequired: true,
    source: "src/critic/config.ts:31",
  },
  {
    key: "CRITIC_WAL_FLUSH_EVERY_MS",
    group: "Critic",
    label: "WAL Flush Every (ms)",
    type: "number",
    sensitivity: "readonly",
    default: "2000",
    description: "Time-based flush interval for the WAL.",
    restartRequired: true,
    source: "src/critic/config.ts:32",
  },
  {
    key: "CRITIC_SNAPSHOT_DIR",
    group: "Critic",
    label: "Snapshot Directory",
    type: "path",
    sensitivity: "editable",
    default: "./.critic/snapshots",
    description: "Lightweight per-finding snapshots storage.",
    restartRequired: true,
    source: "src/critic/config.ts:35",
  },
  {
    key: "CRITIC_EVIDENCE_DIR",
    group: "Critic",
    label: "Evidence Directory",
    type: "path",
    sensitivity: "editable",
    default: "./.critic/evidence",
    description: "Evidence bundles produced by replay.",
    restartRequired: true,
    source: "src/critic/config.ts:38",
  },
  {
    key: "CRITIC_EVIDENCE_ARCHIVE_DAYS",
    group: "Critic",
    label: "Evidence Archive (days)",
    type: "number",
    sensitivity: "editable",
    default: "7",
    description: "Days to retain resolved evidence before auto-archive.",
    restartRequired: true,
    source: "src/critic/config.ts:40",
  },
  {
    key: "CRITIC_DISK_WARN_FRAC",
    group: "Critic",
    label: "Disk Warn Fraction",
    type: "number",
    sensitivity: "readonly",
    default: "0.7",
    description: "Disk-usage threshold (0..1) that flips a critic health warning.",
    restartRequired: true,
    source: "src/critic/config.ts:39",
  },
  {
    key: "CRITIC_INDEX_CACHE_DIR",
    group: "Critic",
    label: "ts-morph Cache Directory",
    type: "path",
    sensitivity: "editable",
    default: "./.critic/cache",
    description: "AST cache used by the critic source-code indexer.",
    restartRequired: true,
    source: "src/critic/config.ts:43",
  },
  {
    key: "CRITIC_SOURCE_ROOT",
    group: "Critic",
    label: "Critic Source Root",
    type: "path",
    sensitivity: "readonly",
    default: "./src",
    description: "Read-only mount of the trading-agent source consumed by the critic.",
    restartRequired: true,
    source: "src/critic/config.ts:44",
  },
  {
    key: "CRITIC_REPLAY_WALL_CLOCK_MAX_MS",
    group: "Critic",
    label: "Replay Wall-Clock Max (ms)",
    type: "number",
    sensitivity: "readonly",
    default: "1800000",
    description: "Hard ceiling on a single Layer-C replay job.",
    restartRequired: true,
    source: "src/critic/config.ts:55",
  },
  {
    key: "CRITIC_REPLAY_PARALLEL",
    group: "Critic",
    label: "Replay Parallelism",
    type: "number",
    sensitivity: "editable",
    default: "2",
    description: "How many replay workers run in parallel.",
    restartRequired: true,
    source: "src/critic/config.ts:56",
  },

  // ── Operator UI / Dashboard ─────────────────────────────────────────
  {
    key: "WORKER_OPERATOR_ENABLED",
    group: "Operator UI / Dashboard",
    label: "Operator UI Enabled",
    type: "boolean",
    sensitivity: "editable",
    default: "true",
    description: "Serve the worker operator HTTP UI.",
    restartRequired: true,
    source: "src/worker/index.ts:45",
  },
  {
    key: "WORKER_OPERATOR_PORT",
    group: "Operator UI / Dashboard",
    label: "Operator UI Port",
    type: "number",
    sensitivity: "editable",
    default: "9102",
    description: "Bind port for the operator HTTP UI.",
    restartRequired: true,
    source: "src/worker/index.ts:48",
  },

  // ── Telemetry & Logging ─────────────────────────────────────────────
  {
    key: "LOG_LEVEL",
    group: "Telemetry & Logging",
    label: "Log Level",
    type: "select",
    options: ["debug", "info", "warn", "error"],
    sensitivity: "editable",
    default: "info",
    description: "Pino log level applied across worker + critic.",
    restartRequired: true,
    source: "src/config/env.ts:30",
  },

  // ── Misc ────────────────────────────────────────────────────────────
  {
    key: "NODE_ENV",
    group: "Misc",
    label: "Node Environment",
    type: "string",
    sensitivity: "readonly",
    default: "development",
    description: "Runtime environment label.",
    restartRequired: true,
    source: "src/config/env.ts:31",
  },

  // ── Atlas v2 — Graphiti / FalkorDB ──────────────────────────────────
  {
    key: "GRAPHITI_ENABLED",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Graphiti Projection Enabled",
    type: "boolean",
    sensitivity: "editable",
    default: "false",
    description: "When true, setup-lineage events are XADD'd to a Redis stream for the Graphiti projector to consume.",
    restartRequired: true,
    source: "src/config/env.ts",
  },
  {
    key: "GRAPHITI_STREAM_KEY",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Graphiti Stream Key",
    type: "string",
    sensitivity: "editable",
    default: "stream:setup_lineage",
    description: "Redis stream key receiving setup_lineage events.",
    restartRequired: true,
    source: "src/config/env.ts",
    dependsOn: { key: "GRAPHITI_ENABLED", equals: ["true"] },
  },
  {
    key: "GRAPHITI_STREAM_MAXLEN",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Graphiti Stream MAXLEN ~",
    type: "number",
    sensitivity: "editable",
    default: "50000",
    description: "Approximate max length for the Graphiti stream (XADD MAXLEN ~).",
    restartRequired: true,
    source: "src/config/env.ts",
    dependsOn: { key: "GRAPHITI_ENABLED", equals: ["true"] },
  },
  {
    key: "GRAPHITI_PROJECT_REVALIDATIONS",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Project Revalidation No-Ops",
    type: "boolean",
    sensitivity: "editable",
    default: "false",
    description: "When false (default), `revalidated_unchanged` events are dropped before XADD to keep the stream lean.",
    restartRequired: true,
    source: "src/config/env.ts",
    dependsOn: { key: "GRAPHITI_ENABLED", equals: ["true"] },
  },
  {
    key: "GRAPHITI_PROJECTOR_URL",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Graphiti Projector URL",
    type: "url",
    sensitivity: "editable",
    default: "http://localhost:8765",
    description: "HTTP endpoint of the Graphiti projector (rootCause queries during critic finding synthesis).",
    restartRequired: true,
    source: "src/config/env.ts",
    dependsOn: { key: "GRAPHITI_ENABLED", equals: ["true"] },
  },
  {
    key: "GRAPHITI_QUERY_TIMEOUT_MS",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Graphiti Query Timeout (ms)",
    type: "number",
    sensitivity: "editable",
    default: "2500",
    description: "Wall-clock timeout for projector HTTP queries; on timeout the critic falls back to the SQL-only rootCause path.",
    restartRequired: true,
    source: "src/config/env.ts",
    dependsOn: { key: "GRAPHITI_ENABLED", equals: ["true"] },
  },
  {
    key: "LLM_GRAPHITI_DAILY_USD_CAP",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "Graphiti Daily LLM Cap (USD)",
    type: "number",
    sensitivity: "editable",
    default: "5",
    description: "Daily LLM spend cap for Graphiti-driven hybrid rootCause synthesis.",
    restartRequired: true,
    source: "src/config/env.ts",
  },
  {
    key: "FALKORDB_URL",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "FalkorDB URL",
    type: "url",
    sensitivity: "editable",
    description: "Optional FalkorDB endpoint used by the projector for graph storage.",
    restartRequired: true,
    source: "src/config/env.ts",
    dependsOn: { key: "GRAPHITI_ENABLED", equals: ["true"] },
  },
  {
    key: "FALKORDB_GRAPH",
    group: "Atlas v2",
    subgroup: "graphiti",
    label: "FalkorDB Graph Name",
    type: "string",
    sensitivity: "editable",
    description: "Graph name within FalkorDB targeted by the projector.",
    restartRequired: true,
    source: "src/config/env.ts",
    dependsOn: { key: "GRAPHITI_ENABLED", equals: ["true"] },
  },

  // ── Atlas v2 — Claude Code Agent (Reasoner) ───────────────────────
  {
    key: "AGENT_MODE",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Agent Mode",
    type: "select",
    sensitivity: "editable",
    options: ["disabled", "claude_code"],
    default: "disabled",
    description: "`disabled` skips the agent and falls back to the deterministic verdict only. `claude_code` invokes the Claude Code CLI per tick.",
    restartRequired: true,
    source: "src/config/env.ts:73",
  },
  {
    key: "CLAUDE_CODE_USE_GEMINI",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Use Gemini-on-Vertex",
    type: "boolean",
    sensitivity: "editable",
    default: "true",
    description: "When ON, the spawned `claude` CLI uses Gemini via Vertex (model below must be a Gemini id like `gemini-3.1-pro-preview`). When OFF, it uses Anthropic-on-Vertex (model must be a Claude id like `claude-opus-4-6`).",
    restartRequired: true,
    source: "src/config/env.ts:98",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_MODEL",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Model ID",
    type: "string",
    sensitivity: "editable",
    default: "gemini-3.1-pro-preview",
    description: "Model id sent to `--model`. Gemini examples: `gemini-3.1-pro-preview`, `gemini-3-pro-preview`, `gemini-2.5-pro`. Anthropic-on-Vertex examples: `claude-opus-4-6`, `claude-sonnet-4-5`.",
    restartRequired: true,
    source: "src/config/env.ts:81",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_GEMINI_PROJECT_ID",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Gemini GCP Project ID",
    type: "string",
    sensitivity: "editable",
    description: "GCP project hosting the Gemini-on-Vertex endpoint. Falls back to VERTEX_PROJECT_ID when blank.",
    restartRequired: true,
    source: "src/config/env.ts:101",
    dependsOnAny: [
      { key: "CLAUDE_CODE_USE_GEMINI", equals: ["true"] },
    ],
  },
  {
    key: "CLAUDE_CODE_GEMINI_REGION",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Gemini Vertex Region",
    type: "string",
    sensitivity: "editable",
    default: "global",
    description: "Vertex region for the Gemini endpoint. Preview models (gemini-3.x) only ship in `global`; stable models also support real regions like `us-central1`.",
    restartRequired: true,
    source: "src/config/env.ts:106",
    dependsOnAny: [
      { key: "CLAUDE_CODE_USE_GEMINI", equals: ["true"] },
    ],
  },
  {
    key: "CLAUDE_CODE_VERTEX_REGION",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Anthropic Vertex Region",
    type: "string",
    sensitivity: "editable",
    default: "us-east5",
    description: "Vertex region for the Anthropic-on-Vertex endpoint (Claude is NOT available in `global`). `us-east5` has the highest availability.",
    restartRequired: true,
    source: "src/config/env.ts:90",
    dependsOnAny: [
      { key: "CLAUDE_CODE_USE_GEMINI", equals: ["false"] },
    ],
  },
  {
    key: "CLAUDE_CODE_DAILY_USD_CAP",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Daily Spend Cap (USD)",
    type: "number",
    sensitivity: "editable",
    default: "25",
    description: "Hard daily USD cap. Above this the worker falls back to the deterministic verdict for the rest of the UTC day.",
    source: "src/config/env.ts:84",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_TURN_CAP",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Max Turns / Tick",
    type: "number",
    sensitivity: "editable",
    default: "8",
    description: "Passed to `claude --max-turns`. Caps the multi-turn loop so a runaway agent can't blow the timeout or budget.",
    source: "src/config/env.ts:86",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_TIMEOUT_MS",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Wall-Clock Timeout (ms)",
    type: "number",
    sensitivity: "editable",
    default: "480000",
    description: "Per-tick wall-clock timeout for the spawned CLI. SIGTERM is sent on expiry.",
    source: "src/config/env.ts:88",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_DEBUG_WINDOW",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Debug Window per Tick (Windows)",
    type: "boolean",
    sensitivity: "editable",
    default: "false",
    description: "When ON, every tick pops up a separate Windows console live-tailing the agent's stream-json events (text deltas, tool calls, tool results, costs). No effect on Linux/macOS. Logs are always written to `%TEMP%/claude-code-runs/` regardless of this toggle.",
    source: "src/config/env.ts:113",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_SCRIPTS_DIR",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "Agent Scripts Folder",
    type: "path",
    sensitivity: "editable",
    description: "Absolute or repo-relative folder where ad-hoc scripts the agent writes (Write/Bash) are stored. Each tick gets its own subfolder `<symbol>-<runId>/`. Empty = `<repo-root>/agent-scripts/`. Review periodically and promote anything broadly useful to the 83-tool MCP suite.",
    source: "src/config/env.ts:121",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_CLI_PATH",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "CLI Binary Path",
    type: "path",
    sensitivity: "editable",
    default: "./dist/cli.mjs",
    description: "Path to the `claude` CLI binary or .mjs/.js script. Default uses the locally-built CLI from this repo (resolved relative to repo root). For .mjs/.cjs/.js paths the runner spawns `node <script>` directly. Bypasses Anthropic /login when CLAUDE_CODE_USE_GEMINI=1. Set to plain `claude` to fall back to the system-installed npm binary (requires login).",
    restartRequired: true,
    source: "src/config/env.ts:78",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },
  {
    key: "CLAUDE_CODE_MCP_CONFIG",
    group: "Atlas v2",
    subgroup: "claude_code",
    label: "MCP Config Path Override",
    type: "path",
    sensitivity: "editable",
    description: "Absolute path to the .mcp.json the agent should load. Empty = auto-resolve `.mcp.json` at the repo root.",
    restartRequired: true,
    source: "src/config/env.ts:80",
    dependsOn: { key: "AGENT_MODE", equals: ["claude_code"] },
  },

];

const _byKey = new Map<string, ConfigField>(CONFIG_FIELDS.map((f) => [f.key, f]));

export function getField(key: string): ConfigField | undefined {
  return _byKey.get(key);
}

export function fieldsByGroup(): Array<{ group: ConfigGroup; fields: ConfigField[] }> {
  return CONFIG_GROUPS.map((g) => ({
    group: g,
    fields: CONFIG_FIELDS.filter((f) => f.group === g),
  }));
}

/** Mask a secret to "•••••<last4>" — returns "" if value is empty/undefined. */
export function maskSecret(value: string | undefined | null): string {
  if (!value) return "";
  const v = String(value);
  if (v.length <= 4) return "•".repeat(v.length);
  return "•".repeat(Math.min(8, v.length - 4)) + v.slice(-4);
}
