import { describe, it, expect } from "vitest";
import { groupEvents } from "../src/critic/layers/invariants/rule.js";
import { getRuleById, INVARIANT_CATALOG } from "../src/critic/layers/invariants/catalog.js";
import type {
  WalEvent,
  WalPipelineStart,
  WalPipelineEnd,
  WalToolCall,
  WalSnapshot,
  WalTradeCompleted,
  WalTradeEvent,
} from "../src/critic/wal/types.js";
import {
  runCodePinpointRules,
  pipFactorHeuristic,
  type SourceFile,
} from "../src/critic/layers/invariants/codePinpoint.js";

const RUN = "run-layerA-2";

function ev<T extends WalEvent>(e: T): T {
  return { ...e, eventId: `${e.kind}-${Math.random()}`, ts: e.ts ?? new Date().toISOString(), runId: RUN } as T;
}

function start(ts = "2025-01-01T00:00:00.000Z"): WalPipelineStart {
  return ev({
    kind: "pipeline_start", symbol: "EURUSD", profile: "default",
    entryTimeframe: "5m", htfTimeframes: ["1h"], candleCount: 200,
    eventId: "", ts, runId: RUN,
  });
}
function end(over: Partial<WalPipelineEnd> = {}): WalPipelineEnd {
  return ev({
    kind: "pipeline_end", symbol: "EURUSD", finalVerdict: "BLOCK",
    durationMs: 1, stepsCompleted: 13,
    eventId: "", ts: "2025-01-01T00:00:01.000Z", runId: RUN, ...over,
  });
}
function tool(over: Partial<WalToolCall>): WalToolCall {
  return ev({
    kind: "tool_call", symbol: "EURUSD", toolId: "candleSrc",
    durationMs: 1, errored: false,
    eventId: "", ts: "2025-01-01T00:00:00.500Z", runId: RUN, ...over,
  });
}
function snap(over: Partial<WalSnapshot> = {}): WalSnapshot {
  return ev({
    kind: "snapshot", symbol: "EURUSD", outcome: "executed",
    path: "snap/a.jsonl.gz",
    eventId: "", ts: "2025-01-01T00:00:00.700Z", runId: RUN, ...over,
  });
}
function tradeEv(over: Partial<WalTradeEvent>): WalTradeEvent {
  return ev({
    kind: "trade_event", symbol: "EURUSD", setupId: "su1",
    event: "entry", data: {},
    eventId: "", ts: "2025-01-01T00:00:00Z", runId: RUN, ...over,
  });
}
function tradeCompleted(over: Partial<WalTradeCompleted>): WalTradeCompleted {
  return ev({
    kind: "trade_completed", symbol: "EURUSD",
    setupId: "su1", tradeId: "tr1", direction: "long",
    entryPrice: 1.1000, exitPrice: 1.1010, outcome: "win",
    entryTime: "2025-01-01T00:00:00Z", exitTime: "2025-01-01T01:00:00Z",
    holdDurationMs: 3_600_000, maxFavorableExcursion: 0.0010, maxAdverseExcursion: 0.0001,
    managementActions: [], setupType: "trend", score: 0.7, pnlPips: 10,
    eventId: "", ts: "2025-01-01T01:00:00Z", runId: RUN, ...over,
  });
}

// ─────────────────────────────────────────── pipeline integrity

describe("critic/invariants/pipeline-integrity (added rules)", () => {
  it("frozen_feed fires when last candle is more than 5 min stale", () => {
    const events: WalEvent[] = [
      start("2025-01-01T12:00:00.000Z"),
      tool({ outputSummary: { lastCandleTs: "2025-01-01T11:30:00.000Z" } }),
      end(),
    ];
    const out = getRuleById("frozen_feed")!.detect(groupEvents(RUN, events));
    expect(out.length).toBe(1);
    expect(out[0].severity).toBe("critical");
  });

  it("frozen_feed silent when candle is fresh", () => {
    const events: WalEvent[] = [
      start("2025-01-01T12:00:00.000Z"),
      tool({ outputSummary: { lastCandleTs: "2025-01-01T11:59:30.000Z" } }),
      end(),
    ];
    expect(getRuleById("frozen_feed")!.detect(groupEvents(RUN, events))).toEqual([]);
  });

  it("atr_zero_used fires when atr=0 and downstream tool runs", () => {
    const events: WalEvent[] = [
      start(),
      tool({ toolId: "atrCalc", outputSummary: { atr: 0 } }),
      tool({ toolId: "rrCalc", outputSummary: { rr: 1 } }),
      end(),
    ];
    const out = getRuleById("atr_zero_used")!.detect(groupEvents(RUN, events));
    expect(out.length).toBe(1);
  });

  it("atr_zero_used silent when atr=0 and no downstream consumer", () => {
    const events: WalEvent[] = [
      start(),
      tool({ toolId: "atrCalc", outputSummary: { atr: 0 } }),
      end({ finalVerdict: "ABORTED" }),
    ];
    expect(getRuleById("atr_zero_used")!.detect(groupEvents(RUN, events))).toEqual([]);
  });

  it("snapshot_mismatch fires when pipeline_end declares unknown snapshot path", () => {
    const events: WalEvent[] = [
      start(),
      snap({ path: "snap/x.jsonl.gz" }),
      end({ snapshotPath: "snap/y.jsonl.gz" }),
    ];
    const out = getRuleById("snapshot_mismatch")!.detect(groupEvents(RUN, events));
    expect(out.length).toBeGreaterThanOrEqual(1);
  });

  it("snapshot_mismatch fires when same path has divergent contentSha", () => {
    const events: WalEvent[] = [
      start(),
      snap({ path: "snap/a.jsonl.gz", contentSha: "aaa" }),
      snap({ path: "snap/a.jsonl.gz", contentSha: "bbb" }),
      end(),
    ];
    const out = getRuleById("snapshot_mismatch")!.detect(groupEvents(RUN, events));
    expect(out.length).toBe(1);
  });

  it("snapshot_mismatch silent on matching path + single sha", () => {
    const events: WalEvent[] = [
      start(),
      snap({ path: "snap/ok.jsonl.gz", contentSha: "z" }),
      end({ snapshotPath: "snap/ok.jsonl.gz" }),
    ];
    expect(getRuleById("snapshot_mismatch")!.detect(groupEvents(RUN, events))).toEqual([]);
  });
});

// ─────────────────────────────────────────── risk hygiene

describe("critic/invariants/risk-hygiene", () => {
  it("position_size_over_limit fires above 1% risk", () => {
    const out = getRuleById("position_size_over_limit")!.detect(
      groupEvents(RUN, [tradeEv({ event: "entry", data: { positionRiskPct: 1.5 } })]),
    );
    expect(out.length).toBe(1);
    expect(out[0].severity).toBe("critical");
  });
  it("position_size_over_limit silent at or below cap", () => {
    expect(
      getRuleById("position_size_over_limit")!.detect(
        groupEvents(RUN, [tradeEv({ event: "entry", data: { positionRiskPct: 0.8 } })]),
      ),
    ).toEqual([]);
  });

  it("sl_inside_opposing_zone fires when SL > opposing distance", () => {
    const out = getRuleById("sl_inside_opposing_zone")!.detect(
      groupEvents(RUN, [tradeEv({ event: "entry", data: { slPips: 30, opposingZoneDistancePips: 12 } })]),
    );
    expect(out.length).toBe(1);
  });
  it("sl_inside_opposing_zone silent when SL <= opposing", () => {
    expect(
      getRuleById("sl_inside_opposing_zone")!.detect(
        groupEvents(RUN, [tradeEv({ event: "entry", data: { slPips: 8, opposingZoneDistancePips: 12 } })]),
      ),
    ).toEqual([]);
  });

  it("tp_beyond_adr fires when TP > ADR", () => {
    const out = getRuleById("tp_beyond_adr")!.detect(
      groupEvents(RUN, [tradeEv({ event: "entry", data: { tpPips: 200, adrPips: 80 } })]),
    );
    expect(out.length).toBe(1);
  });
  it("tp_beyond_adr silent within ADR", () => {
    expect(
      getRuleById("tp_beyond_adr")!.detect(
        groupEvents(RUN, [tradeEv({ event: "entry", data: { tpPips: 50, adrPips: 80 } })]),
      ),
    ).toEqual([]);
  });

  it("realistic_tp_under_sl fires when realisticTP < SL", () => {
    const out = getRuleById("realistic_tp_under_sl")!.detect(
      groupEvents(RUN, [tradeEv({ event: "entry", data: { slPips: 20, realisticTpPips: 12 } })]),
    );
    expect(out.length).toBe(1);
    expect(out[0].severity).toBe("high");
  });
  it("realistic_tp_under_sl silent when R:R >= 1", () => {
    expect(
      getRuleById("realistic_tp_under_sl")!.detect(
        groupEvents(RUN, [tradeEv({ event: "entry", data: { slPips: 20, realisticTpPips: 25 } })]),
      ),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────── data quality

describe("critic/invariants/data-quality", () => {
  it("candle_gap fires on gapsDetected >= 1", () => {
    const out = getRuleById("candle_gap")!.detect(
      groupEvents(RUN, [start(), tool({ outputSummary: { gapsDetected: 3 } }), end()]),
    );
    expect(out.length).toBe(1);
  });
  it("candle_gap silent on 0 gaps", () => {
    expect(
      getRuleById("candle_gap")!.detect(
        groupEvents(RUN, [start(), tool({ outputSummary: { gapsDetected: 0 } }), end()]),
      ),
    ).toEqual([]);
  });

  it("impossible_ohlc fires when candles array contains h<l", () => {
    const out = getRuleById("impossible_ohlc")!.detect(
      groupEvents(RUN, [
        start(),
        tool({ outputSummary: { candles: [{ o: 1, h: 1.0, l: 1.5, c: 1.2 }] } }),
        end(),
      ]),
    );
    expect(out.length).toBe(1);
    expect(out[0].severity).toBe("critical");
  });
  it("impossible_ohlc fires on explicit invalidCandles count", () => {
    const out = getRuleById("impossible_ohlc")!.detect(
      groupEvents(RUN, [start(), tool({ outputSummary: { invalidCandles: 2 } }), end()]),
    );
    expect(out.length).toBe(1);
  });
  it("impossible_ohlc silent on valid OHLC", () => {
    expect(
      getRuleById("impossible_ohlc")!.detect(
        groupEvents(RUN, [
          start(),
          tool({ outputSummary: { candles: [{ o: 1, h: 1.5, l: 0.9, c: 1.2 }] } }),
          end(),
        ]),
      ),
    ).toEqual([]);
  });

  it("stale_zone_reused fires on zone older than 240h", () => {
    const out = getRuleById("stale_zone_reused")!.detect(
      groupEvents(RUN, [start(), tool({ toolId: "zoneFinder", outputSummary: { zoneAgeHours: 300 } }), end()]),
    );
    expect(out.length).toBe(1);
  });
  it("stale_zone_reused silent on fresh zone", () => {
    expect(
      getRuleById("stale_zone_reused")!.detect(
        groupEvents(RUN, [start(), tool({ toolId: "zoneFinder", outputSummary: { zoneAgeHours: 12 } }), end()]),
      ),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────── outcome anomalies

describe("critic/invariants/outcome-anomaly (added rules)", () => {
  it("premature_sl_hit fires on loss in <5 min", () => {
    const out = getRuleById("premature_sl_hit")!.detect(
      groupEvents(RUN, [tradeCompleted({ outcome: "loss", holdDurationMs: 60_000 })]),
    );
    expect(out.length).toBe(1);
  });
  it("premature_sl_hit silent on long-held loss", () => {
    expect(
      getRuleById("premature_sl_hit")!.detect(
        groupEvents(RUN, [tradeCompleted({ outcome: "loss", holdDurationMs: 3_600_000 })]),
      ),
    ).toEqual([]);
  });

  it("exit_at_mfe_peak_then_reverse fires when MFE >= 2× realised on a loss", () => {
    const out = getRuleById("exit_at_mfe_peak_then_reverse")!.detect(
      groupEvents(RUN, [tradeCompleted({
        outcome: "loss",
        entryPrice: 1.1000, exitPrice: 1.0990, // realised 0.0010
        maxFavorableExcursion: 0.0050,
      })]),
    );
    expect(out.length).toBe(1);
  });

  it("mfe_5r_but_be_exit fires on BE with MFE/MAE >= 5", () => {
    const out = getRuleById("mfe_5r_but_be_exit")!.detect(
      groupEvents(RUN, [tradeCompleted({
        outcome: "breakeven",
        maxFavorableExcursion: 0.0050,
        maxAdverseExcursion: 0.0008,
      })]),
    );
    expect(out.length).toBe(1);
  });
  it("mfe_5r_but_be_exit silent when ratio < 5", () => {
    expect(
      getRuleById("mfe_5r_but_be_exit")!.detect(
        groupEvents(RUN, [tradeCompleted({
          outcome: "breakeven",
          maxFavorableExcursion: 0.0010,
          maxAdverseExcursion: 0.0005,
        })]),
      ),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────── lifecycle (added rule)

describe("critic/invariants/lifecycle (partial_skipped_then_full_reverse)", () => {
  it("fires when MFE >= 2× realised loss and no partial event", () => {
    const out = getRuleById("partial_skipped_then_full_reverse")!.detect(
      groupEvents(RUN, [
        tradeEv({ event: "entry", setupId: "su1" }),
        tradeCompleted({
          outcome: "loss", setupId: "su1",
          entryPrice: 1.1000, exitPrice: 1.0980, // realised 0.0020
          maxFavorableExcursion: 0.0050,
        }),
      ]),
    );
    expect(out.length).toBe(1);
  });
  it("silent when partial_taken event present", () => {
    expect(
      getRuleById("partial_skipped_then_full_reverse")!.detect(
        groupEvents(RUN, [
          tradeEv({ event: "entry", setupId: "su1" }),
          tradeEv({ event: "partial_taken", setupId: "su1" }),
          tradeCompleted({
            outcome: "loss", setupId: "su1",
            entryPrice: 1.1000, exitPrice: 1.0980,
            maxFavorableExcursion: 0.0050,
          }),
        ]),
      ),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────── news post-hoc

describe("critic/invariants/news-post-hoc", () => {
  it("loss_explained_by_news fires when high-impact news event accompanies a loss", () => {
    const out = getRuleById("loss_explained_by_news")!.detect(
      groupEvents(RUN, [
        tradeEv({ event: "news_during_window", setupId: "su1", data: { impact: "high", title: "NFP" } }),
        tradeCompleted({ outcome: "loss", setupId: "su1" }),
      ]),
    );
    expect(out.length).toBe(1);
    expect((out[0].extra as { newsTitle: string }).newsTitle).toBe("NFP");
  });
  it("silent when news impact is medium", () => {
    expect(
      getRuleById("loss_explained_by_news")!.detect(
        groupEvents(RUN, [
          tradeEv({ event: "news_during_window", setupId: "su1", data: { impact: "medium", title: "x" } }),
          tradeCompleted({ outcome: "loss", setupId: "su1" }),
        ]),
      ),
    ).toEqual([]);
  });
  it("silent when trade was a win", () => {
    expect(
      getRuleById("loss_explained_by_news")!.detect(
        groupEvents(RUN, [
          tradeEv({ event: "news_during_window", setupId: "su1", data: { impact: "high", title: "x" } }),
          tradeCompleted({ outcome: "win", setupId: "su1" }),
        ]),
      ),
    ).toEqual([]);
  });
});

// ─────────────────────────────────────────── code-pinpoint

describe("critic/invariants/code-pinpoint", () => {
  it("pip_factor_heuristic flags hardcoded *10000 with pip identifier on the same line", () => {
    const files: SourceFile[] = [
      { file: "src/foo/pips.ts", contents: "const slPips = sl * 10000;\nconst other = a + b;\n" },
    ];
    const out = pipFactorHeuristic.detect(files);
    expect(out.length).toBe(1);
    expect(out[0].codePointers[0].file).toBe("src/foo/pips.ts");
    expect(out[0].codePointers[0].line_start).toBe(1);
  });

  it("pip_factor_heuristic skips test files and the pipSize helper itself", () => {
    const files: SourceFile[] = [
      { file: "tests/something.test.ts", contents: "expect(slPips).toBe(sl * 10000)\n" },
      { file: "src/critic/layers/counterfactual/pipSize.ts", contents: "return symbol.includes('JPY') ? 0.01 : 0.0001; // pip * 10000" },
    ];
    expect(runCodePinpointRules(files)).toEqual([]);
  });

  it("pip_factor_heuristic silent on unrelated arithmetic", () => {
    const files: SourceFile[] = [
      { file: "src/foo/atr.ts", contents: "const x = (a + b) * 10000; // not a pip\nconst y = z / 100;\n" },
    ];
    expect(pipFactorHeuristic.detect(files)).toEqual([]);
  });
});

// ─────────────────────────────────────────── catalog count guard

describe("critic/invariants/catalog (post-Layer-A-completion)", () => {
  it("catalog has >= 30 invariant rules", () => {
    expect(INVARIANT_CATALOG.length).toBeGreaterThanOrEqual(30);
  });
  it("all rule ids unique", () => {
    const ids = INVARIANT_CATALOG.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
