/**
 * Phase 2.5a item 11 — Tests for the status state-machine, the
 * activeWatchlist field on InitialBundle, and the revalidated_unchanged
 * emitter.
 *
 * Status mapping is a pure function so we test it directly. The watchlist
 * field is exercised by passing it through buildInitialBundle. The
 * emitter is tested via _setRevalidatedUnchangedDeps + _setLineageDeps so
 * we can assert exactly which ids triggered an appendSetupLineage call
 * (and which were skipped because they were touched this run).
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import {
  statusForEventKind,
  _setLineageDeps,
  type LineageDeps,
} from "../src/db/setupLineage.js";
import { buildInitialBundle } from "../src/agent/context/initialBundle.js";
import {
  emitRevalidatedUnchanged,
  _setRevalidatedUnchangedDeps,
} from "../src/worker/revalidatedUnchanged.js";

afterEach(() => {
  _setLineageDeps(null);
  _setRevalidatedUnchangedDeps(null);
});

// ── status state-machine ──────────────────────────────────────────────

describe("statusForEventKind", () => {
  it("maps terminal/transitioning event kinds to their status", () => {
    expect(statusForEventKind("created")).toBe("armed");
    expect(statusForEventKind("triggered")).toBe("triggered_open");
    expect(statusForEventKind("cancelled")).toBe("cancelled");
    expect(statusForEventKind("expired")).toBe("expired");
    expect(statusForEventKind("closed")).toBe("closed");
  });

  it("returns null for non-transitioning events", () => {
    expect(statusForEventKind("updated")).toBeNull();
    expect(statusForEventKind("revalidated_unchanged")).toBeNull();
    expect(statusForEventKind("post_mortem")).toBeNull();
  });
});

// ── bundle.activeWatchlist field ──────────────────────────────────────

describe("buildInitialBundle.activeWatchlist", () => {
  const baseInput = {
    symbol: "EUR/USD",
    profile: { name: "default", riskPercent: 1.0 },
    candlesByTf: {},
    account: {} as never,
    pipeline: { finalVerdict: "BLOCK" } as never,
    risk: {} as never,
    breakers: [] as never[],
    evidence: [] as never[],
  };

  it("defaults activeWatchlist to []", () => {
    const b = buildInitialBundle(baseInput);
    expect(b.activeWatchlist).toEqual([]);
  });

  it("passes through provided activeWatchlist verbatim", () => {
    const watchlist = [{
      id: 1,
      symbol: "EUR/USD",
      ts: "2026-01-01T00:00:00Z",
      status: "armed" as const,
      direction: "long",
      entry: 1.10,
      stop: 1.09,
      target: 1.12,
      rr: 2,
      clientSetupId: "atlas-1",
      trigger: { type: "price_break", level: 1.10 },
      expiresAt: "2026-01-02T00:00:00Z",
      rationale: "demand reclaim",
    }];
    const b = buildInitialBundle({ ...baseInput, activeWatchlist: watchlist });
    expect(b.activeWatchlist).toEqual(watchlist);
  });
});

// ── emitRevalidatedUnchanged ──────────────────────────────────────────

function installLineageSpy(): { calls: Array<{ setupId: number; eventKind: string; runId?: string | null }> } {
  const calls: Array<{ setupId: number; eventKind: string; runId?: string | null }> = [];
  const deps: LineageDeps = {
    appendRow: vi.fn(async (row: Record<string, unknown>) => {
      calls.push({
        setupId: row.setupId as number,
        eventKind: row.eventKind as string,
        runId: (row.runId ?? null) as string | null,
      });
      return { id: 1, version: 1 };
    }),
    publish: vi.fn(async () => {}),
  };
  _setLineageDeps(deps);
  return { calls };
}

describe("emitRevalidatedUnchanged", () => {
  it("emits one revalidated_unchanged row per untouched id", async () => {
    const { calls } = installLineageSpy();
    _setRevalidatedUnchangedDeps({
      findTouchedIds: vi.fn(async () => new Set([2])), // id=2 already touched
    });

    const out = await emitRevalidatedUnchanged({
      symbol: "EUR/USD",
      runId: "run-X",
      watchlistIds: [1, 2, 3],
    });
    await new Promise((r) => setImmediate(r));

    expect(out.emitted).toEqual([1, 3]);
    expect(out.skipped).toEqual([2]);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.eventKind === "revalidated_unchanged")).toBe(true);
    expect(calls.every((c) => c.runId === "run-X")).toBe(true);
    expect(calls.map((c) => c.setupId).sort()).toEqual([1, 3]);
  });

  it("returns early with empty result when watchlist is empty", async () => {
    const { calls } = installLineageSpy();
    const findTouchedIds = vi.fn(async () => new Set<number>());
    _setRevalidatedUnchangedDeps({ findTouchedIds });

    const out = await emitRevalidatedUnchanged({
      symbol: "EUR/USD",
      runId: "run-Y",
      watchlistIds: [],
    });

    expect(out).toEqual({ emitted: [], skipped: [] });
    expect(findTouchedIds).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("skips emission entirely when findTouchedIds throws", async () => {
    const { calls } = installLineageSpy();
    _setRevalidatedUnchangedDeps({
      findTouchedIds: vi.fn(async () => { throw new Error("db down"); }),
    });

    const out = await emitRevalidatedUnchanged({
      symbol: "EUR/USD",
      runId: "run-Z",
      watchlistIds: [10, 11],
    });
    await new Promise((r) => setImmediate(r));

    expect(out).toEqual({ emitted: [], skipped: [] });
    expect(calls).toHaveLength(0);
  });

  it("emits all ids when none are touched", async () => {
    const { calls } = installLineageSpy();
    _setRevalidatedUnchangedDeps({
      findTouchedIds: vi.fn(async () => new Set<number>()),
    });

    const out = await emitRevalidatedUnchanged({
      symbol: "EUR/USD",
      runId: "run-W",
      watchlistIds: [101, 102],
      thinkingDelta: "no change in market structure",
    });
    await new Promise((r) => setImmediate(r));

    expect(out.emitted).toEqual([101, 102]);
    expect(out.skipped).toEqual([]);
    expect(calls).toHaveLength(2);
  });
});
