/**
 * Phase 2.5b — Tests for improvement_candidates query helpers.
 *
 * Mocks the pg pool so we can assert on the SQL fragments + arg lists
 * (filter combos, default limit, ordering) without touching a real DB.
 * Also exercises the upsert validation guard for status='duplicate_of'.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const queryMock = vi.fn();
vi.mock("../src/db/timescale.js", () => ({
  getPool: () => ({ query: queryMock }),
}));

import {
  listImprovementCandidates,
  upsertImprovementCandidateState,
} from "../src/db/queries.js";

beforeEach(() => {
  queryMock.mockReset();
});

describe("listImprovementCandidates", () => {
  it("issues no WHERE clause + default limit when no filters supplied", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const r = await listImprovementCandidates();
    expect(r).toEqual([]);
    const [sql, args] = queryMock.mock.calls[0];
    expect(sql).not.toMatch(/WHERE/);
    expect(sql).toMatch(/ORDER BY occurrence_count DESC, last_seen DESC/);
    expect(sql).toMatch(/LIMIT \$1/);
    expect(args).toEqual([100]);
  });

  it("filters by kind only", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await listImprovementCandidates({ kind: "mistake", limit: 25 });
    const [sql, args] = queryMock.mock.calls[0];
    expect(sql).toMatch(/WHERE kind = \$1/);
    expect(sql).toMatch(/LIMIT \$2/);
    expect(args).toEqual(["mistake", 25]);
  });

  it("filters by kind + status combined", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await listImprovementCandidates({ kind: "tool_gap", status: "shipped", limit: 7 });
    const [sql, args] = queryMock.mock.calls[0];
    expect(sql).toMatch(/WHERE kind = \$1 AND status = \$2/);
    expect(args).toEqual(["tool_gap", "shipped", 7]);
  });

  it("clamps limit to [1,500]", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await listImprovementCandidates({ limit: 99999 });
    expect(queryMock.mock.calls[0][1]).toEqual([500]);

    queryMock.mockResolvedValueOnce({ rows: [] });
    await listImprovementCandidates({ limit: 0 });
    expect(queryMock.mock.calls[1][1]).toEqual([100]);  // 0 → falsy fallback

    queryMock.mockResolvedValueOnce({ rows: [] });
    await listImprovementCandidates({ limit: -5 });
    expect(queryMock.mock.calls[2][1]).toEqual([1]);
  });

  it("normalises rows from the view (numbers, dates, defaults)", async () => {
    const now = new Date("2026-05-01T10:00:00Z");
    queryMock.mockResolvedValueOnce({ rows: [{
      kind: "context_gap",
      class: "daily_vwap_not_in_bundle",
      occurrence_count: "9",
      distinct_setups: "5",
      first_seen: now,
      last_seen: now,
      avg_confidence: "0.72",
      status: null,
      curation_notes: null,
      duplicate_of_kind: null,
      duplicate_of_class: null,
      curation_updated_at: null,
    }] });
    const r = await listImprovementCandidates();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      kind: "context_gap",
      class: "daily_vwap_not_in_bundle",
      occurrence_count: 9,
      distinct_setups: 5,
      avg_confidence: 0.72,
      status: "open",                      // null → "open" default
      first_seen: now.toISOString(),
      curation_updated_at: null,
    });
  });

  it("returns [] on query throw (graceful)", async () => {
    queryMock.mockRejectedValueOnce(new Error("pg down"));
    const r = await listImprovementCandidates();
    expect(r).toEqual([]);
  });
});

describe("upsertImprovementCandidateState", () => {
  it("upserts an open candidate (no dup fields)", async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    await upsertImprovementCandidateState({
      kind: "mistake",
      class: "premature_entry",
      status: "investigating",
      notes: "looking at HTF gating",
    });
    const [sql, args] = queryMock.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO improvement_candidates_state/);
    expect(sql).toMatch(/ON CONFLICT \(kind, class\) DO UPDATE/);
    expect(args).toEqual([
      "mistake", "premature_entry", "investigating",
      "looking at HTF gating", null, null,
    ]);
  });

  it("upserts a duplicate_of candidate when both dup fields present", async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    await upsertImprovementCandidateState({
      kind: "mistake",
      class: "late_entry",
      status: "duplicate_of",
      duplicate_of_kind: "mistake",
      duplicate_of_class: "premature_entry",
    });
    const args = queryMock.mock.calls[0][1];
    expect(args[4]).toBe("mistake");
    expect(args[5]).toBe("premature_entry");
  });

  it("rejects duplicate_of without duplicate_of_{kind,class}", async () => {
    await expect(
      upsertImprovementCandidateState({
        kind: "mistake",
        class: "late_entry",
        status: "duplicate_of",
      }),
    ).rejects.toThrow(/duplicate_of requires/);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("defaults notes/dup fields to null when omitted", async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    await upsertImprovementCandidateState({
      kind: "context_gap",
      class: "atr_missing",
      status: "open",
    });
    expect(queryMock.mock.calls[0][1]).toEqual([
      "context_gap", "atr_missing", "open", null, null, null,
    ]);
  });
});
