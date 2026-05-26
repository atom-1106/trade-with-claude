/**
 * Regression test for the reevaluator's SQL gate.
 *
 * Bug context (#327 / #331, GBP/USD, 2026-05-18):
 *   The agent cancelled setup #327 via M9_MutateSetup (tools-mode). Tools-
 *   mode cancel writes lineage `event_kind='cancelled'` and flips the row's
 *   `status` column to `'cancelled'` — but does NOT patch the legacy
 *   `payload.cancelled=true` flag (that flag is only written by the
 *   envelope-mode mutation path in `agentSetupMutations.ts`).
 *
 *   The reevaluator's `listActive` SQL was filtering with
 *     `AND COALESCE(payload->>'cancelled','') <> 'true'`
 *   so the cancelled #327 slipped through and was re-triggered ~58 minutes
 *   later, eventually hitting SL. Same path repro'd #331.
 *
 *   The fix replaces the payload-based gate with the authoritative
 *   `status = 'armed'` column check. This file pins that contract.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const queryMock = vi.fn();
vi.mock("../src/db/timescale.js", () => ({
  getPool: () => ({ query: queryMock }),
}));
vi.mock("../src/db/redis.js", () => ({
  publish: vi.fn(async () => 1),
  channels: { setupTriggered: () => "x", setupExpired: () => "x" },
}));

import { _setReevaluatorDeps, reevaluateAtlasSetups } from "../src/worker/agentSetupReevaluator.js";

beforeEach(() => {
  queryMock.mockReset();
  // Reset to realDeps so the SQL path is exercised.
  _setReevaluatorDeps(null);
});

describe("reevaluator realDeps.listActive SQL", () => {
  it("filters by status='armed' (NOT by legacy payload.cancelled flag)", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await reevaluateAtlasSetups({
      symbol: "GBP/USD",
      latestCandle: {
        open: 1.3, high: 1.31, low: 1.29, close: 1.305, volume: 1,
        timestamp: "2026-05-18T10:00:00Z", index: 0,
      },
      runId: "regression-327",
    });
    expect(queryMock).toHaveBeenCalledOnce();
    const [sql, args] = queryMock.mock.calls[0];
    // Primary contract: authoritative status-column gate
    expect(sql).toMatch(/status\s*=\s*'armed'/);
    // Regression guard: must NOT rely on the legacy payload flags that
    // tools-mode cancels never set.
    expect(sql).not.toMatch(/payload->>'cancelled'/);
    expect(sql).not.toMatch(/payload->>'triggered'/);
    expect(sql).not.toMatch(/payload->>'expired'/);
    // Still scoped by symbol + atlas marker.
    expect(sql).toMatch(/symbol\s*=\s*\$1/);
    expect(sql).toMatch(/payload->>'atlas'\s*=\s*'true'/);
    expect(args).toEqual(["GBP/USD"]);
  });
});
