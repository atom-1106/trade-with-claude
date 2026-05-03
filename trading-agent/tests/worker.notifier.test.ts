import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { _resetConfig } from "../src/config/env.js";

type Handler = (channel: string, payload: string) => void | Promise<void>;
let subscribed: string | null = null;
let handler: Handler | null = null;

vi.mock("../src/db/redis.js", () => ({
  channels: { setups: "setups", bars: "bar_events" },
  getSubscriber: vi.fn(() => ({
    subscribe: vi.fn(async (ch: string) => { subscribed = ch; }),
    on: vi.fn((_evt: string, cb: Handler) => { handler = cb; }),
  })),
}));

describe("worker/notifier", () => {
  let fetchCalls: Array<{ url: string; body: string }> = [];
  let fetchStatus = 200;

  beforeEach(() => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.WEBHOOK_URL = "https://hook.test/notify";
    process.env.WEBHOOK_MIN_GRADE = "A";
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    delete process.env.DISCORD_WEBHOOK_URL;
    _resetConfig();
    subscribed = null;
    handler = null;
    fetchCalls = [];
    fetchStatus = 200;
    vi.resetModules();
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      fetchCalls.push({ url, body: init.body });
      return new Response("", { status: fetchStatus });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.WEBHOOK_URL;
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    delete process.env.DISCORD_WEBHOOK_URL;
  });

  it("is a no-op when no transport is configured", async () => {
    delete process.env.WEBHOOK_URL;
    _resetConfig();
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    expect(subscribed).toBeNull();
    expect(handler).toBeNull();
  });

  it("subscribes to the setups channel when enabled", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    expect(subscribed).toBe("setups");
    expect(handler).toBeTruthy();
  });

  it("ignores messages on other channels", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("other", JSON.stringify({ grade: "A+", direction: "long", symbol: "EUR/USD" }));
    expect(fetchCalls).toHaveLength(0);
  });

  it("swallows bad JSON payloads without throwing", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("setups", "{not json");
    expect(fetchCalls).toHaveLength(0);
  });

  it("filters out events below the minimum grade (C when min is A)", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("setups", JSON.stringify({
      id: 1, symbol: "EUR/USD", grade: "C", direction: "long", entry: 1.1, stop: 1.09, target: 1.12, rr: 2, score: 5,
    }));
    expect(fetchCalls).toHaveLength(0);
  });

  it("delivers A+ events and includes the setup in the body", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("setups", JSON.stringify({
      id: 99, symbol: "EUR/USD", grade: "A+", direction: "long", entry: 1.10000, stop: 1.09500, target: 1.12000, rr: 2.2, score: 8.7, tradeClass: "continuation",
    }));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe("https://hook.test/notify");
    const body = JSON.parse(fetchCalls[0].body);
    expect(body.setup.id).toBe(99);
    expect(body.text).toContain("A+");
    expect(body.text).toContain("EUR/USD");
    expect(body.text).toContain("LONG");
  });

  it("filters events missing a grade (grade absent ranks 0 < min A=3)", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("setups", JSON.stringify({
      id: 1, symbol: "EUR/USD", direction: "long",
    }));
    expect(fetchCalls).toHaveLength(0);
  });

  it("logs but does not throw on non-200 webhook response", async () => {
    fetchStatus = 500;
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("setups", JSON.stringify({
      id: 1, symbol: "EUR/USD", grade: "A", direction: "long",
    }));
    expect(fetchCalls).toHaveLength(1); // still posted, just failed
  });

  it("dispatches to Telegram when bot token + chat id are configured", async () => {
    delete process.env.WEBHOOK_URL;
    process.env.TELEGRAM_BOT_TOKEN = "111:AAA";
    process.env.TELEGRAM_CHAT_ID = "-100123";
    _resetConfig();
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    expect(subscribed).toBe("setups");
    await handler!("setups", JSON.stringify({
      id: 7, symbol: "EUR/USD", grade: "A+", direction: "long",
      entry: 1.10000, stop: 1.09500, target: 1.12000, rr: 2.2, score: 8.7,
    }));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe("https://api.telegram.org/bot111:AAA/sendMessage");
    const body = JSON.parse(fetchCalls[0].body);
    expect(body.chat_id).toBe("-100123");
    expect(body.parse_mode).toBe("Markdown");
    expect(body.text).toContain("*A+ LONG EUR/USD*");
    expect(body.text).toContain("Entry: `1.10000`");
    expect(body.text).toContain("SL:    `1.09500`");
  });

  it("does NOT enable Telegram when only one of token/chatId is set", async () => {
    delete process.env.WEBHOOK_URL;
    process.env.TELEGRAM_BOT_TOKEN = "111:AAA";
    _resetConfig();
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    expect(subscribed).toBeNull();
  });

  it("dispatches a Discord embed when DISCORD_WEBHOOK_URL is set", async () => {
    delete process.env.WEBHOOK_URL;
    process.env.DISCORD_WEBHOOK_URL = "https://discord.com/api/webhooks/abc/xyz";
    _resetConfig();
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("setups", JSON.stringify({
      id: 8, symbol: "GBP/USD", grade: "A", direction: "short",
      entry: 1.27000, stop: 1.27500, target: 1.26000, rr: 2.0, score: 7.4,
      tradeClass: "reversal", narrative: "broke structure",
    }));
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe("https://discord.com/api/webhooks/abc/xyz");
    const body = JSON.parse(fetchCalls[0].body);
    expect(body.embeds).toHaveLength(1);
    expect(body.embeds[0].title).toContain("GBP/USD");
    expect(body.embeds[0].description).toBe("broke structure");
    const fieldNames = body.embeds[0].fields.map((f: { name: string }) => f.name);
    expect(fieldNames).toEqual(expect.arrayContaining(["Direction", "Entry", "SL", "TP", "RR", "Score", "Class"]));
  });

  it("fans out to all configured transports in parallel", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "222:BBB";
    process.env.TELEGRAM_CHAT_ID = "42";
    process.env.DISCORD_WEBHOOK_URL = "https://discord.com/api/webhooks/d/e";
    _resetConfig();
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier();
    await handler!("setups", JSON.stringify({
      id: 9, symbol: "EUR/USD", grade: "A+", direction: "long",
      entry: 1.1, stop: 1.09, target: 1.12, rr: 2, score: 8,
    }));
    const urls = fetchCalls.map((c) => c.url).sort();
    expect(urls).toEqual([
      "https://api.telegram.org/bot222:BBB/sendMessage",
      "https://discord.com/api/webhooks/d/e",
      "https://hook.test/notify",
    ]);
  });
});

describe("worker/notifier formatters", () => {
  it("buildPlainText handles missing optional fields", async () => {
    const { buildPlainText } = await import("../src/worker/notifier.js");
    const txt = buildPlainText({ id: 1, symbol: "EUR/USD", direction: "long", grade: "B" });
    expect(txt).toContain("B LONG EUR/USD");
    expect(txt).toContain("@ ?");
    expect(txt).toContain("SL ?");
    expect(txt).toContain("RR ?");
    expect(txt).toContain("score ?");
  });

  it("buildPlainText picks decimal places by magnitude", async () => {
    const { buildPlainText } = await import("../src/worker/notifier.js");
    expect(buildPlainText({ id: 1, symbol: "EUR/USD", direction: "long", grade: "A", entry: 1.23456 })).toContain("@ 1.23456");
    expect(buildPlainText({ id: 2, symbol: "USD/JPY", direction: "long", grade: "A", entry: 152.34 })).toContain("@ 152.34");
    expect(buildPlainText({ id: 3, symbol: "AAPL",    direction: "long", grade: "A", entry: 18.7654 })).toContain("@ 18.765");
  });

  it("buildDiscordEmbed colors by grade", async () => {
    const { buildDiscordEmbed } = await import("../src/worker/notifier.js");
    const a   = buildDiscordEmbed({ id: 1, symbol: "X", direction: "long", grade: "A+" }) as { embeds: Array<{ color: number }> };
    const c   = buildDiscordEmbed({ id: 2, symbol: "X", direction: "long", grade: "C"  }) as { embeds: Array<{ color: number }> };
    const unk = buildDiscordEmbed({ id: 3, symbol: "X", direction: "long" })             as { embeds: Array<{ color: number }> };
    expect(a.embeds[0].color).toBe(0x00c853);
    expect(c.embeds[0].color).toBe(0xff6d00);
    expect(unk.embeds[0].color).toBe(0x90a4ae);
  });

  it("transportsFromConfig returns only what is fully configured", async () => {
    const { transportsFromConfig } = await import("../src/worker/notifier.js");
    const t1 = transportsFromConfig({ WEBHOOK_URL: "https://w", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1", DISCORD_WEBHOOK_URL: "https://d" } as never);
    expect(Object.keys(t1).sort()).toEqual(["discord", "telegram", "webhook"]);
    const t2 = transportsFromConfig({ TELEGRAM_BOT_TOKEN: "t" } as never);
    expect(t2).toEqual({});
  });

  // ── Envelope-aware rendering (Claude Code agent) ─────────────────────
  const mkEnvelope = (over: Record<string, unknown> = {}) => ({
    schemaVersion: "atlas.v2",
    analysis: "OB tap clean; size 0.5R into Asia liquidity.",
    armedSetups: [{
      symbol: "EUR/USD", direction: "long",
      entry: 1.10, stopLoss: 1.095, takeProfit: 1.12,
      clientSetupId: "x", trigger: { kind: "limit_break" },
      riskRewardR: 2.2, expiresAt: "2026-05-02T18:00:00Z",
      rationale: "OB tap continuation",
    }],
    setupMutations: [],
    closedTrades: [],
    setupReevaluations: [],
    ...over,
  });

  it("buildPlainText is unaffected by agent envelope (uses deterministic line)", async () => {
    const { buildPlainText } = await import("../src/worker/notifier.js");
    const txt = buildPlainText({
      id: 1, symbol: "EUR/USD", direction: "long", grade: "A", entry: 1.10000, stop: 1.09500, target: 1.12000, rr: 2.2, score: 8,
      agentEnvelope: mkEnvelope() as never,
    });
    expect(txt).toContain("A LONG EUR/USD");
  });

  it("buildTelegramMarkdown appends _AI:_ note when agent armed setups", async () => {
    const { buildTelegramMarkdown } = await import("../src/worker/notifier.js");
    const md = buildTelegramMarkdown({
      id: 1, symbol: "EUR/USD", direction: "long", grade: "A",
      entry: 1.10000, stop: 1.09500, target: 1.12000, rr: 2.2, score: 8,
      agentEnvelope: mkEnvelope() as never,
    });
    expect(md).toContain("*A LONG EUR/USD*");
    expect(md).toContain("_AI:_");
    expect(md).toContain("OB tap clean");
  });

  it("buildTelegramMarkdown does not append _AI:_ when agent armed nothing", async () => {
    const { buildTelegramMarkdown } = await import("../src/worker/notifier.js");
    const md = buildTelegramMarkdown({
      id: 1, symbol: "EUR/USD", direction: "long", grade: "A",
      agentEnvelope: mkEnvelope({ armedSetups: [] }) as never,
    });
    expect(md).not.toContain("_AI:_");
  });

  it("buildDiscordEmbed uses agent analysis as description when armed", async () => {
    const { buildDiscordEmbed } = await import("../src/worker/notifier.js");
    const out = buildDiscordEmbed({
      id: 1, symbol: "EUR/USD", direction: "long", grade: "A",
      narrative: "deterministic blurb",
      agentEnvelope: mkEnvelope() as never,
    }) as { embeds: Array<{ description: string }> };
    expect(out.embeds[0].description).toContain("OB tap clean");
  });

  it("buildDiscordEmbed falls back to narrative when agent armed nothing", async () => {
    const { buildDiscordEmbed } = await import("../src/worker/notifier.js");
    const out = buildDiscordEmbed({
      id: 1, symbol: "EUR/USD", direction: "long", grade: "A",
      narrative: "deterministic blurb",
      agentEnvelope: mkEnvelope({ armedSetups: [] }) as never,
    }) as { embeds: Array<{ description: string }> };
    expect(out.embeds[0].description).toBe("deterministic blurb");
  });
});
