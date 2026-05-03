/**
 * Atlas v2 Phase 2.5c — verify the lineage helper invokes streamAppend
 * (the XADD into the Graphiti projector stream) with the full payload,
 * and respects the GRAPHITI_PROJECT_REVALIDATIONS / GRAPHITI_ENABLED flags.
 *
 * The realDeps() XADD path itself is exercised in integration tests; here
 * we verify only that:
 *   1. appendSetupLineage calls streamAppend exactly once on success
 *   2. The event payload includes the full input.payload (not just metadata)
 *   3. A throw inside streamAppend does NOT roll back the success result
 *      (best-effort by design — Postgres remains source of truth)
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  appendSetupLineage,
  _setLineageDeps,
  type LineageDeps,
  type GraphitiStreamEvent,
} from "../src/db/setupLineage.js";

function makeDeps(opts: { streamThrows?: boolean } = {}): LineageDeps & {
  streamed: GraphitiStreamEvent[];
  published: unknown[];
} {
  const streamed: GraphitiStreamEvent[] = [];
  const published: unknown[] = [];
  let id = 200;
  const deps: LineageDeps = {
    appendRow: async () => ({ id: id++, version: 1 }),
    publish: async (_ch, msg) => {
      published.push(msg);
    },
    streamAppend: async (event) => {
      if (opts.streamThrows) throw new Error("xadd boom");
      streamed.push(event);
    },
  };
  return Object.assign(deps, { streamed, published });
}

describe("appendSetupLineage streamAppend (Phase 2.5c)", () => {
  let deps: ReturnType<typeof makeDeps>;

  afterEach(() => {
    _setLineageDeps(null);
  });

  it("calls streamAppend exactly once on success with the full payload", async () => {
    deps = makeDeps();
    _setLineageDeps(deps);
    const at = new Date("2026-05-02T10:00:00Z");
    const r = await appendSetupLineage({
      setupId: 99,
      eventKind: "closed",
      payload: { exit_price: 1.234, realized_r: 1.7, outcome: "tp_hit" },
      runId: "outcome-job-1",
      source: "outcome_job",
      at,
    });
    expect(r.ok).toBe(true);
    expect(deps.streamed).toHaveLength(1);
    expect(deps.streamed[0]).toEqual({
      kind: "lineage",
      eventKind: "closed",
      setupId: 99,
      version: 1,
      lineageId: 200,
      runId: "outcome-job-1",
      source: "outcome_job",
      at: at.toISOString(),
      payload: { exit_price: 1.234, realized_r: 1.7, outcome: "tp_hit" },
    });
    // pub/sub ALSO got the same shape (single source of truth)
    expect(deps.published).toHaveLength(1);
    expect(deps.published[0]).toEqual(deps.streamed[0]);
  });

  it("returns ok:true even when streamAppend throws (best-effort)", async () => {
    deps = makeDeps({ streamThrows: true });
    _setLineageDeps(deps);
    const r = await appendSetupLineage({
      setupId: 1,
      eventKind: "created",
      payload: { x: 1 },
      source: "llm_agent",
    });
    expect(r).toEqual({ ok: true, id: 200, version: 1 });
    // pub/sub still recorded the event
    expect(deps.published).toHaveLength(1);
  });

  it("skips streamAppend cleanly when the dep override omits it", async () => {
    // Legacy mocks (Phase 2.5a/2.5b) didn't supply streamAppend; they should
    // continue to work without compilation error and without crashing.
    const mockNoStream: LineageDeps = {
      appendRow: async () => ({ id: 1, version: 1 }),
      publish: async () => { /* noop */ },
    };
    _setLineageDeps(mockNoStream);
    const r = await appendSetupLineage({
      setupId: 2,
      eventKind: "updated",
      payload: {},
      source: "llm_agent_tool",
    });
    expect(r.ok).toBe(true);
  });
});
