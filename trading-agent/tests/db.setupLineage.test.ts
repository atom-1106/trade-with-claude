/**
 * Atlas v2 Phase 2.5a — appendSetupLineage tests.
 *
 * Pure unit tests using injected `LineageDeps`. No DB / Redis.
 *
 * Coverage:
 *   - happy path: writes row, publishes to channels.setupLineage with
 *     {kind:"lineage", eventKind, setupId, version, lineageId, source, at}.
 *   - DB write failure: returns {ok:false, error}; never publishes.
 *   - Publish failure: still returns {ok:true} (DB write succeeded).
 *   - Defaults `at` to new Date when not provided.
 *   - Forwards runId + source verbatim into both the row and the event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendSetupLineage,
  _setLineageDeps,
  type LineageDeps,
} from "../src/db/setupLineage.js";
import { channels } from "../src/db/redis.js";

function makeDeps(over: Partial<LineageDeps> = {}): LineageDeps & {
  rows: unknown[];
  published: Array<{ channel: string; msg: unknown }>;
} {
  const rows: unknown[] = [];
  const published: Array<{ channel: string; msg: unknown }> = [];
  const base: LineageDeps = {
    appendRow: vi.fn(async (input) => {
      rows.push(input);
      return { id: 100 + rows.length, version: rows.length };
    }),
    publish: vi.fn(async (channel: string, msg: unknown) => {
      published.push({ channel, msg });
      return 1;
    }) as unknown as LineageDeps["publish"],
    ...over,
  };
  return Object.assign(base, { rows, published });
}

describe("appendSetupLineage", () => {
  let deps: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    deps = makeDeps();
    _setLineageDeps(deps);
  });

  afterEach(() => {
    _setLineageDeps(null);
  });

  it("writes a row and publishes a lineage event on success", async () => {
    const at = new Date("2026-05-01T12:00:00Z");
    const r = await appendSetupLineage({
      setupId: 42,
      eventKind: "created",
      payload: { atlas: true, clientSetupId: "atlas-1", entry: 1.10 },
      runId: "tick-EUR/USD-12345",
      source: "llm_agent",
      at,
    });

    expect(r).toEqual({ ok: true, id: 101, version: 1 });
    expect(deps.rows).toHaveLength(1);
    expect(deps.rows[0]).toMatchObject({
      setupId: 42,
      eventKind: "created",
      runId: "tick-EUR/USD-12345",
      source: "llm_agent",
      at,
      payload: { atlas: true, clientSetupId: "atlas-1", entry: 1.10 },
    });
    expect(deps.published).toHaveLength(1);
    expect(deps.published[0].channel).toBe(channels.setupLineage);
    expect(deps.published[0].msg).toEqual({
      kind: "lineage",
      eventKind: "created",
      setupId: 42,
      version: 1,
      lineageId: 101,
      runId: "tick-EUR/USD-12345",
      source: "llm_agent",
      at: at.toISOString(),
      payload: { atlas: true, clientSetupId: "atlas-1", entry: 1.10 },
    });
  });

  it("defaults `at` to new Date() and writes the same value to the row + event", async () => {
    const before = Date.now();
    const r = await appendSetupLineage({
      setupId: 7,
      eventKind: "revalidated_unchanged",
      payload: { tickedAt: "x" },
      source: "reevaluator",
    });
    const after = Date.now();
    expect(r.ok).toBe(true);
    const rowAt = (deps.rows[0] as { at: Date }).at;
    expect(rowAt).toBeInstanceOf(Date);
    expect(rowAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(rowAt.getTime()).toBeLessThanOrEqual(after);
    const eventAt = (deps.published[0].msg as { at: string }).at;
    expect(eventAt).toBe(rowAt.toISOString());
  });

  it("returns {ok:false} and skips publish when appendRow throws", async () => {
    deps.appendRow = vi.fn(async () => { throw new Error("constraint violated"); });
    _setLineageDeps(deps);
    const r = await appendSetupLineage({
      setupId: 9,
      eventKind: "updated",
      payload: {},
      source: "llm_agent_tool",
    });
    expect(r).toEqual({ ok: false, error: "constraint violated" });
    expect(deps.published).toHaveLength(0);
  });

  it("still returns {ok:true} when publish throws (DB write already succeeded)", async () => {
    deps.publish = vi.fn(async () => { throw new Error("redis down"); }) as unknown as LineageDeps["publish"];
    _setLineageDeps(deps);
    const r = await appendSetupLineage({
      setupId: 5,
      eventKind: "cancelled",
      payload: { reason: "thesis flipped" },
      source: "llm_agent_tool",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.id).toBe(101);
      expect(r.version).toBe(1);
    }
    expect(deps.rows).toHaveLength(1);
  });

  it("monotonic version comes from the dep — caller doesn't assign it", async () => {
    // Simulate a sequence of appends; appendRow returns increasing versions.
    const r1 = await appendSetupLineage({ setupId: 1, eventKind: "created", payload: {}, source: "llm_agent" });
    const r2 = await appendSetupLineage({ setupId: 1, eventKind: "updated", payload: {}, source: "llm_agent" });
    const r3 = await appendSetupLineage({ setupId: 1, eventKind: "triggered", payload: {}, source: "reevaluator" });
    expect(r1.ok && r2.ok && r3.ok).toBe(true);
    if (r1.ok && r2.ok && r3.ok) {
      expect([r1.version, r2.version, r3.version]).toEqual([1, 2, 3]);
    }
    expect(deps.published.map((p) => (p.msg as { version: number }).version)).toEqual([1, 2, 3]);
  });

  it("forwards runId=null when caller omits it", async () => {
    await appendSetupLineage({
      setupId: 2,
      eventKind: "expired",
      payload: {},
      source: "reevaluator",
    });
    expect((deps.rows[0] as { runId: string | null }).runId).toBeUndefined();
    // The event always carries runId (null) explicitly so subscribers can rely on the key.
    expect((deps.published[0].msg as { runId: string | null }).runId).toBeNull();
  });
});
