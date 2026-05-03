import { describe, it, expect } from "vitest";
import {
  createAgentTraceEmitter,
  type AgentTraceEvent,
} from "../src/agent/trace/events.js";
import { createAgentTraceRingBuffer } from "../src/agent/trace/ringBuffer.js";
import { createTerminalRenderer } from "../src/agent/trace/renderer.js";

function tickStart(runId = "run1", symbol = "EUR/USD"): AgentTraceEvent {
  return {
    kind: "tick_start",
    ts: "2026-05-01T00:00:00.000Z",
    symbol,
    runId,
    agentMode: "claude_code",
    model: "claude-opus-4",
  };
}

describe("createAgentTraceEmitter", () => {
  it("delivers events to attached listeners", () => {
    const e = createAgentTraceEmitter();
    const seen: AgentTraceEvent[] = [];
    e.on((ev) => seen.push(ev));
    e.emit(tickStart());
    expect(seen).toHaveLength(1);
    expect(seen[0].kind).toBe("tick_start");
  });

  it("supports multiple listeners + unsubscribe", () => {
    const e = createAgentTraceEmitter();
    let a = 0,
      b = 0;
    const off = e.on(() => (a += 1));
    e.on(() => (b += 1));
    expect(e.listenerCount()).toBe(2);
    e.emit(tickStart());
    expect(a).toBe(1);
    expect(b).toBe(1);
    off();
    expect(e.listenerCount()).toBe(1);
    e.emit(tickStart());
    expect(a).toBe(1);
    expect(b).toBe(2);
  });

  it("isolates a throwing listener", () => {
    const e = createAgentTraceEmitter();
    let good = 0;
    e.on(() => {
      throw new Error("boom");
    });
    e.on(() => (good += 1));
    expect(() => e.emit(tickStart())).not.toThrow();
    expect(good).toBe(1);
  });
});

describe("ringBuffer", () => {
  it("captures last N events in order", () => {
    const e = createAgentTraceEmitter();
    const rb = createAgentTraceRingBuffer(3);
    rb.attach(e);
    e.emit(tickStart("a"));
    e.emit(tickStart("b"));
    e.emit(tickStart("c"));
    e.emit(tickStart("d"));
    const snap = rb.snapshot();
    expect(snap).toHaveLength(3);
    expect(snap.map((s) => (s as { runId: string }).runId)).toEqual(["b", "c", "d"]);
  });

  it("clear() empties the buffer", () => {
    const e = createAgentTraceEmitter();
    const rb = createAgentTraceRingBuffer(5);
    rb.attach(e);
    e.emit(tickStart());
    expect(rb.size()).toBe(1);
    rb.clear();
    expect(rb.size()).toBe(0);
  });

  it("rejects capacity < 1", () => {
    expect(() => createAgentTraceRingBuffer(0)).toThrow();
  });
});

describe("terminalRenderer", () => {
  it("emits a tick_start header line in non-tty mode", () => {
    const e = createAgentTraceEmitter();
    const lines: string[] = [];
    const r = createTerminalRenderer({
      sink: (s) => lines.push(s),
      tty: false,
      level: "normal",
    });
    r.attach(e);
    e.emit(tickStart("xyz12345abcd", "EUR/USD"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("tick");
    expect(lines[0]).toContain("EUR/USD");
    expect(lines[0]).toContain("agent=claude_code");
    expect(lines[0]).toContain("model=claude-opus-4");
    expect(lines[0]).not.toContain("\u001b["); // no ANSI in non-tty
  });

  it("respects silent verbosity (no output)", () => {
    const e = createAgentTraceEmitter();
    const lines: string[] = [];
    createTerminalRenderer({ sink: (s) => lines.push(s), tty: false, level: "silent" }).attach(e);
    e.emit(tickStart());
    e.emit({
      kind: "envelope_parsed",
      ts: "x",
      runId: "run1",
      armedCount: 1,
      mutationCount: 0,
      hasImmediate: false,
      uncertaintyFlags: [],
    });
    expect(lines).toHaveLength(0);
  });

  it("renders a full happy-path sequence in normal mode", () => {
    const e = createAgentTraceEmitter();
    const lines: string[] = [];
    createTerminalRenderer({ sink: (s) => lines.push(s), tty: false, level: "normal" }).attach(e);
    const runId = "run-eurusd-12345";
    e.emit(tickStart(runId));
    e.emit({
      kind: "context_built",
      ts: "x",
      runId,
      evidenceCount: 47,
      candleCount: 600,
      approxTokens: 18300,
      layers: { htf: 12, mtf: 18, ltf: 17 },
    });
    e.emit({
      kind: "turn_start",
      ts: "x",
      runId,
      turn: 1,
      model: "gemini-3-pro-preview",
    });
    e.emit({
      kind: "tool_call",
      ts: "x",
      runId,
      turn: 1,
      callId: "c1",
      toolName: "query_indicator",
      args: { symbol: "EUR/USD", indicator: "ATR" },
    });
    e.emit({
      kind: "tool_result",
      ts: "x",
      runId,
      turn: 1,
      callId: "c1",
      toolName: "query_indicator",
      ok: true,
      durationMs: 142,
      result: { value: 0.0012 },
    });
    e.emit({
      kind: "turn_end",
      ts: "x",
      runId,
      turn: 1,
      promptTokens: 18300,
      completionTokens: 240,
      usdCost: 0.018,
    });
    e.emit({
      kind: "envelope_parsed",
      ts: "x",
      runId,
      armedCount: 1,
      mutationCount: 0,
      hasImmediate: false,
      uncertaintyFlags: ["late_session"],
    });
    e.emit({
      kind: "tick_end",
      ts: "x",
      runId,
      symbol: "EUR/USD",
      outcome: "ok",
      totalTurns: 1,
      totalTools: 1,
      totalPromptTokens: 18300,
      totalCompletionTokens: 240,
      totalUsdCost: 0.018,
      durationMs: 1840,
    });

    const joined = lines.join("");
    expect(joined).toMatch(/tick.*EUR\/USD/);
    expect(joined).toMatch(/context built.*evidence=47/);
    expect(joined).toMatch(/turn 1.*gemini-3-pro-preview/);
    expect(joined).toMatch(/call.*query_indicator/);
    expect(joined).toMatch(/query_indicator.*142ms/);
    expect(joined).toMatch(/envelope.*armed=1/);
    expect(joined).toMatch(/done.*turns=1.*tools=1.*ms=1840/);
  });

  it("truncates large fields in verbose mode", () => {
    const e = createAgentTraceEmitter();
    const lines: string[] = [];
    createTerminalRenderer({
      sink: (s) => lines.push(s),
      tty: false,
      level: "verbose",
      fieldMaxBytes: 32,
    }).attach(e);
    const runId = "r1";
    e.emit(tickStart(runId));
    e.emit({
      kind: "tool_result",
      ts: "x",
      runId,
      turn: 1,
      callId: "c",
      toolName: "big_tool",
      ok: true,
      durationMs: 10,
      result: { huge: "x".repeat(500) },
    });
    const joined = lines.join("");
    expect(joined).toMatch(/bytes truncated/);
  });

  it("renders ANSI codes in tty mode", () => {
    const e = createAgentTraceEmitter();
    const lines: string[] = [];
    createTerminalRenderer({ sink: (s) => lines.push(s), tty: true, level: "normal" }).attach(e);
    e.emit(tickStart());
    expect(lines[0]).toContain("\u001b[");
  });
});
