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
    // Hermeticity (2026-06-05): a dev shell running the live agent has
    // NOTIFY_VERBOSE=true exported, which flips these non-verbose tests
    // into the HTML verbose pipeline ('HTML' vs 'Markdown' parse_mode).
    // The dedicated verbose describe sets it explicitly, so clear it here.
    delete process.env.NOTIFY_VERBOSE;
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

// ── Verbose mode (NOTIFY_VERBOSE=true) ───────────────────────────────
describe("worker/notifier verbose mode", () => {
  let fetchCalls: Array<{ url: string; body: string }> = [];

  const mkActive = () => ([
    {
      id: 7, symbol: "EUR/USD", ts: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
      status: "armed", direction: "long", grade: "A",
      entry: 1.08500, stop: 1.08250, target: 1.08900, rr: 1.92,
      last_event_kind: null, last_event_at: null,
    },
    {
      id: 8, symbol: "GBP/USD", ts: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
      status: "armed", direction: "short", grade: "B",
      entry: 1.26100, stop: 1.26350, target: 1.25600, rr: 2.00,
      last_event_kind: null, last_event_at: null,
    },
  ] as never);

  beforeEach(() => {
    process.env.TWELVEDATA_API_KEY = "demo";
    delete process.env.WEBHOOK_URL;
    delete process.env.DISCORD_WEBHOOK_URL;
    process.env.TELEGRAM_BOT_TOKEN = "999:ZZZ";
    process.env.TELEGRAM_CHAT_ID = "555";
    process.env.NOTIFY_VERBOSE = "true";
    process.env.WEBHOOK_MIN_GRADE = "A";
    _resetConfig();
    subscribed = null;
    handler = null;
    fetchCalls = [];
    vi.resetModules();
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      fetchCalls.push({ url, body: init.body });
      return new Response("", { status: 200 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    delete process.env.NOTIFY_VERBOSE;
  });

  it("delivers armed events with Changed + Active Watchlist sections", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier({ listActiveWatchlist: async () => mkActive() });
    await handler!("setups", JSON.stringify({
      kind: "armed", id: 7, symbol: "EUR/USD", direction: "long", grade: "A",
      entry: 1.08500, stop: 1.08250, target: 1.08900, rr: 1.92,
    }));
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(fetchCalls[0].body);
    expect(body.parse_mode).toBe("HTML");
    expect(body.text).toContain("ARMED");
    expect(body.text).toContain("EUR/USD");
    expect(body.text).toContain("#7");
    expect(body.text).toContain("Changed");
    expect(body.text).toContain("E ");
    expect(body.text).toContain("Waiting");
    expect(body.text).toContain("Triggered");
    expect(body.text).toContain("GBP/USD");
  });

  it("renders before \u2192 after diff with pip annotation for mutated events", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier({ listActiveWatchlist: async () => mkActive() });
    await handler!("setups", JSON.stringify({
      kind: "mutated", id: 7, symbol: "EUR/USD", direction: "long",
      action: "update", reason: "tighten stop after impulse",
      patch: { stopLoss: 1.08300 },
      prePatch: { entry: 1.08500, stop: 1.08200, target: 1.08900, rr: 1.80 },
    }));
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(fetchCalls[0].body);
    expect(body.text).toContain("MUTATED");
    expect(body.text).toContain("1.08200 \u2192 1.08300");
    expect(body.text).toMatch(/\+10p\)/); // 100 pip multiplier \u00d7 0.001 = 10 pips
    expect(body.text).toContain("tighten stop after impulse");
  });

  it("ignores grade filter \u2014 sends C-graded armed event in verbose mode", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier({ listActiveWatchlist: async () => mkActive() });
    await handler!("setups", JSON.stringify({
      kind: "armed", id: 7, symbol: "EUR/USD", direction: "long", grade: "C",
      entry: 1.08500, stop: 1.08250, target: 1.08900, rr: 1.92,
    }));
    expect(fetchCalls).toHaveLength(1); // verbose ignores WEBHOOK_MIN_GRADE
    expect(JSON.parse(fetchCalls[0].body).text).toContain("(C/LONG)");
  });

  it("renders expired events as a single line + active watchlist", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier({ listActiveWatchlist: async () => mkActive() });
    await handler!("setups", JSON.stringify({
      kind: "expired", id: 7, symbol: "EUR/USD",
    }));
    expect(fetchCalls).toHaveLength(1);
    const body = JSON.parse(fetchCalls[0].body);
    expect(body.text).toContain("EXPIRED");
    expect(body.text).toContain("setup expired");
    expect(body.text).toContain("Waiting");
    expect(body.text).toContain("Triggered");
  });

  it("escapes HTML special chars in symbol/reason to prevent Telegram parse errors", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier({ listActiveWatchlist: async () => mkActive() });
    await handler!("setups", JSON.stringify({
      kind: "mutated", id: 7, symbol: "EUR/USD", direction: "long",
      action: "update", reason: "<script>alert(1)</script>",
      patch: { stopLoss: 1.08300 },
      prePatch: { entry: 1.08500, stop: 1.08200, target: 1.08900, rr: 1.80 },
    }));
    const body = JSON.parse(fetchCalls[0].body);
    expect(body.text).not.toContain("<script>");
    expect(body.text).toContain("&lt;script&gt;");
  });

  it("does not crash when active watchlist fetch fails", async () => {
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier({ listActiveWatchlist: async () => { throw new Error("db down"); } });
    await handler!("setups", JSON.stringify({
      kind: "armed", id: 7, symbol: "EUR/USD", direction: "long", grade: "A",
      entry: 1.08500, stop: 1.08250, target: 1.08900, rr: 1.92,
    }));
    expect(fetchCalls).toHaveLength(1);
    expect(JSON.parse(fetchCalls[0].body).text).toContain("watchlist empty");
  });

  it("NOTIFY_VERBOSE=false preserves legacy quiet behaviour", async () => {
    process.env.NOTIFY_VERBOSE = "false";
    _resetConfig();
    vi.resetModules();
    const { startNotifier } = await import("../src/worker/notifier.js");
    await startNotifier({ listActiveWatchlist: async () => mkActive() });
    // C grade should be filtered out under default min=A
    await handler!("setups", JSON.stringify({
      kind: "armed", id: 7, symbol: "EUR/USD", direction: "long", grade: "C",
      entry: 1.08500, stop: 1.08250, target: 1.08900, rr: 1.92,
    }));
    expect(fetchCalls).toHaveLength(0);
    // A grade should go through, using legacy Markdown path (parse_mode=Markdown)
    await handler!("setups", JSON.stringify({
      kind: "armed", id: 7, symbol: "EUR/USD", direction: "long", grade: "A",
      entry: 1.08500, stop: 1.08250, target: 1.08900, rr: 1.92,
    }));
    expect(fetchCalls).toHaveLength(1);
    expect(JSON.parse(fetchCalls[0].body).parse_mode).toBe("Markdown");
  });
});

describe("worker/notifier helpers", () => {
  it("buildActiveWatchlistTable renders card layout and reports empty state", async () => {
    const { buildActiveWatchlistTable } = await import("../src/worker/notifier.js");
    expect(buildActiveWatchlistTable([])).toContain("watchlist empty");
    const table = buildActiveWatchlistTable([{
      id: 1, symbol: "USD/JPY", ts: new Date().toISOString(),
      status: "armed", direction: "long", grade: "A+",
      entry: 154.25, stop: 154.08, target: 154.62, rr: 2.18,
      last_event_kind: null, last_event_at: null,
    }] as never);
    expect(table).toContain("USD/JPY");
    expect(table).toContain("A+");
    expect(table).toContain("E  154.25");
    expect(table).toContain("SL 154.08");
    expect(table).toContain("TP 154.62");
    expect(table).toContain("RR 2.18");
    // Bordered box: must contain corner + horizontal box-drawing chars.
    expect(table).toMatch(/[\u250C\u2510\u2514\u2518]/);
    expect(table).toContain("\u2502"); // vertical bar
  });

  it("buildVerboseTelegramHtml derives grade from active watchlist when event lacks it", async () => {
    const { buildVerboseTelegramHtml } = await import("../src/worker/notifier.js");
    const html = buildVerboseTelegramHtml(
      { kind: "mutated", id: 42, symbol: "EUR/USD", direction: "long", action: "update", patch: { stopLoss: 1.085 }, prePatch: { entry: 1.087, stop: 1.084, target: 1.090, rr: 1.5 } } as never,
      [{ id: 42, symbol: "EUR/USD", ts: new Date().toISOString(), status: "armed", direction: "long", grade: "A+", entry: 1.087, stop: 1.085, target: 1.090, rr: 1.67, last_event_kind: null, last_event_at: null }] as never,
    );
    expect(html).toContain("(A+/LONG)");
  });
});

