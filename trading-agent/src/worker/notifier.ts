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

const GRADE_RANK: Record<string, number> = { "A+": 4, "A": 3, "B": 2, "C": 1 };

export interface SetupEvent {
  id: number;
  symbol: string;
  grade?: string;
  direction: "long" | "short";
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
    "\u{1F6A8} " + (event.grade ?? "?") + " " + event.direction.toUpperCase() + " " + event.symbol +
    " @ " + fmtPx(event.entry) +
    " | SL " + fmtPx(event.stop) +
    " | TP " + fmtPx(event.target) +
    " | RR " + (event.rr !== undefined ? event.rr.toFixed(2) : "?") +
    " | score " + (event.score ?? "?") +
    (event.tradeClass ? " | " + event.tradeClass : "")
  );
}

export function buildTelegramMarkdown(event: SetupEvent): string {
  const dir = event.direction.toUpperCase();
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
    { name: "Direction", value: event.direction.toUpperCase(), inline: true },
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

export async function startNotifier(): Promise<void> {
  const cfg = loadConfig();
  const transports = transportsFromConfig(cfg);
  const enabled = Object.keys(transports);
  if (enabled.length === 0) {
    log.info("notifier disabled \u2014 no transport configured (set WEBHOOK_URL, TELEGRAM_BOT_TOKEN+TELEGRAM_CHAT_ID, or DISCORD_WEBHOOK_URL)");
    return;
  }
  const sub = getSubscriber();
  await sub.subscribe(channels.setups);
  log.info("notifier subscribed", { channel: channels.setups, minGrade: cfg.WEBHOOK_MIN_GRADE, transports: enabled });

  sub.on("message", async (channel: string, payload: string) => {
    if (channel !== channels.setups) return;
    let event: SetupEvent;
    try {
      event = JSON.parse(payload);
    } catch (err) {
      log.warn("notifier bad payload", { msg: (err as Error).message });
      return;
    }
    const minRank = GRADE_RANK[cfg.WEBHOOK_MIN_GRADE] ?? 3;
    const eventRank = GRADE_RANK[event.grade ?? ""] ?? 0;
    if (eventRank < minRank) return;
    await dispatchSetup(event, transports);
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

