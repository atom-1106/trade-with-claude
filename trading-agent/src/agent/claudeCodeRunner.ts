/**
 * Atlas v2 — Claude Code agent runner (claude_code mode).
 *
 * Replaces the Gemini multi-turn loop with a headless Claude Code CLI
 * invocation. Claude Code gets:
 *   - All 83 trading MCP tools via .mcp.json → trading-agent/dist/index.js
 *   - BashTool for ad-hoc script generation and execution
 *   - CLAUDE_CODE_USE_VERTEX=1 for Vertex AI backend (Claude on GCP)
 *   - Full AgentTool support for sub-agent spawning on complex ticks
 *
 * The pre-computed InitialBundle is embedded verbatim in the initial
 * user message (same format as buildOpeningUserMessage in runner.ts) so
 * the model's head-start is identical to the Gemini path.  The caller
 * (agentTick.ts) keeps all downstream machinery: critic, dashboard,
 * graphiti lineage, postmortem — unchanged.
 *
 * Output contract: `--output-format json` emits a single JSON line:
 *   { type: "result", subtype: "success"|"error_*", result: string,
 *     cost_usd: number, num_turns: number, is_error: boolean }
 * The runner extracts `result` (the assistant final text) and hands it
 * to parseAgentEnvelope, returning the same RunnerOutcome union the
 * Gemini path returns.
 */

import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute as isAbsolutePath, join as joinPath, resolve as resolvePath } from "node:path";

import {
  parseAgentEnvelope,
} from "./contracts/agentEnvelope.js";
import {
  selectAtlasPrompt,
} from "./prompts/atlas.system.js";
import {
  approximateBundleBytes,
  type InitialBundle,
} from "./context/initialBundle.js";
import {
  buildOpeningUserMessage,
  type RunnerOutcome,
  type RunnerTotals,
} from "./runnerTypes.js";
import type { AgentTraceEmitter } from "./trace/events.js";
import { loadConfig, resolveSetupInterface } from "../config/env.js";
import { log } from "../utils/log.js";

// ── Types ─────────────────────────────────────────────────────────────

export interface ClaudeCodeRunnerInput {
  symbol: string;
  runId: string;
  bundle: InitialBundle;
  trace: AgentTraceEmitter;
  limits: {
    maxTurns: number;
    dailyUsdCapRemaining: number;
    wallClockMs: number;
  };
}

/** Shape of the result event Claude Code emits last when running with
 *  --output-format stream-json. (Same fields as the single-JSON mode.) */
interface ClaudeJsonResult {
  type: string;
  subtype?: string;
  result?: string;
  is_error?: boolean;
  /** stream-json field name. */
  total_cost_usd?: number;
  /** legacy --output-format=json field name. */
  cost_usd?: number;
  num_turns?: number;
  error?: string;
  /** Token counts (Claude/Gemini-on-Vertex both populate). */
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

/** Open a companion Windows console that live-tails the given log file.
 *  Detached + ignored stdio so it survives independent of the parent.
 *  No-op on non-Windows platforms. */
function openDebugWindow(logFile: string, title: string): void {
  if (process.platform !== "win32") return;
  // `start` is a cmd.exe builtin, not an executable. The first quoted
  // argument is the *window title*, not part of the command. We then run
  // PowerShell with `Get-Content -Wait` for an efficient tail.
  const cmdLine =
    `start "${title}" cmd /k ` +
    `powershell -NoProfile -NoExit -Command "Get-Content -Wait -LiteralPath '${logFile.replace(/'/g, "''")}'"`;
  try {
    spawn("cmd.exe", ["/c", cmdLine], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    }).unref();
  } catch {
    /* best-effort — never block the agent on a UI helper */
  }
}

// ── MCP config path resolution ────────────────────────────────────────

/**
 * Resolve the .mcp.json path. Priority:
 *   1. CLAUDE_CODE_MCP_CONFIG env var (absolute path)
 *   2. Two directories up from this compiled module's location
 *      (dist/agent/claudeCodeRunner.js → dist/ → trading-agent/ → repo root)
 */
function resolveMcpConfigPath(cfgOverride: string): string {
  if (cfgOverride) return cfgOverride;
  // ESM: resolve relative to this file at runtime
  const thisFile = fileURLToPath(import.meta.url);
  const thisDir = dirname(thisFile); // dist/agent
  // dist/agent → dist → trading-agent → repo-root → .mcp.json
  return resolvePath(thisDir, "..", "..", "..", ".mcp.json");
}

/**
 * Read the source .mcp.json and rewrite any relative paths inside each
 * server's `args` and `cwd` to absolute paths (resolved against the
 * source file's directory). Writes the materialized copy into
 * `targetDir/.mcp.json` and returns its absolute path.
 *
 * Needed because the spawned `claude` CLI runs with cwd = tickScriptsDir
 * (a per-tick agent-scripts subfolder), so a relative entry like
 * "trading-agent/dist/index.js" would otherwise be resolved against that
 * folder and fail with "Cannot find module".
 */
function materializeEffectiveMcpConfig(srcPath: string, targetDir: string): string {
  const srcDir = dirname(srcPath);
  let raw: string;
  try {
    raw = readFileSync(srcPath, "utf8");
  } catch {
    // Source missing — fall back to source path; the CLI will surface the error.
    return srcPath;
  }
  let parsed: { mcpServers?: Record<string, { command?: string; args?: string[]; cwd?: string }> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return srcPath;
  }
  const servers = parsed.mcpServers ?? {};
  const isPathLike = (s: string) => /[/\\]/.test(s) && !s.startsWith("-");
  for (const name of Object.keys(servers)) {
    const s = servers[name];
    if (!s) continue;
    if (Array.isArray(s.args)) {
      s.args = s.args.map((a) =>
        typeof a === "string" && isPathLike(a) && !isAbsolutePath(a)
          ? resolvePath(srcDir, a)
          : a,
      );
    }
    if (typeof s.cwd === "string" && !isAbsolutePath(s.cwd)) {
      s.cwd = resolvePath(srcDir, s.cwd);
    }
  }
  const out = joinPath(targetDir, ".mcp.json");
  writeFileSync(out, JSON.stringify(parsed, null, 2), "utf8");
  return out;
}

// ── Process runner ────────────────────────────────────────────────────

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runProcess(
  cmd: string,
  args: string[],
  opts: {
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    stdinData?: string;
    /** Working directory for the spawned process. Used to corral any
     *  ad-hoc files the agent writes via Write/Bash into a known folder. */
    cwd?: string;
    /** When set, every line of stdout is also appended to this file (and
     *  optionally surfaced in a popup tail window). */
    debugLogFile?: string;
    /** When true, spawn a separate Windows console that tails debugLogFile. */
    debugWindow?: boolean;
    /** Title for the debug window (typically "Claude <runId>"). */
    debugWindowTitle?: string;
  },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // On Windows, CLI tools installed via npm are .cmd wrappers and require
    // shell:true to resolve correctly when not using the full path. However,
    // shell:true routes through cmd.exe which re-parses argv and mangles
    // arguments containing spaces/quotes (e.g. our multi-KB --system-prompt).
    // For .js/.mjs/.cjs script paths we spawn `node <script>` directly with
    // shell:false to get clean argv. For other paths ("claude", .cmd, .exe)
    // we keep shell:true on Windows for path resolution.
    // stdinData is used for the user prompt to avoid ENAMETOOLONG on Windows
    // (cmd.exe command-line limit is 8191 chars; the prompt is ~23KB).
    const isJsScript = /\.(mjs|cjs|js)$/i.test(cmd);
    const useShell = !isJsScript && process.platform === "win32";
    const spawnCmd = isJsScript ? process.execPath : cmd;
    const spawnArgs = isJsScript ? [cmd, ...args] : args;

    // Open the debug log + window BEFORE spawning so the tail starts with
    // an empty file rather than racing the first chunks of stdout.
    const logStream = opts.debugLogFile
      ? createWriteStream(opts.debugLogFile, { flags: "a" })
      : null;
    if (opts.debugLogFile && opts.debugWindow) {
      openDebugWindow(opts.debugLogFile, opts.debugWindowTitle ?? "Claude Code");
    }

    const proc = spawn(spawnCmd, spawnArgs, { env: opts.env, shell: useShell, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    if (opts.stdinData !== undefined) {
      proc.stdin.write(opts.stdinData, "utf8");
      proc.stdin.end();
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
    }, opts.timeoutMs);

    proc.stdout.on("data", (chunk: Buffer) => {
      const s = chunk.toString();
      stdout += s;
      if (logStream) logStream.write(s);
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      const s = chunk.toString();
      stderr += s;
      if (logStream) logStream.write(`[stderr] ${s}`);
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      if (logStream) logStream.end(`\n[exit ${code}] (${timedOut ? "timeout" : "normal"})\n`);
      if (timedOut) {
        reject(new Error(`claude process timed out after ${opts.timeoutMs}ms`));
        return;
      }
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      if (logStream) logStream.end(`\n[spawn error] ${err.message}\n`);
      reject(new Error(`failed to spawn ${cmd}: ${err.message}`));
    });
  });
}

/** Pull the final `result` event out of a stream-json stdout blob.
 *  stream-json emits one JSON object per line; the last one of
 *  `type === "result"` carries the assistant's final text plus totals. */
function parseStreamJsonResult(stdout: string): ClaudeJsonResult {
  const lines = stdout.split(/\r?\n/);
  let last: ClaudeJsonResult = { type: "unknown" };
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    try {
      const obj = JSON.parse(trimmed) as ClaudeJsonResult;
      if (obj && obj.type === "result") last = obj;
    } catch {
      /* non-JSON noise — ignore */
    }
  }
  return last;
}

// ── Helpers ───────────────────────────────────────────────────────────

function blankTotals(durationMs = 0): RunnerTotals {
  return {
    usdCost: 0,
    turns: 0,
    tools: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    durationMs,
  };
}

/**
 * Build the env passed to the spawned `claude` CLI. Routes either through
 * Anthropic-on-Vertex (default Anthropic models) or Gemini-on-Vertex
 * (CLAUDE_CODE_USE_GEMINI=1) based on the `CLAUDE_CODE_USE_GEMINI` config flag.
 */
function buildChildEnv(cfg: ReturnType<typeof loadConfig>): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_CODE_NON_INTERACTIVE: "1",
    CLAUDE_CODE_SKIP_VERSION_CHECK: "1",
  };
  if (cfg.CLAUDE_CODE_USE_GEMINI) {
    // Gemini-on-Vertex provider. Preview models like gemini-3.1-pro-preview
    // only ship in region "global". The CLI looks at CLAUDE_CODE_GEMINI_*
    // first, then falls back to GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_LOCATION.
    return {
      ...base,
      CLAUDE_CODE_USE_GEMINI: "1",
      CLAUDE_CODE_GEMINI_PROJECT_ID:
        cfg.CLAUDE_CODE_GEMINI_PROJECT_ID || cfg.VERTEX_PROJECT_ID || "",
      CLAUDE_CODE_GEMINI_REGION: cfg.CLAUDE_CODE_GEMINI_REGION,
      CLAUDE_CODE_GEMINI_MODEL: cfg.CLAUDE_CODE_MODEL,
    };
  }
  // Anthropic-on-Vertex (legacy default). Claude is NOT available in `global`
  // — must use a real region (us-east5 has highest availability).
  return {
    ...base,
    CLAUDE_CODE_USE_VERTEX: "1",
    ANTHROPIC_VERTEX_PROJECT_ID: cfg.VERTEX_PROJECT_ID ?? "",
    CLOUD_ML_REGION: cfg.CLAUDE_CODE_VERTEX_REGION,
  };
}

// ── Main entry ────────────────────────────────────────────────────────

export async function spawnClaudeCode(input: ClaudeCodeRunnerInput): Promise<RunnerOutcome> {
  const cfg = loadConfig();
  const startedAt = Date.now();
  const ts = (): string => new Date().toISOString();

  // ── Trace: tick_start ───────────────────────────────────────────────
  input.trace.emit({
    kind: "tick_start",
    ts: ts(),
    symbol: input.symbol,
    runId: input.runId,
    agentMode: "claude_code",
    model: cfg.CLAUDE_CODE_MODEL,
  });

  // ── Trace: context_built ────────────────────────────────────────────
  const bundleBytes = approximateBundleBytes(input.bundle);
  const layerCounts = input.bundle.layers.reduce(
    (acc, l) => {
      if (l.layer === "HTF") acc.htf++;
      else if (l.layer === "MTF") acc.mtf++;
      else acc.ltf++;
      return acc;
    },
    { htf: 0, mtf: 0, ltf: 0 },
  );
  input.trace.emit({
    kind: "context_built",
    ts: ts(),
    runId: input.runId,
    evidenceCount: input.bundle.evidence?.length ?? 0,
    candleCount: input.bundle.layers.reduce((n, l) => n + l.candles.length, 0),
    approxTokens: Math.ceil(bundleBytes / 4),
    layers: layerCounts,
  });

  // ── Build prompt ────────────────────────────────────────────────────
  // Reuse the same opening message format as the Gemini runner so the
  // model receives the same head-start regardless of which path is active.
  // Stage 0.4c: pick atlas.v2.9 (envelope-mode) or atlas.v3.x (tools-mode)
  // based on AGENT_SETUP_INTERFACE — the tools-mode prompt instructs the
  // model to call M8_ProposeSetup / M9_MutateSetup directly instead of
  // populating envelope.armedSetups[] / setupMutations[].
  // Stage 0.4e: per-symbol override so shadow-run symbols get the v3 prompt
  // even when the global flag is still "envelope".
  const { prompt: systemPrompt, version: promptVersion } = selectAtlasPrompt(
    resolveSetupInterface(cfg, input.symbol),
  );
  const userMessage = buildOpeningUserMessage(input.bundle, promptVersion);

  const mcpConfigPath = resolveMcpConfigPath(cfg.CLAUDE_CODE_MCP_CONFIG);
  // ── Per-tick scripts directory ──────────────────────────────────────
  // The spawned `claude` CLI's cwd is set to a per-tick subfolder under
  // CLAUDE_CODE_SCRIPTS_DIR. Any ad-hoc Python/shell scripts the agent
  // writes via Write or Bash for deeper analysis (e.g. "let me write a
  // quick script to compute X") land here, isolated per run, so they can
  // be reviewed afterwards and promoted into the 83-tool suite if useful.
  // The agent can still Read repo files because we add the repo root with
  // --add-dir below.
  const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  // CLI path resolution: bare names (no separator) are treated as PATH lookups
  // by `spawn`. Relative paths are resolved against the repo root so the
  // default "claude-local.cmd" works regardless of the worker's cwd.
  // Absolute paths pass through unchanged.
  const cliPathRaw = cfg.CLAUDE_CODE_CLI_PATH || "./dist/cli.mjs";
  const claudeCliPath = (() => {
    if (!cliPathRaw.includes("/") && !cliPathRaw.includes("\\")) return cliPathRaw; // PATH lookup
    if (/^([a-zA-Z]:|\/|\\)/.test(cliPathRaw)) return cliPathRaw; // absolute
    return resolvePath(repoRoot, cliPathRaw); // repo-root relative
  })();
  const scriptsRootRaw = cfg.CLAUDE_CODE_SCRIPTS_DIR || joinPath(repoRoot, "agent-scripts");
  const scriptsRoot = resolvePath(scriptsRootRaw); // accepts absolute or repo-relative
  const safeSymbol = input.symbol.replace(/[^A-Za-z0-9_-]/g, "_");
  const tickScriptsDir = joinPath(scriptsRoot, `${safeSymbol}-${input.runId}`);
  // Shared library folder for ad-hoc scripts the agent decides are worth
  // keeping across ticks. Sibling of every per-tick dir; agent reaches it
  // via `../_lib/` from its cwd.
  const sharedLibDir = joinPath(scriptsRoot, "_lib");
  try { mkdirSync(tickScriptsDir, { recursive: true }); } catch { /* exists */ }
  try { mkdirSync(sharedLibDir, { recursive: true }); } catch { /* exists */ }

  // The agent's cwd is tickScriptsDir, so any relative paths inside the
  // source .mcp.json (e.g. "trading-agent/dist/index.js") would resolve
  // against that folder and fail. Materialize an effective .mcp.json with
  // absolute paths into the tick folder and point the CLI at that copy.
  const effectiveMcpPath = materializeEffectiveMcpConfig(mcpConfigPath, tickScriptsDir);

  // Stage 0.4e bugfix (2026-05-18): write the system prompt to a file and
  // pass `--system-prompt-file <path>` rather than inlining it as a CLI
  // arg. v2.9 = ~30 KB, v3.0 = ~40 KB; both bump up against Windows'
  // 32 KB CreateProcess command-line limit, and v3.0 was throwing
  // ENAMETOOLONG on every tick after we flipped AGENT_SETUP_INTERFACE to
  // "tools". File-based passing is robust regardless of prompt length.
  const systemPromptFile = joinPath(tickScriptsDir, "system-prompt.txt");
  writeFileSync(systemPromptFile, systemPrompt, "utf8");

  const claudeArgs = [
    // -p without an argument: claude reads the user prompt from stdin.
    // This avoids ENAMETOOLONG on Windows where cmd.exe limits cmd lines to 8191 chars.
    "-p",
    "--system-prompt-file", systemPromptFile,
    // stream-json emits one JSON event per line in real time (assistant text,
    // tool_use, tool_result, result). The runner tees this to a per-tick log
    // file so an optional debug window can live-tail every step the agent
    // takes — mirroring what the interactive Ink UI shows. --verbose is
    // mandatory for stream-json under --print.
    "--output-format", "stream-json",
    "--verbose",
    "--mcp-config", effectiveMcpPath,
    // Allow the agent to read files from the repo root even though its cwd
    // is the per-tick scripts folder. Without this, Read tool calls against
    // repo-relative paths would fail.
    "--add-dir", repoRoot,
    "--model", cfg.CLAUDE_CODE_MODEL,
    "--max-turns", String(input.limits.maxTurns),
    // Allow Claude Code to call all MCP tools and bash without interactive
    // permission prompts.  Only needed when BashTool is in use; MCP tool calls
    // go through the server's own permission model and are unaffected by this.
    "--dangerously-skip-permissions",
  ];

  // ── Per-tick debug log (always written; window opening is opt-in) ───
  const logDir = joinPath(tmpdir(), "claude-code-runs");
  try { mkdirSync(logDir, { recursive: true }); } catch { /* exists */ }
  const debugLogFile = joinPath(
    logDir,
    `${input.symbol.replace(/[^A-Za-z0-9_-]/g, "_")}-${input.runId}-${Date.now()}.log`,
  );

  log.info("claudeCodeRunner: spawning claude", {
    symbol: input.symbol,
    runId: input.runId,
    promptVersion: promptVersion,
    mcpConfigPath,
    model: cfg.CLAUDE_CODE_MODEL,
    maxTurns: input.limits.maxTurns,
    debugLogFile,
    debugWindow: cfg.CLAUDE_CODE_DEBUG_WINDOW,
    tickScriptsDir,
  });

  // ── Spawn ───────────────────────────────────────────────────────────
  let runResult: RunResult;
  try {
    runResult = await runProcess(claudeCliPath, claudeArgs, {
      timeoutMs: input.limits.wallClockMs,
      stdinData: userMessage,
      env: {
        ...buildChildEnv(cfg),
        // Surfaced for any ad-hoc Python/shell script the agent writes
        // via Bash. The system prompt documents these names so scripts
        // can locate the zCli helper and shared lib without hardcoding.
        TRADING_AGENT_REPO: repoRoot,
        AGENT_TICK_DIR: tickScriptsDir,
        AGENT_LIB_DIR: sharedLibDir,
        AGENT_SYMBOL: input.symbol,
        AGENT_RUN_ID: input.runId,
      },
      cwd: tickScriptsDir,
      debugLogFile,
      debugWindow: cfg.CLAUDE_CODE_DEBUG_WINDOW,
      debugWindowTitle: `Claude ${input.symbol} ${input.runId}`,
    });
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const msg = (err as Error).message;
    log.error("claudeCodeRunner: spawn failed", { symbol: input.symbol, runId: input.runId, error: msg });
    input.trace.emit({
      kind: "tick_end",
      ts: ts(),
      runId: input.runId,
      symbol: input.symbol,
      outcome: "error",
      reason: msg,
      totalTurns: 0,
      totalTools: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalUsdCost: 0,
      durationMs,
    });
    return { kind: "error", message: msg, ...blankTotals(durationMs) };
  }

  const durationMs = Date.now() - startedAt;

  // ── Parse output ────────────────────────────────────────────────────
  // stream-json emits one JSON object per line; we want the final
  // {"type":"result", ...} event which carries the assistant text + totals.
  const jsonResult: ClaudeJsonResult = parseStreamJsonResult(runResult.stdout);
  if (jsonResult.type === "unknown") {
    log.warn("claudeCodeRunner: no result event in stream-json output", {
      symbol: input.symbol,
      runId: input.runId,
      exitCode: runResult.exitCode,
      stdoutSnippet: runResult.stdout.slice(-300),
      stderrSnippet: runResult.stderr.slice(0, 300),
      debugLogFile,
    });
  }

  const costUsd = jsonResult.total_cost_usd ?? jsonResult.cost_usd ?? 0;
  const numTurns = jsonResult.num_turns ?? 0;
  // Token usage: prefer the result event's `usage` object (populated by
  // both Claude and Gemini-on-Vertex). Cache-read tokens count toward the
  // input bill so include them in promptTokens.
  const usage = jsonResult.usage ?? {};
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
  const cacheCreationTokens = usage.cache_creation_input_tokens ?? 0;
  const promptTokens = (usage.input_tokens ?? 0) + cacheReadTokens;
  const completionTokens = usage.output_tokens ?? 0;
  // Count tool_use events emitted in stream-json. Cheap regex scan beats
  // re-parsing every line; false positives are essentially impossible because
  // the literal string only appears inside the type field.
  const toolCount = (runResult.stdout.match(/"type":"tool_use"/g) ?? []).length;
  const totals: RunnerTotals = {
    usdCost: costUsd,
    turns: numTurns,
    tools: toolCount,
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheCreationTokens,
    durationMs,
  };

  // ── Error handling ──────────────────────────────────────────────────
  // Trust the result event over the OS exit code: on Windows, the bundled CLI
  // sometimes exits 1 from a benign libuv async-handle-close assertion AFTER
  // emitting a successful result event. If the JSON envelope says success
  // (subtype "success" and no is_error), accept it regardless of exit code.
  // The CLI reports its own success state via subtype + is_error. We trust
  // that over the OS exit code (Windows sometimes exits 1 from a benign libuv
  // async-handle-close assertion AFTER a clean result event). Conversely a
  // subtype of "success" with is_error:true (e.g. provider 404) is still an
  // error and must be surfaced.
  const jsonSaysSuccess = jsonResult.subtype === "success" && jsonResult.is_error !== true;
  const isError = jsonSaysSuccess
    ? false
    : (runResult.exitCode !== 0 || jsonResult.is_error === true || jsonResult.subtype !== "success");

  if (isError) {
    // Prefer the JSON envelope's own diagnostic (jsonResult.error or
    // jsonResult.result, which often carries the provider error like a
    // 404 model-not-found) over raw stderr — stderr is usually noisy
    // node deprecation warnings on Windows.
    const providerMsg =
      (typeof jsonResult.error === "string" && jsonResult.error.trim()) ? jsonResult.error :
      (typeof jsonResult.result === "string" && jsonResult.result.trim()) ? jsonResult.result :
      "";
    const msg = providerMsg
      ? providerMsg.slice(0, 500)
      : `claude exited with code ${runResult.exitCode}` +
        (runResult.stderr ? `: ${runResult.stderr.slice(0, 300)}` : "");
    log.warn("claudeCodeRunner: claude returned error", {
      symbol: input.symbol,
      runId: input.runId,
      subtype: jsonResult.subtype,
      message: msg,
    });
    input.trace.emit({
      kind: "tick_end",
      ts: ts(),
      runId: input.runId,
      symbol: input.symbol,
      outcome: "error",
      reason: msg,
      totalTurns: numTurns,
      totalTools: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalUsdCost: costUsd,
      durationMs,
    });
    return { kind: "error", message: msg, ...totals };
  }

  const finalText = jsonResult.result ?? "";

  // ── Parse envelope ──────────────────────────────────────────────────
  const parsed = parseAgentEnvelope(finalText);

  if (parsed.ok) {
    input.trace.emit({
      kind: "envelope_parsed",
      ts: ts(),
      runId: input.runId,
      armedCount: parsed.envelope.armedSetups.length,
      mutationCount: parsed.envelope.setupMutations.length,
      hasImmediate: parsed.envelope.immediateAction != null,
      uncertaintyFlags: parsed.envelope.uncertaintyFlags,
    });
    input.trace.emit({
      kind: "tick_end",
      ts: ts(),
      runId: input.runId,
      symbol: input.symbol,
      outcome: "ok",
      totalTurns: numTurns,
      totalTools: toolCount,
      totalPromptTokens: promptTokens,
      totalCompletionTokens: completionTokens,
      totalUsdCost: costUsd,
      durationMs,
    });
    return { kind: "ok", envelope: parsed.envelope, ...totals };
  }

  // Envelope failed to parse
  input.trace.emit({
    kind: "envelope_invalid",
    ts: ts(),
    runId: input.runId,
    errors: parsed.errors,
    rawSnippet: finalText.slice(0, 2048),
  });
  input.trace.emit({
    kind: "tick_end",
    ts: ts(),
    runId: input.runId,
    symbol: input.symbol,
    outcome: "rejected",
    reason: parsed.errors[0],
    totalTurns: numTurns,
    totalTools: toolCount,
    totalPromptTokens: promptTokens,
    totalCompletionTokens: completionTokens,
    totalUsdCost: costUsd,
    durationMs,
  });
  return { kind: "envelope_invalid", errors: parsed.errors, raw: finalText, ...totals };
}

// ── Cache warm-up ─────────────────────────────────────────────────────

/**
 * T4 (2026-05-19) — One-shot disposable LLM call at worker boot to populate
 * the Vertex / Gemini implicit prompt cache before the first real tick.
 *
 * Sends the same system prompt the real ticks will use (tools-mode prompt
 * v3.0 when AGENT_SETUP_INTERFACE=tools, else v2.9) with a 3-byte user
 * message ("ok") and zero tools — the goal is purely to push the
 * system-prompt prefix into the cache so the next tick's input bill is
 * reduced by ~50% on the cached portion.
 *
 * Skips automatically when:
 *  - AGENT_MODE !== "claude_code"
 *  - CLAUDE_CODE_CACHE_WARMUP is false
 *
 * Best-effort: any failure (auth, timeout, ENAMETOOLONG) is logged and
 * swallowed; the worker proceeds to start the scheduler regardless.
 */
export async function warmupCache(symbol?: string): Promise<void> {
  const cfg = loadConfig();
  if (cfg.AGENT_MODE !== "claude_code") return;
  if (!cfg.CLAUDE_CODE_CACHE_WARMUP) return;

  const startedAt = Date.now();
  // Pick the same prompt the next tick would use. Default to the global
  // interface; the per-symbol override is irrelevant for cache warming
  // because the system prompt prefix dominates the cacheable bytes.
  const interfaceMode = symbol ? resolveSetupInterface(cfg, symbol) : cfg.AGENT_SETUP_INTERFACE;
  const { prompt: systemPrompt, version: promptVersion } = selectAtlasPrompt(interfaceMode);

  // CLI path resolution mirrors spawnClaudeCode().
  const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const cliPathRaw = cfg.CLAUDE_CODE_CLI_PATH || "./dist/cli.mjs";
  const claudeCliPath = (() => {
    if (!cliPathRaw.includes("/") && !cliPathRaw.includes("\\")) return cliPathRaw;
    if (/^([a-zA-Z]:|\/|\\)/.test(cliPathRaw)) return cliPathRaw;
    return resolvePath(repoRoot, cliPathRaw);
  })();

  // Write system prompt to a tmp file (same ENAMETOOLONG workaround as ticks).
  const warmDir = joinPath(tmpdir(), "claude-code-warmup");
  try { mkdirSync(warmDir, { recursive: true }); } catch { /* exists */ }
  const promptFile = joinPath(warmDir, `system-prompt-${Date.now()}.txt`);
  try {
    writeFileSync(promptFile, systemPrompt, "utf8");
  } catch (err) {
    log.warn("cache_warmup: failed to write system prompt file (skipping)", {
      msg: (err as Error).message,
    });
    return;
  }

  // No --mcp-config, no --add-dir: warm-up runs tool-less and disk-less.
  const args = [
    "-p",
    "--system-prompt-file", promptFile,
    "--output-format", "stream-json",
    "--verbose",
    "--model", cfg.CLAUDE_CODE_MODEL,
    "--max-turns", "1",
    "--dangerously-skip-permissions",
  ];

  log.info("cache_warmup: spawning", {
    symbol: symbol ?? "(global)",
    promptVersion,
    interfaceMode,
    model: cfg.CLAUDE_CODE_MODEL,
    timeoutMs: cfg.CLAUDE_CODE_CACHE_WARMUP_TIMEOUT_MS,
  });

  let runResult: RunResult;
  try {
    runResult = await runProcess(claudeCliPath, args, {
      timeoutMs: cfg.CLAUDE_CODE_CACHE_WARMUP_TIMEOUT_MS,
      stdinData: "ok",
      env: buildChildEnv(cfg),
      cwd: warmDir,
    });
  } catch (err) {
    log.warn("cache_warmup: spawn failed (continuing)", {
      msg: (err as Error).message,
      durationMs: Date.now() - startedAt,
    });
    return;
  }

  const durationMs = Date.now() - startedAt;
  const jsonResult = parseStreamJsonResult(runResult.stdout);
  const costUsd = jsonResult.total_cost_usd ?? jsonResult.cost_usd ?? 0;
  const usage = jsonResult.usage ?? {};
  const cacheCreationTokens = usage.cache_creation_input_tokens ?? 0;
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
  const promptBytes = systemPrompt.length;

  if (jsonResult.type === "unknown" || jsonResult.is_error === true) {
    log.warn("cache_warmup: no successful result event", {
      durationMs,
      exitCode: runResult.exitCode,
      stderrSnippet: runResult.stderr.slice(0, 200),
    });
    return;
  }

  // Cost guard: if the warm-up itself blew past the configured cap, log so
  // operators can disable the toggle. We don't auto-disable here — that
  // would require persisting state — but the warning is clear.
  if (costUsd > cfg.CLAUDE_CODE_CACHE_WARMUP_MAX_USD) {
    log.warn("cache_warmup: cost exceeded cap (consider CLAUDE_CODE_CACHE_WARMUP=0)", {
      costUsd,
      capUsd: cfg.CLAUDE_CODE_CACHE_WARMUP_MAX_USD,
      durationMs,
    });
  }

  log.info("cache_warmup: done", {
    symbol: symbol ?? "(global)",
    promptVersion,
    promptBytes,
    durationMs,
    costUsd,
    cacheCreationTokens,
    cacheReadTokens,
  });
}
