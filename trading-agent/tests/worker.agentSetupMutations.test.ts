/**
 * Tests for applySetupMutations (Phase 1.5 item 14).
 *
 * Mocks findById / findByClientSetupId / updateSetup / publish via
 * _setMutationDeps so we can assert on resolution + patch-payload shape
 * without touching Postgres or Redis.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  applySetupMutations,
  _setMutationDeps,
  type MutationDeps,
} from "../src/worker/agentSetupMutations.js";
import type { AgentEnvelope } from "../src/agent/contracts/agentEnvelope.js";

function makeEnvelope(
  mutations: AgentEnvelope["setupMutations"],
): AgentEnvelope {
  return {
    schemaVersion: "atlas.v2",
    analysis: "Test analysis paragraph.",
    immediateAction: null,
    armedSetups: [],
    setupMutations: mutations,
    managementNotes: [],
    uncertaintyFlags: [],
  };
}

describe("applySetupMutations", () => {
  let updateCalls: Array<{
    id: number;
    cols: { stop?: number; target?: number };
    payloadPatch: Record<string, unknown>;
  }>;
  let publishCalls: Array<{ channel: string; payload: unknown }>;
  let deps: MutationDeps;

  beforeEach(() => {
    updateCalls = [];
    publishCalls = [];
    deps = {
      findById: vi.fn(async (id: number) =>
        id === 100
          ? { id: 100, symbol: "EUR/USD", payload: { atlas: true, clientSetupId: "by-id" } }
          : null,
      ),
      findByClientSetupId: vi.fn(async (cid: string) =>
        cid === "atlas-1"
          ? { id: 200, symbol: "EUR/USD", payload: { atlas: true, clientSetupId: "atlas-1" } }
          : cid === "wrong-symbol"
            ? { id: 300, symbol: "GBP/USD", payload: { atlas: true, clientSetupId: "wrong-symbol" } }
            : null,
      ),
      updateSetup: vi.fn(async (id, cols, payloadPatch) => {
        updateCalls.push({ id, cols, payloadPatch });
      }),
      publish: vi.fn(async (channel: string, payload: unknown) => {
        publishCalls.push({ channel, payload });
      }),
    };
    _setMutationDeps(deps);
  });

  afterEach(() => {
    _setMutationDeps(null);
  });

  it("resolves clientSetupId and applies update with stopLoss+takeProfit", async () => {
    const env = makeEnvelope([
      {
        targetId: "atlas-1",
        action: "update",
        patch: { stopLoss: 1.095, takeProfit: 1.13 },
        reason: "Tighten stop after MTF break",
      },
    ]);
    const out = await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.applied).toEqual([{ targetId: "atlas-1", setupId: 200, action: "update" }]);
    expect(updateCalls).toHaveLength(1);
    const call = updateCalls[0];
    expect(call.id).toBe(200);
    expect(call.cols).toEqual({ stop: 1.095, target: 1.13 });
    expect(call.payloadPatch.stopLoss).toBe(1.095);
    expect(call.payloadPatch.takeProfit).toBe(1.13);
    expect((call.payloadPatch.lastMutation as Record<string, unknown>).action).toBe("update");
    expect((call.payloadPatch.lastMutation as Record<string, unknown>).reason).toBe("Tighten stop after MTF break");
  });

  it("resolves numeric targetId via findById", async () => {
    const env = makeEnvelope([
      { targetId: "100", action: "cancel", reason: "Invalidated by HTF flip" },
    ]);
    const out = await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.applied).toEqual([{ targetId: "100", setupId: 100, action: "cancel" }]);
    expect(deps.findById).toHaveBeenCalledWith(100);
  });

  it("cancel action sets cancelled+cancelReason+cancelledAt; no column changes", async () => {
    const env = makeEnvelope([
      { targetId: "atlas-1", action: "cancel", reason: "News risk" },
    ]);
    await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(updateCalls).toHaveLength(1);
    const { cols, payloadPatch } = updateCalls[0];
    expect(cols).toEqual({});
    expect(payloadPatch.cancelled).toBe(true);
    expect(payloadPatch.cancelReason).toBe("News risk");
    expect(typeof payloadPatch.cancelledAt).toBe("string");
  });

  it("update action carries trigger + expiresAt patch into payload", async () => {
    const env = makeEnvelope([
      {
        targetId: "atlas-1",
        action: "update",
        patch: {
          trigger: { type: "close_above", level: 1.108 },
          expiresAt: "2026-06-01T00:00:00.000Z",
        },
        reason: "Shift trigger after sweep",
      },
    ]);
    await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(updateCalls).toHaveLength(1);
    const { cols, payloadPatch } = updateCalls[0];
    expect(cols).toEqual({});
    expect(payloadPatch.trigger).toEqual({ type: "close_above", level: 1.108 });
    expect(payloadPatch.expiresAt).toBe("2026-06-01T00:00:00.000Z");
  });

  it("records notFound when targetId resolves to nothing", async () => {
    const env = makeEnvelope([
      { targetId: "nope", action: "cancel", reason: "x" },
    ]);
    const out = await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.applied).toEqual([]);
    expect(out.notFound).toEqual([{ targetId: "nope", reason: "no matching setup" }]);
    expect(updateCalls).toHaveLength(0);
  });

  it("rejects mutation when symbol mismatches", async () => {
    const env = makeEnvelope([
      { targetId: "wrong-symbol", action: "cancel", reason: "x" },
    ]);
    const out = await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.applied).toEqual([]);
    expect(out.notFound[0].targetId).toBe("wrong-symbol");
    expect(out.notFound[0].reason).toContain("symbol mismatch");
    expect(updateCalls).toHaveLength(0);
  });

  it("publishes a kind:mutated event per applied mutation", async () => {
    const env = makeEnvelope([
      { targetId: "atlas-1", action: "update", patch: { stopLoss: 1.1 }, reason: "x" },
    ]);
    await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(publishCalls).toHaveLength(1);
    expect(publishCalls[0].channel).toBe("setups");
    const p = publishCalls[0].payload as Record<string, unknown>;
    expect(p.kind).toBe("mutated");
    expect(p.action).toBe("update");
    expect(p.id).toBe(200);
    expect(p.targetId).toBe("atlas-1");
  });

  it("continues batch when one updateSetup throws", async () => {
    let n = 0;
    deps.updateSetup = vi.fn(async () => {
      n++;
      if (n === 1) throw new Error("constraint violated");
    });
    _setMutationDeps(deps);
    const env = makeEnvelope([
      { targetId: "atlas-1", action: "cancel", reason: "x" },
      { targetId: "100", action: "cancel", reason: "y" },
    ]);
    const out = await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.applied).toEqual([{ targetId: "100", setupId: 100, action: "cancel" }]);
    expect(out.failed).toEqual([{ targetId: "atlas-1", error: "constraint violated" }]);
  });

  it("does not throw when publish fails", async () => {
    deps.publish = vi.fn(async () => { throw new Error("redis down"); });
    _setMutationDeps(deps);
    const env = makeEnvelope([
      { targetId: "atlas-1", action: "cancel", reason: "x" },
    ]);
    const out = await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: env,
    });
    expect(out.applied).toHaveLength(1);
    expect(out.failed).toEqual([]);
  });

  it("returns empty result when envelope has no mutations", async () => {
    const out = await applySetupMutations({
      symbol: "EUR/USD", analysisId: 1, runId: "r", envelope: makeEnvelope([]),
    });
    expect(out.applied).toEqual([]);
    expect(out.notFound).toEqual([]);
    expect(out.failed).toEqual([]);
  });
});
