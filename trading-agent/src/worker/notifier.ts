/**
 * Notifier — subscribes to Redis `setups` channel and fans graded setups out
 * to every configured transport:
 *
 *   - Generic webhook  (WEBHOOK_URL)              JSON POST {text, setup}
 *   - Telegram         (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)
 *   - Discord          (DISCORD_WEBHOOK_URL)
 *
 * Filtering by grade is shared across all transports
 * (`WEBHOOK_MIN_GRADE`, default "A").
 */
import { getSubscriber, channels } from "../db/redis.js";
import { loadConfig, type Config } from "../config/env.js";
import { log } from "../utils/log.js";
import type { AgentEnvelope } from "../agent/contracts/agentEnvelope.js";
import {
  listActiveWatchlist as defaultListActiveWatchlist,
  type ActiveWatchlistRow,
} from "../db/queries.js";
import { getLatestCandleTs as defaultGetLatestCandleTs } from "../db/timescale.js";
import type { Timeframe } from "../types.js";

const GRADE_RANK: Record<string, number> = { "A+": 4, "A": 3, "B": 2, "C": 1 };

export interface SetupEvent {
  id: number;
  symbol: string;
  grade?: string;
  /** Optional event kind for verbose-mode routing. Default treated as "armed". */
  kind?: "armed" | "mutated" | "expired" | "triggered";
  /** Optional mutation action (cancel|update). Only present on mutated. */
  action?: string;
  /** Optional reason string for mutations / expiry. */
  reason?: string;
  /** Mutation patch — NEW field values being applied. */
  patch?: Partial<{ stopLoss: number; takeProfit: number; expiresAt: string }> | null;
  /** Pre-mutation snapshot, published by mutation handler so the notifier can
   *  render a before \u2192 after diff without a DB round-trip. */
  prePatch?: { entry?: number | null; stop?: number | null; target?: number | null; rr?: number | null } | null;
  direction?: "long" | "short" | null;
  score?: number;
  tradeClass?: string;
  entry?: number;
  stop?: number;
  target?: number;
  rr?: number;
  narrative?: string;
  /** Optional Claude Code agent envelope. When present and the agent armed
   *  at least one setup, transports append `envelope.analysis` as the
   *  operator note. Set by tick.ts when AGENT_MODE=claude_code. */
  agentEnvelope?: AgentEnvelope | null;
}

/** DI seam for verbose mode \u2014 lets tests inject a stub watchlist loader
 *  without spinning up Postgres. Default uses the real Postgres-backed
 *  `listActiveWatchlist`. */
export interface VerboseDeps {
  listActiveWatchlist: (limit?: number) => Promise<ActiveWatchlistRow[]>;
  /** Returns the latest stored candle timestamp for (symbol, tf); null when
   *  no data is available. Default uses the Timescale candles table. */
  getLatestCandleTs: (symbol: string, tf: Timeframe) => Promise<Date | null>;
}
const defaultVerboseDeps: VerboseDeps = {
  listActiveWatchlist: defaultListActiveWatchlist,
  getLatestCandleTs: defaultGetLatestCandleTs,
};

export interface NotifierTransports {
  webhook?: { url: string };
  telegram?: { botToken: string; chatId: string };
  discord?: { url: string };
}

function fmtPx(n: number | undefined): string {
  if (n === undefined || n === null || Number.isNaN(n)) return "?";
  if (Math.abs(n) >= 100) return n.toFixed(2);
  if (Math.abs(n) >= 10) return n.toFixed(3);
  return n.toFixed(5);
}

export function buildPlainText(event: SetupEvent): string {
  return (
    "\u{1F6A8} " + (event.grade ?? "?") + " " + (event.direction ?? "?").toUpperCase() + " " + event.symbol +
    " @ " + fmtPx(event.entry) +
    " | SL " + fmtPx(event.stop) +
    " | TP " + fmtPx(event.target) +
    " | RR " + (event.rr !== undefined ? event.rr.toFixed(2) : "?") +
    " | score " + (event.score ?? "?") +
    (event.tradeClass ? " | " + event.tradeClass : "")
  );
}

export function buildTelegramMarkdown(event: SetupEvent): string {
  const dir = (event.direction ?? "?").toUpperCase();
  const lines: string[] = [];
  lines.push("*" + (event.grade ?? "?") + " " + dir + " " + event.symbol + "*");
  lines.push("Entry: `" + fmtPx(event.entry) + "`");
  lines.push("SL:    `" + fmtPx(event.stop) + "`");
  lines.push("TP:    `" + fmtPx(event.target) + "`");
  if (event.rr !== undefined) lines.push("RR: " + event.rr.toFixed(2));
  if (event.score !== undefined) lines.push("Score: " + event.score);
  if (event.tradeClass) lines.push("Class: " + event.tradeClass);
  // Append the agent's analysis as the operator note when the agent armed at
  // least one setup (i.e. it concurs with the deterministic TRADE).
  if (event.agentEnvelope && event.agentEnvelope.armedSetups.length > 0
      && event.agentEnvelope.analysis && event.agentEnvelope.analysis.trim().length > 0) {
    lines.push("");
    lines.push("_AI:_ " + event.agentEnvelope.analysis.slice(0, 280));
  }
  return lines.join("\n");
}

export function buildDiscordEmbed(event: SetupEvent): Record<string, unknown> {
  const colorByGrade: Record<string, number> = {
    "A+": 0x00c853,
    "A": 0x64dd17,
    "B": 0xffab00,
    "C": 0xff6d00,
  };
  const color = colorByGrade[event.grade ?? ""] ?? 0x90a4ae;
  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    { name: "Direction", value: (event.direction ?? "?").toUpperCase(), inline: true },
    { name: "Entry", value: fmtPx(event.entry), inline: true },
    { name: "SL", value: fmtPx(event.stop), inline: true },
    { name: "TP", value: fmtPx(event.target), inline: true },
  ];
  if (event.rr !== undefined) fields.push({ name: "RR", value: event.rr.toFixed(2), inline: true });
  if (event.score !== undefined) fields.push({ name: "Score", value: String(event.score), inline: true });
  if (event.tradeClass) fields.push({ name: "Class", value: event.tradeClass, inline: true });
  const description = event.agentEnvelope && event.agentEnvelope.armedSetups.length > 0 && event.agentEnvelope.analysis
    ? event.agentEnvelope.analysis.slice(0, 1024)
    : (event.narrative ?? "");
  return {
    embeds: [{
      title: (event.grade ?? "?") + " setup \u00b7 " + event.symbol,
      description,
      color,
      fields,
      timestamp: new Date().toISOString(),
    }],
  };
}

export function transportsFromConfig(cfg: Config): NotifierTransports {
  const t: NotifierTransports = {};
  if (cfg.WEBHOOK_URL) t.webhook = { url: cfg.WEBHOOK_URL };
  if (cfg.TELEGRAM_BOT_TOKEN && cfg.TELEGRAM_CHAT_ID) {
    t.telegram = { botToken: cfg.TELEGRAM_BOT_TOKEN, chatId: cfg.TELEGRAM_CHAT_ID };
  }
  if (cfg.DISCORD_WEBHOOK_URL) t.discord = { url: cfg.DISCORD_WEBHOOK_URL };
  return t;
}

export async function dispatchSetup(event: SetupEvent, transports: NotifierTransports): Promise<void> {
  const tasks: Promise<void>[] = [];
  if (transports.webhook) tasks.push(postWebhook(event, transports.webhook.url));
  if (transports.telegram) tasks.push(postTelegram(event, transports.telegram.botToken, transports.telegram.chatId));
  if (transports.discord) tasks.push(postDiscord(event, transports.discord.url));
  await Promise.all(tasks);
}

export async function startNotifier(verboseDeps: Partial<VerboseDeps> = {}): Promise<void> {
  const cfg = loadConfig();
  const mergedDeps: VerboseDeps = { ...defaultVerboseDeps, ...verboseDeps };
  const transports = transportsFromConfig(cfg);
  const enabled = Object.keys(transports);
  if (enabled.length === 0) {
    log.info("notifier disabled \u2014 no transport configured (set WEBHOOK_URL, TELEGRAM_BOT_TOKEN+TELEGRAM_CHAT_ID, or DISCORD_WEBHOOK_URL)");
    return;
  }
  const sub = getSubscriber();
  await sub.subscribe(channels.setups);
  log.info("notifier subscribed", {
    channel: channels.setups,
    minGrade: cfg.WEBHOOK_MIN_GRADE,
    transports: enabled,
    verbose: cfg.NOTIFY_VERBOSE,
  });

  sub.on("message", async (channel: string, payload: string) => {
    if (channel !== channels.setups) return;
    let event: SetupEvent;
    try {
      event = JSON.parse(payload);
    } catch (err) {
      log.warn("notifier bad payload", { msg: (err as Error).message });
      return;
    }

    // ── Verbose mode (NOTIFY_VERBOSE=true) ────────────────────────────
    // Send every armed/mutated/expired event to Telegram with a Changed
    // diff + Active Watchlist snapshot. Skips the grade gate entirely.
    // Other transports (webhook/discord) still respect the grade gate
    // and only see armed-style events with a grade field.
    if (cfg.NOTIFY_VERBOSE && transports.telegram) {
      try {
        await dispatchVerboseTelegram(event, transports.telegram, mergedDeps);
      } catch (err) {
        log.error("notifier verbose dispatch failed", {
          msg: (err as Error).message,
          symbol: event.symbol,
          kind: event.kind,
        });
      }
    }

    // ── Legacy quiet path (default) ───────────────────────────────────
    // Honour WEBHOOK_MIN_GRADE; only fires for events with a grade field
    // (i.e. armed). Mutated/expired without a grade silently drop here.
    const minRank = GRADE_RANK[cfg.WEBHOOK_MIN_GRADE] ?? 3;
    const eventRank = GRADE_RANK[event.grade ?? ""] ?? 0;
    if (eventRank < minRank) return;

    // In verbose mode, Telegram already got a richer message above \u2014
    // suppress the legacy Telegram dispatch to avoid duplicates.
    const legacyTransports: NotifierTransports = cfg.NOTIFY_VERBOSE
      ? { webhook: transports.webhook, discord: transports.discord }
      : transports;
    try {
      await dispatchSetup(event, legacyTransports);
    } catch (err) {
      log.error("notifier dispatch failed", { msg: (err as Error).message, symbol: event.symbol });
    }
  });
}

async function postWebhook(event: SetupEvent, url: string): Promise<void> {
  const body = { text: buildPlainText(event), setup: event };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) log.warn("webhook non-200", { status: res.status, symbol: event.symbol });
    else log.info("webhook delivered", { symbol: event.symbol, grade: event.grade });
  } catch (err) {
    log.error("webhook failed", { msg: (err as Error).message, symbol: event.symbol });
  }
}

async function postTelegram(event: SetupEvent, botToken: string, chatId: string): Promise<void> {
  const url = "https://api.telegram.org/bot" + botToken + "/sendMessage";
  const body = {
    chat_id: chatId,
    text: buildTelegramMarkdown(event),
    parse_mode: "Markdown",
    disable_web_page_preview: true,
  };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) log.warn("telegram non-200", { status: res.status, symbol: event.symbol });
    else log.info("telegram delivered", { symbol: event.symbol, grade: event.grade });
  } catch (err) {
    log.error("telegram failed", { msg: (err as Error).message, symbol: event.symbol });
  }
}

async function postDiscord(event: SetupEvent, url: string): Promise<void> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildDiscordEmbed(event)),
    });
    if (!res.ok) log.warn("discord non-2xx", { status: res.status, symbol: event.symbol });
    else log.info("discord delivered", { symbol: event.symbol, grade: event.grade });
  } catch (err) {
    log.error("discord failed", { msg: (err as Error).message, symbol: event.symbol });
  }
}

// ── Verbose Telegram pipeline ─────────────────────────────────────────
// Triggered when NOTIFY_VERBOSE=true. Sends a self-contained HTML message
// per event with two sections:
//   1. "Changed" \u2014 field-level diff for the event (pre \u2192 post for mutations,
//      initial values for armed, just a marker for expired).
//   2. "Active Watchlist" \u2014 snapshot of every armed/triggered_open setup,
//      mirroring the dashboard's panel exactly.
// Skips the WEBHOOK_MIN_GRADE filter; sends ALL armed/mutated/expired.

const PIP_BY_SYMBOL = (symbol: string): number => {
  // Returns the multiplier that converts a price delta to pips.
  // JPY pairs \u2192 100 (2nd decimal); others \u2192 10000 (4th decimal).
  return symbol.toUpperCase().includes("JPY") ? 100 : 10000;
};

function pipDelta(symbol: string, before: number | null | undefined, after: number | null | undefined): string {
  if (before == null || after == null || !Number.isFinite(before) || !Number.isFinite(after)) return "";
  const pips = (after - before) * PIP_BY_SYMBOL(symbol);
  const rounded = Math.round(pips * 10) / 10;
  if (rounded === 0) return "(\u00b10p)";
  const sign = rounded > 0 ? "+" : "";
  return `(${sign}${rounded}p)`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function padRight(s: string, n: number): string {
  if (s.length >= n) return s.slice(0, n);
  return s + " ".repeat(n - s.length);
}

function ageMinutes(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "?";
  const diffMs = Date.now() - t;
  const mins = Math.max(0, Math.floor(diffMs / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24}h`;
}

interface DiffLine {
  label: string;
  before?: number | null;
  after?: number | null;
  /** Optional pip annotation override (skipped for non-price fields like RR). */
  isPrice?: boolean;
}

// ── Box-drawing helpers ───────────────────────────────────────────────
// Telegram messages support only a small HTML subset (no <table>). The
// only way to render a visible table with borders is to draw it with
// Unicode box-drawing characters inside a <pre> block (monospace).

/**
 * Wrap content lines in a single bordered box. `dividerAt` is a set of
 * 0-based row indices AFTER which a horizontal separator should be drawn
 * (i.e. group dividers for multiple cards inside one box).
 */
function boxLines(lines: string[], dividerAt: Set<number> = new Set()): string {
  if (lines.length === 0) return "";
  const width = Math.max(...lines.map((l) => l.length));
  const horiz = "\u2500".repeat(width + 2);
  const top = "\u250C" + horiz + "\u2510";
  const bot = "\u2514" + horiz + "\u2518";
  const sep = "\u251C" + horiz + "\u2524";
  const out: string[] = [top];
  lines.forEach((l, i) => {
    out.push("\u2502 " + padRight(l, width) + " \u2502");
    if (dividerAt.has(i) && i < lines.length - 1) out.push(sep);
  });
  out.push(bot);
  return out.join("\n");
}

/**
 * Two-column bordered table: [label | value]. Auto-sizes each column.
 * If `headers` is supplied, renders a header row separated by a divider.
 *   ┌───────┬──────────────────────┐
 *   │ Field │ Change               │
 *   ├───────┼──────────────────────┤
 *   │ SL    │ 1.0830 → 1.0835 (+5p)│
 *   │ TP    │ 1.0890               │
 *   └───────┴──────────────────────┘
 */
function box2Col(
  rows: Array<{ label: string; value: string }>,
  headers?: { label: string; value: string },
): string {
  if (rows.length === 0) return "";
  const allLabels = headers ? [headers.label, ...rows.map((r) => r.label)] : rows.map((r) => r.label);
  const allValues = headers ? [headers.value, ...rows.map((r) => r.value)] : rows.map((r) => r.value);
  const lw = Math.max(...allLabels.map((s) => s.length));
  const vw = Math.max(...allValues.map((s) => s.length));
  const hL = "\u2500".repeat(lw + 2);
  const hV = "\u2500".repeat(vw + 2);
  const top = "\u250C" + hL + "\u252C" + hV + "\u2510";
  const sep = "\u251C" + hL + "\u253C" + hV + "\u2524";
  const bot = "\u2514" + hL + "\u2534" + hV + "\u2518";
  const fmt = (l: string, v: string): string =>
    "\u2502 " + padRight(l, lw) + " \u2502 " + padRight(v, vw) + " \u2502";
  const out: string[] = [top];
  if (headers) {
    out.push(fmt(headers.label, headers.value));
    out.push(sep);
  }
  for (const r of rows) out.push(fmt(r.label, r.value));
  out.push(bot);
  return out.join("\n");
}

function renderDiffSection(symbol: string, lines: DiffLine[]): string {
  const rows = lines
    .filter((l) => l.after !== undefined && l.after !== null && !Number.isNaN(Number(l.after)))
    .map((l) => {
      const after = fmtPx(l.after as number);
      const before = l.before == null || Number.isNaN(Number(l.before)) ? null : fmtPx(l.before as number);
      const arrow = before == null ? "" : `${before} \u2192 `;
      const pip = l.isPrice && before != null ? " " + pipDelta(symbol, l.before, l.after) : "";
      return { label: l.label, value: `${arrow}${after}${pip}`.trim() };
    });
  if (rows.length === 0) return "(no fields changed)";
  return box2Col(rows, { label: "Field", value: "Change" });
}

export function buildActiveWatchlistTable(
  rows: ActiveWatchlistRow[],
  lastBarByMap?: Map<string, Date | null>,
): string {
  if (rows.length === 0) return "(watchlist empty)";
  // Card-per-setup, 3-4 lines each, all inside one bordered box with a
  // horizontal divider between cards. This pattern stays readable on
  // narrow Telegram mobile widths (no horizontal scroll).
  //
  //   ┌──────────────────────────┐
  //   │ GBP/USD  long  A   0m    │
  //   │ E  1.33860   SL 1.33770  │
  //   │ TP 1.34040   RR 2.00     │
  //   │ bar 19 May 20:10 IST     │
  //   ├──────────────────────────┤
  //   │ USD/JPY  long  A   20m   │
  //   │ ...                      │
  //   └──────────────────────────┘
  const lines: string[] = [];
  const dividers = new Set<number>();
  rows.forEach((r, idx) => {
    const sym = padRight(r.symbol, 8);
    const side = padRight((r.direction ?? "?").slice(0, 5), 5);
    const gr = padRight(r.grade ?? "?", 2);
    const age = ageMinutes(r.ts);
    const entry = padRight(fmtPx(r.entry ?? undefined), 8);
    const sl = padRight(fmtPx(r.stop ?? undefined), 8);
    const tp = padRight(fmtPx(r.target ?? undefined), 8);
    const rr = r.rr != null ? r.rr.toFixed(2) : "?";
    lines.push(`${sym} ${side} ${gr}  ${padRight(age, 5)}`);
    lines.push(`E  ${entry}  SL ${sl}`);
    lines.push(`TP ${tp}  RR ${rr}`);
    const bar = lastBarByMap?.get(r.symbol);
    if (bar) lines.push(`bar ${formatIst(bar)}`);
    if (idx < rows.length - 1) dividers.add(lines.length - 1);
  });
  return boxLines(lines, dividers);
}

/** Format a Date as "DD MMM HH:MM IST" using Asia/Kolkata. */
function formatIst(d: Date): string {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return "?";
  // en-GB gives `19 May`; we append HH:MM ourselves to keep it compact.
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")} ${get("month")} ${get("hour")}:${get("minute")} IST`;
}

export function buildVerboseTelegramHtml(
  event: SetupEvent,
  active: ActiveWatchlistRow[],
  lastBarByMap?: Map<string, Date | null>,
): string {
  const kind = (event.kind ?? "armed") as "armed" | "mutated" | "expired" | "triggered";
  const sym = escapeHtml(event.symbol);
  const id = `#${event.id}`;
  // Prefer event grade; fall back to the active-watchlist row for the same id.
  const fromActive = active.find((r) => r.id === event.id);
  const grade = event.grade ?? fromActive?.grade ?? "?";
  const dir = (event.direction ?? fromActive?.direction ?? "?").toUpperCase();

  let icon: string;
  let kindLabel: string;
  switch (kind) {
    case "mutated":
      icon = "\u{1F527}"; // wrench
      kindLabel = "MUTATED";
      break;
    case "expired":
      icon = "\u274C"; // cross mark
      kindLabel = "EXPIRED";
      break;
    case "triggered":
      icon = "\u{1F3AF}"; // bullseye
      kindLabel = "TRIGGERED";
      break;
    default:
      icon = "\u{1F195}"; // NEW
      kindLabel = "ARMED";
  }

  const headerLine1 = `${icon} <b>${kindLabel}</b>  ${sym}  ${id}  (${escapeHtml(grade)}/${escapeHtml(dir)})`;
  const subParts: string[] = [];
  if (event.action) subParts.push(`action: <i>${escapeHtml(event.action)}</i>`);
  if (event.reason) subParts.push(`reason: ${escapeHtml(event.reason)}`);
  const eventBar = lastBarByMap?.get(event.symbol);
  if (eventBar) subParts.push(`bar: ${escapeHtml(formatIst(eventBar))}`);
  const headerLine2 = subParts.length > 0 ? subParts.join(" \u00b7 ") : "";

  // Build the Changed section per kind.
  let changedBlock: string;
  if (kind === "mutated") {
    const pre = event.prePatch ?? {};
    const newStop = event.patch?.stopLoss;
    const newTarget = event.patch?.takeProfit;
    // Recompute post-rr when possible for the diff (the mutation handler
    // already wrote it to DB, but we don't have direction here in all cases).
    let postRr: number | null = null;
    const entry = pre.entry ?? event.entry ?? null;
    const stopFinal = newStop ?? pre.stop ?? null;
    const targetFinal = newTarget ?? pre.target ?? null;
    if (entry != null && stopFinal != null && targetFinal != null && event.direction) {
      const isLong = event.direction === "long";
      const reward = Math.abs(targetFinal - entry);
      const risk = isLong ? entry - stopFinal : stopFinal - entry;
      postRr = risk > 0 ? +(reward / risk).toFixed(2) : 0;
    }
    const diffLines: DiffLine[] = [];
    if (newStop !== undefined) diffLines.push({ label: "SL", before: pre.stop ?? null, after: newStop, isPrice: true });
    if (newTarget !== undefined) diffLines.push({ label: "TP", before: pre.target ?? null, after: newTarget, isPrice: true });
    if (postRr != null && pre.rr != null && Math.abs(postRr - pre.rr) >= 0.01) {
      diffLines.push({ label: "RR", before: pre.rr, after: postRr });
    }
    if (diffLines.length === 0 && event.action === "cancel") {
      changedBlock = "cancelled";
    } else {
      changedBlock = renderDiffSection(event.symbol, diffLines);
    }
  } else if (kind === "expired" || kind === "triggered") {
    // No field diff; one-liner.
    changedBlock = kind === "expired" ? "setup expired" : "entry touched \u2014 trade open";
  } else {
    // armed \u2014 show initial values as the Changed block.
    const initial: DiffLine[] = [
      { label: "E", after: event.entry ?? null, isPrice: true },
      { label: "SL", after: event.stop ?? null, isPrice: true },
      { label: "TP", after: event.target ?? null, isPrice: true },
    ];
    if (event.rr != null) initial.push({ label: "RR", after: event.rr });
    changedBlock = renderDiffSection(event.symbol, initial);
  }

  const waiting = active.filter((r) => r.status === "armed");
  const triggered = active.filter((r) => r.status === "triggered_open");
  const parts: string[] = [];
  parts.push(headerLine1);
  if (headerLine2) parts.push(headerLine2);
  parts.push("");
  parts.push("\u25BC <b>Changed</b>");
  parts.push("<pre>" + escapeHtml(changedBlock) + "</pre>");
  // Two separate sections so the user can tell at a glance which setups
  // are still waiting for entry vs already in a live trade.
  parts.push("\u25BC <b>Waiting</b> (" + waiting.length + ")");
  parts.push("<pre>" + escapeHtml(buildActiveWatchlistTable(waiting, lastBarByMap)) + "</pre>");
  parts.push("\u25BC <b>Triggered</b> (" + triggered.length + ")");
  parts.push("<pre>" + escapeHtml(buildActiveWatchlistTable(triggered, lastBarByMap)) + "</pre>");
  return parts.join("\n");
}

async function postTelegramHtml(text: string, botToken: string, chatId: string, ctx: { symbol: string; kind?: string }): Promise<void> {
  const url = "https://api.telegram.org/bot" + botToken + "/sendMessage";
  const body = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      log.warn("telegram verbose non-200", { status: res.status, symbol: ctx.symbol, kind: ctx.kind, body: errText.slice(0, 200) });
    } else {
      log.info("telegram verbose delivered", { symbol: ctx.symbol, kind: ctx.kind });
    }
  } catch (err) {
    log.error("telegram verbose failed", { msg: (err as Error).message, symbol: ctx.symbol, kind: ctx.kind });
  }
}

export async function dispatchVerboseTelegram(
  event: SetupEvent,
  telegram: { botToken: string; chatId: string },
  deps: VerboseDeps = defaultVerboseDeps,
): Promise<void> {
  const active = await deps.listActiveWatchlist(100).catch((err) => {
    log.warn("verbose notifier: watchlist fetch failed", { msg: (err as Error).message });
    return [] as ActiveWatchlistRow[];
  });
  // Fetch latest 5min candle ts per unique symbol (event + watchlist) so we
  // can show "what bar did the validator just look at?" in IST. We use 5min
  // because that's the default entry timeframe; failures degrade gracefully
  // to "no bar line".
  const symbols = new Set<string>([event.symbol, ...active.map((r) => r.symbol)]);
  const lastBarByMap = new Map<string, Date | null>();
  await Promise.all(
    [...symbols].map(async (s) => {
      try {
        const ts = await deps.getLatestCandleTs(s, "5min" as Timeframe);
        lastBarByMap.set(s, ts);
      } catch (err) {
        log.warn("verbose notifier: latest-bar fetch failed", { symbol: s, msg: (err as Error).message });
      }
    }),
  );
  const text = buildVerboseTelegramHtml(event, active, lastBarByMap);
  await postTelegramHtml(text, telegram.botToken, telegram.chatId, { symbol: event.symbol, kind: event.kind });
}
