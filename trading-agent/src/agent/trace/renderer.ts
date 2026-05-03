/**
 * Atlas v2 — terminal renderer for agent trace events.
 *
 * Subscribes to an `AgentTraceEmitter` and writes a Claude-Code-style
 * hierarchical trace to a sink (stdout by default). Two modes:
 *
 *   - TTY: ANSI colours + box-drawing chars + streaming `thinking:` text.
 *   - Non-TTY: plain ASCII fallback (works in journalctl / piped logs).
 *
 * Verbosity levels (hard-coded to "normal" by the worker today;
 *   silent    — emits nothing
 *   compact   — one line per turn + final summary
 *   normal    — full hierarchical tree (default)
 *   verbose   — also dumps tool args + truncated tool results
 *   debug     — full tool results, full model thinking, full envelope
 *
 * Concurrent symbols are differentiated by a `[SYM ab12cd]` prefix on
 * every line so streams stay readable when 3+ ticks run in parallel.
 *
 * The renderer is stateful — it tracks per-runId in-progress state to
 * draw correct tree branches. Tests can supply a fake sink and assert on
 * exact string output.
 */
import type {
  AgentTraceEmitter,
  AgentTraceEvent,
  AgentTraceListener,
} from "./events.js";

export type TraceLevel = "silent" | "compact" | "normal" | "verbose" | "debug";

export interface TerminalRendererOpts {
  /** Where to write lines. Defaults to `process.stdout.write`. */
  sink?: (line: string) => void;
  /** Render with ANSI colours + box-drawing. Defaults to `process.stdout.isTTY`. */
  tty?: boolean;
  /** Verbosity. Defaults to "normal". */
  level?: TraceLevel;
  /** Truncation cap for any single field rendered in verbose mode. */
  fieldMaxBytes?: number;
}

interface RunState {
  symbol: string;
  shortRun: string;
  /** Track current turn so we can render tree continuation chars. */
  turn: number;
  /** Buffer streaming model text so we render it on one logical line. */
  thinkingBuf: string;
  thinkingFlushed: boolean;
}

const ANSI = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  bold: "\u001b[1m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  blue: "\u001b[34m",
  magenta: "\u001b[35m",
  cyan: "\u001b[36m",
  gray: "\u001b[90m",
};

function shortRunId(runId: string): string {
  // Last 6 chars; pad if needed. Stable per-tick prefix for interleaving.
  const tail = runId.length >= 6 ? runId.slice(-6) : runId.padStart(6, "x");
  return tail;
}

function truncateField(value: unknown, maxBytes: number): string {
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    s = String(value);
  }
  if (s.length <= maxBytes) return s;
  const cut = s.slice(0, maxBytes);
  return `${cut}…(${s.length - maxBytes} bytes truncated)`;
}

export interface TerminalRenderer {
  /** Subscribe to an emitter. Returns the unsubscribe fn. */
  attach(emitter: AgentTraceEmitter): () => void;
}

export function createTerminalRenderer(
  opts: TerminalRendererOpts = {},
): TerminalRenderer {
  const sink = opts.sink ?? ((s: string) => process.stdout.write(s));
  const tty =
    opts.tty ??
    (typeof process !== "undefined" &&
      process.stdout &&
      Boolean((process.stdout as NodeJS.WriteStream).isTTY));
  const level: TraceLevel = opts.level ?? "normal";
  const fieldMaxBytes = opts.fieldMaxBytes ?? 2048;

  const runs = new Map<string, RunState>();

  const c = (code: keyof typeof ANSI, text: string): string =>
    tty ? `${ANSI[code]}${text}${ANSI.reset}` : text;

  const branch = tty ? "├─" : "|-";
  const last = tty ? "└─" : "`-";
  const trunk = tty ? "│" : "|";

  function prefix(runId: string): string {
    const r = runs.get(runId);
    if (!r) return "";
    return c("gray", `[${r.symbol} ${r.shortRun}] `);
  }

  function flushThinking(runId: string): void {
    const r = runs.get(runId);
    if (!r || !r.thinkingBuf || r.thinkingFlushed) return;
    const txt = r.thinkingBuf.replace(/\s+$/, "");
    if (txt) {
      const line = `${prefix(runId)}  ${trunk}   ${c(
        "dim",
        `thinking: "${truncateField(txt, fieldMaxBytes)}"`,
      )}\n`;
      sink(line);
    }
    r.thinkingBuf = "";
    r.thinkingFlushed = true;
  }

  function handle(event: AgentTraceEvent): void {
    if (level === "silent") return;

    switch (event.kind) {
      case "tick_start": {
        runs.set(event.runId, {
          symbol: event.symbol,
          shortRun: shortRunId(event.runId),
          turn: 0,
          thinkingBuf: "",
          thinkingFlushed: true,
        });
        const head = c("bold", "▸ tick");
        const sym = c("cyan", event.symbol);
        const meta = c(
          "gray",
          `run=${event.runId.slice(-12)}  agent=${event.agentMode}  model=${event.model}`,
        );
        sink(`${prefix(event.runId)}${head} ${sym}  ${meta}\n`);
        return;
      }

      case "context_built": {
        if (level === "compact") return;
        const line = `${prefix(event.runId)}  ${branch} ${c(
          "green",
          "context built",
        )}  evidence=${event.evidenceCount}  candles=${event.candleCount}  tokens≈${event.approxTokens.toLocaleString()}  HTF=${event.layers.htf}/MTF=${event.layers.mtf}/LTF=${event.layers.ltf}\n`;
        sink(line);
        return;
      }

      case "turn_start": {
        const r = runs.get(event.runId);
        if (r) {
          r.turn = event.turn;
          r.thinkingBuf = "";
          r.thinkingFlushed = false;
        }
        const line = `${prefix(event.runId)}  ${branch} ${c(
          "blue",
          `turn ${event.turn}`,
        )} → ${c("magenta", event.model)}\n`;
        sink(line);
        return;
      }

      case "model_text_delta": {
        if (level === "compact") return;
        const r = runs.get(event.runId);
        if (!r) return;
        r.thinkingBuf += event.delta;
        r.thinkingFlushed = false;
        // We DON'T flush per-delta — that's what TTY streaming would do
        // but it requires line-rewrites to be readable. For now we batch
        // until the next event.
        return;
      }

      case "tool_call": {
        flushThinking(event.runId);
        if (level === "compact") return;
        const args =
          level === "verbose" || level === "debug"
            ? `(${truncateField(event.args, fieldMaxBytes)})`
            : "";
        const line = `${prefix(event.runId)}  ${trunk}   ${c(
          "yellow",
          "↪ call",
        )} ${c("bold", event.toolName)}${args}\n`;
        sink(line);
        return;
      }

      case "tool_result": {
        if (level === "compact") return;
        const status = event.ok ? c("green", "✓") : c("red", "✗");
        const ms = c("gray", `${event.durationMs}ms`);
        const tail =
          !event.ok && event.error
            ? `  ${c("red", truncateField(event.error, 200))}`
            : level === "verbose" || level === "debug"
              ? event.result !== undefined
                ? `  ${c("dim", truncateField(event.result, fieldMaxBytes))}`
                : ""
              : "";
        const line = `${prefix(event.runId)}  ${trunk}   ${status} ${event.toolName} ${ms}${tail}\n`;
        sink(line);
        return;
      }

      case "turn_end": {
        flushThinking(event.runId);
        if (level === "compact") {
          const line = `${prefix(event.runId)}  ${branch} turn ${event.turn} done  cost=$${event.usdCost.toFixed(4)}  tokens=${event.promptTokens + event.completionTokens}\n`;
          sink(line);
        }
        return;
      }

      case "envelope_parsed": {
        flushThinking(event.runId);
        const flags =
          event.uncertaintyFlags.length > 0
            ? `  flags=[${event.uncertaintyFlags.join(",")}]`
            : "";
        const imm = event.hasImmediate ? c("yellow", "  IMMEDIATE") : "";
        const line = `${prefix(event.runId)}  ${branch} ${c(
          "green",
          "envelope",
        )}  armed=${event.armedCount}  mutations=${event.mutationCount}${imm}${flags}\n`;
        sink(line);
        return;
      }

      case "envelope_invalid": {
        flushThinking(event.runId);
        const errs = event.errors.slice(0, 3).join("; ");
        sink(
          `${prefix(event.runId)}  ${branch} ${c(
            "red",
            "envelope INVALID",
          )}  ${errs}\n`,
        );
        if (level === "verbose" || level === "debug") {
          sink(
            `${prefix(event.runId)}  ${trunk}   ${c(
              "dim",
              truncateField(event.rawSnippet, fieldMaxBytes),
            )}\n`,
          );
        }
        return;
      }

      case "tick_end": {
        const status =
          event.outcome === "ok"
            ? c("green", "done")
            : event.outcome === "skipped"
              ? c("gray", "skipped")
              : event.outcome === "rejected"
                ? c("yellow", "rejected")
                : c("red", "error");
        const reason = event.reason ? `  ${c("dim", event.reason)}` : "";
        sink(
          `${prefix(event.runId)}  ${last} ${status}  turns=${event.totalTurns}  tools=${event.totalTools}  tokens=${(
            event.totalPromptTokens + event.totalCompletionTokens
          ).toLocaleString()}  cost=$${event.totalUsdCost.toFixed(4)}  ms=${event.durationMs}${reason}\n`,
        );
        runs.delete(event.runId);
        return;
      }
    }
  }

  return {
    attach(emitter) {
      const listener: AgentTraceListener = (e) => handle(e);
      return emitter.on(listener);
    },
  };
}
