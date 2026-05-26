/**
 * Tests for persistArmedSetups (Phase 1.5 item 13).
 *
 * Mocks insertSetup + publish via _setPersistArmedDeps so we can assert on
 * exact call arguments without touching Postgres or Redis.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  persistArmedSetups,
  _setPersistArmedDeps,
} from "../src/worker/agentSetupPersistence.js";
import type { AgentEnvelope } from "../src/agent/contracts/agentEnvelope.js";

function makeEnvelope(over: Partial<AgentEnvelope> = {}): AgentEnvelope {
  return {
    schemaVersion: "atlas.v2",
    analysis: "Test analysis paragraph.",
    immediateAction: null,
    armedSetups: [
      {
        clientSetupId: "atlas-1",
        symbol: "EUR/USD",
        direction: "long",
        trigger: { type: "price_break", level: 1.105, epsilon: 0.0002 },
        entry: 1.105,
        stopLoss: 1.10,
        takeProfit: 1.115,
        riskRewardR: 2,
        expiresAt: "2026-01-01T00:00:00.000Z",
        rationale: "Reclaim of 4H demand zone after sweep.",
        sizeHint: 0.5,
      },
    ],
    setupMutations: [],
    managementNotes: [],
    uncertaintyFlags: [],
    ...over,
  };
}

describe("persistArmedSetups", () => {
  let insertCalls: unknown[] = [];
  let publishCalls: Array<{ channel: string; payload: unknown }> = [];
  let nextId = 100;

  beforeEach(() => {
    insertCalls = [];
    publishCalls = [];
    nextId = 100;
    _setPersistArmedDeps({
      insertSetup: vi.fn(async (row) => {
        insertCalls.push(row);
        return nextId++;
      }) as unknown as typeof import("../src/db/queries.js").insertSetup,
      publish: vi.fn(async (channel: string, payload: unknown) => {
        publishCalls.push({ channel, payload });
      }),
    });
  });

  afterEach(() => {
    _setPersistArmedDeps(null);
  });

  it("inserts one row per armedSetup with atlas-tagged payload", async () => {
    const env = makeEnvelope();
    const out = await persistArmedSetups({
      symbol: "EUR/USD",
      analysisId: 42,
      runId: "run-1",
      envelope: env,
    });
    expect(out.persisted).toEqual([{ clientSetupId: "atlas-1", setupId: 100 }]);
    expect(out.failed).toEqual([]);
    expect(insertCalls).toHaveLength(1);
    const row = insertCalls[0] as { payload: Record<string, unknown>; grade: string; trade_class: string; direction: string };
    expect(row.grade).toBe("ATLAS");
    expect(row.trade_class).toBe("atlas_armed");
    expect(row.direction).toBe("long");
    expect(row.payload.atlas).toBe(true);
    expect(row.payload.source).toBe("llm_agent");
    expect(row.payload.clientSetupId).toBe("atlas-1");
    expect(row.payload.analysisId).toBe(42);
    expect(row.payload.runId).toBe("run-1");
    expect(row.payload.trigger).toEqual({ type: "price_break", level: 1.105, epsilon: 0.0002 });
  });

  it("publishes a kind:armed event per setup on channels.setups", async () => {
    await persistArmedSetups({
      symbol: "EUR/USD",
      analysisId: 42,
      runId: "run-1",
      envelope: makeEnvelope(),
    });
    expect(publishCalls).toHaveLength(1);
    expect(publishCalls[0].channel).toBe("setups");
    const p = publishCalls[0].payload as Record<string, unknown>;
    expect(p.kind).toBe("armed");
    expect(p.source).toBe("llm_agent");
    expect(p.id).toBe(100);
    expect(p.clientSetupId).toBe("atlas-1");
    expect(p.expiresAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("handles multiple setups in batch", async () => {
    // Two non-conflicting same-direction setups (different symbols would be
    // processed in separate calls; this test exercises envelope-level
    // batching of multiple armedSetups for the SAME symbol + direction).
    //
    // Note: opposite directions on the same symbol within a single envelope
    // are intentionally blocked by the direction_conflict gate (P8) — see
    // the dedicated test in worker.gateChain.test.ts. Two same-direction
    // setups are blocked by the duplicate_same_direction gate (P4). To
    // exercise the batch insert path we have to opt out of those gates by
    // using setups that don't collide on direction within the envelope.
    // The simplest way: arm one long and override the duplicate guard via
    // a fresh activeDirections set (which we can't here — gate is in-proc).
    // So we assert the documented behaviour: one accepts, the other
    // rejects with direction_conflict, and the batch continues.
    const env = makeEnvelope({
      armedSetups: [
        {
          clientSetupId: "a", symbol: "EUR/USD", direction: "long",
          trigger: { type: "price_break", level: 1.1 },
          entry: 1.1, stopLoss: 1.09, takeProfit: 1.12, riskRewardR: 2,
          expiresAt: "2026-01-01T00:00:00.000Z", rationale: "x",
        },
        {
          clientSetupId: "b", symbol: "EUR/USD", direction: "short",
          trigger: { type: "close_below", level: 1.15 },
          entry: 1.15, stopLoss: 1.16, takeProfit: 1.13, riskRewardR: 2,
          expiresAt: "2026-01-01T00:00:00.000Z", rationale: "y",
        },
      ],
    });
    const out = await persistArmedSetups({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.persisted).toHaveLength(1);
    expect(out.persisted[0].clientSetupId).toBe("a");
    expect(out.failed).toHaveLength(1);
    expect(out.failed[0].clientSetupId).toBe("b");
    expect(out.failed[0].error).toMatch(/direction_conflict/);
    expect(insertCalls).toHaveLength(1);
    expect(publishCalls).toHaveLength(1);
  });

  it("continues batch when one insert throws", async () => {
    let n = 0;
    _setPersistArmedDeps({
      insertSetup: vi.fn(async () => {
        n++;
        if (n === 1) throw new Error("dup key");
        return 200;
      }) as unknown as typeof import("../src/db/queries.js").insertSetup,
      publish: vi.fn(async () => {}),
    });
    const env = makeEnvelope({
      armedSetups: [
        { clientSetupId: "a", symbol: "EUR/USD", direction: "long",
          trigger: { type: "price_break", level: 1.1 },
          entry: 1.1, stopLoss: 1.09, takeProfit: 1.12, riskRewardR: 2,
          expiresAt: "2026-01-01T00:00:00.000Z", rationale: "x" },
        { clientSetupId: "b", symbol: "EUR/USD", direction: "short",
          trigger: { type: "close_below", level: 1.15 },
          entry: 1.15, stopLoss: 1.16, takeProfit: 1.13, riskRewardR: 2,
          expiresAt: "2026-01-01T00:00:00.000Z", rationale: "y" },
      ],
    });
    const out = await persistArmedSetups({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.persisted).toEqual([{ clientSetupId: "b", setupId: 200 }]);
    expect(out.failed).toEqual([{ clientSetupId: "a", error: "dup key" }]);
  });

  it("does not throw when publish fails", async () => {
    _setPersistArmedDeps({
      insertSetup: vi.fn(async () => 1) as unknown as typeof import("../src/db/queries.js").insertSetup,
      publish: vi.fn(async () => { throw new Error("redis down"); }),
    });
    const out = await persistArmedSetups({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: makeEnvelope(),
    });
    expect(out.persisted).toHaveLength(1);
    expect(out.failed).toEqual([]);
  });

  it("returns empty result when envelope has no armedSetups", async () => {
    const out = await persistArmedSetups({
      symbol: "EUR/USD", analysisId: 1, runId: "r",
      envelope: makeEnvelope({ armedSetups: [] }),
    });
    expect(out.persisted).toEqual([]);
    expect(out.failed).toEqual([]);
  });
});
