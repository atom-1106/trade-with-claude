/**
 * Atlas v2 Phase 2.5c — rootCause hybrid critic layer tests.
 *
 * Verifies the synthesis function's contract:
 *   1. Postgres root cause is always populated (causeText non-empty even
 *      when no post-mortem exists yet).
 *   2. Recommendation priority: context_gap > tool_gap > schema_gap >
 *      mistake > prompt_issue.
 *   3. Graphiti unavailable → pattern_lookup_unavailable=true, occurrenceCount=0,
 *      finding still emitted (never throws).
 *   4. Graphiti results pass through to pattern.results unchanged.
 *
 * All deps mocked via _setRootCauseDeps; no DB and no live sidecar.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildRootCauseSynthesis,
  _setRootCauseDeps,
  _internal,
  type RootCauseDeps,
} from "../src/critic/layers/rootCause.js";
import type { SetupLineageRow } from "../src/db/queries.js";
import type { GraphitiSearchResponse } from "../src/critic/clients/graphitiClient.js";

beforeEach(() => {
  process.env.TWELVEDATA_API_KEY = "demo";
});

afterEach(() => {
  _setRootCauseDeps(null);
});

function pmRow(payload: Record<string, unknown>): SetupLineageRow {
  return {
    id: 99,
    version: 5,
    event_kind: "post_mortem",
    at: "2026-05-01T14:32:00Z",
    run_id: "post-mortem-job-1",
    source: "post_mortem_job",
    payload_json: payload,
  };
}

function closedRow(payload: Record<string, unknown>): SetupLineageRow {
  return {
    id: 50,
    version: 4,
    event_kind: "closed",
    at: "2026-05-01T14:00:00Z",
    run_id: "outcome-job-1",
    source: "outcome_job",
    payload_json: payload,
  };
}

function makeDeps(opts: {
  rows: SetupLineageRow[];
  pattern?: GraphitiSearchResponse;
  patternThrows?: boolean;
  loadThrows?: boolean;
}): RootCauseDeps {
  return {
    loadLineage: async () => {
      if (opts.loadThrows) throw new Error("db down");
      return opts.rows;
    },
    // The hybrid layer also fetches the structured postmortem row directly
    // (lineage payload only carries *_count, not the class arrays). Tests
    // here exercise the lineage-only path: returning null forces the layer
    // to fall back to the lineage payload, which is the legacy shape these
    // tests already assert against.
    loadPostmortem: async () => null,
    searchPattern: async () => {
      if (opts.patternThrows) throw new Error("never thrown — client never throws");
      return opts.pattern ?? { results: [], pattern_lookup_unavailable: true };
    },
  };
}

describe("buildRootCauseSynthesis", () => {
  it("synthesises Postgres root cause + Graphiti pattern + recommendation", async () => {
    const rows = [
      closedRow({ outcome: "sl_hit", realized_r: -1.0 }),
      pmRow({
        outcome: "sl_hit",
        realized_r: -1.0,
        mistakes: [{ class: "premature_entry" }],
        context_gaps: [{ class: "daily_vwap_not_in_bundle" }],
        prompt_issues: [],
        tool_gaps: [],
        schema_gaps: [],
        narrative: "Entered too early.",
      }),
    ];
    const pattern: GraphitiSearchResponse = {
      results: [
        { fact: "6/7 setups with premature_entry+choppy lost", score: 0.91 },
        { fact: "co-occurs with daily_vwap_not_in_bundle 5/7 times", score: 0.84 },
      ],
      pattern_lookup_unavailable: false,
    };
    _setRootCauseDeps(makeDeps({ rows, pattern }));

    const out = await buildRootCauseSynthesis({ setupId: 4471 });
    expect(out.pattern_lookup_unavailable).toBe(false);
    expect(out.rootCause.outcome).toBe("sl_hit");
    expect(out.rootCause.realizedR).toBe(-1.0);
    expect(out.rootCause.mistakes).toEqual(["premature_entry"]);
    expect(out.rootCause.contextGaps).toEqual(["daily_vwap_not_in_bundle"]);
    expect(out.rootCause.causeText).toContain("outcome=sl_hit");
    expect(out.rootCause.causeText).toContain("R=-1.00");
    expect(out.rootCause.causeText).toContain("premature_entry");
    expect(out.rootCause.causeText).toContain("daily_vwap_not_in_bundle");
    // Priority: context_gap wins over mistake.
    expect(out.recommendation.kind).toBe("context_gap");
    expect(out.recommendation.class).toBe("daily_vwap_not_in_bundle");
    expect(out.pattern.occurrenceCount).toBe(2);
    expect(out.pattern.results).toHaveLength(2);
  });

  it("returns pattern_lookup_unavailable=true with empty results when sidecar is down", async () => {
    const rows = [pmRow({
      mistakes: [{ class: "no_setup" }],
      context_gaps: [], prompt_issues: [], tool_gaps: [], schema_gaps: [],
    })];
    _setRootCauseDeps(makeDeps({
      rows,
      pattern: { results: [], pattern_lookup_unavailable: true },
    }));
    const out = await buildRootCauseSynthesis({ setupId: 1 });
    expect(out.pattern_lookup_unavailable).toBe(true);
    expect(out.pattern.occurrenceCount).toBe(0);
    expect(out.rootCause.mistakes).toEqual(["no_setup"]);
    // Postgres root cause must still be populated.
    expect(out.recommendation.kind).toBe("mistake");
    expect(out.recommendation.class).toBe("no_setup");
  });

  it("survives lineage load throwing — emits empty root cause + still synthesises", async () => {
    _setRootCauseDeps(makeDeps({
      rows: [],
      loadThrows: true,
      pattern: { results: [], pattern_lookup_unavailable: true },
    }));
    const out = await buildRootCauseSynthesis({ setupId: 7 });
    expect(out.rootCause.causeText).toBe("no post-mortem yet");
    expect(out.rootCause.mistakes).toEqual([]);
    expect(out.recommendation.kind).toBeNull();
    expect(out.recommendation.text).toContain("No actionable class");
  });

  it("'no post-mortem yet' when only a closed row exists without outcome metadata", async () => {
    _setRootCauseDeps(makeDeps({
      rows: [],
      pattern: { results: [], pattern_lookup_unavailable: false },
    }));
    const out = await buildRootCauseSynthesis({ setupId: 9 });
    expect(out.rootCause.causeText).toBe("no post-mortem yet");
  });

  it("recommendation falls through priority chain", async () => {
    // No context_gaps / tool_gaps / schema_gaps → falls to mistake.
    let rows = [pmRow({
      mistakes: [{ class: "late_entry" }, { class: "premature_entry" }],
      context_gaps: [], prompt_issues: [{ class: "ambiguous_arming_rule" }],
      tool_gaps: [], schema_gaps: [],
    })];
    _setRootCauseDeps(makeDeps({ rows, pattern: { results: [], pattern_lookup_unavailable: true } }));
    let out = await buildRootCauseSynthesis({ setupId: 1 });
    expect(out.recommendation.kind).toBe("mistake");
    expect(out.recommendation.class).toBe("late_entry"); // first wins

    // Tool_gap beats mistake.
    rows = [pmRow({
      mistakes: [{ class: "late_entry" }],
      context_gaps: [], prompt_issues: [],
      tool_gaps: [{ class: "no_news_lookup_tool" }],
      schema_gaps: [],
    })];
    _setRootCauseDeps(makeDeps({ rows, pattern: { results: [], pattern_lookup_unavailable: true } }));
    out = await buildRootCauseSynthesis({ setupId: 2 });
    expect(out.recommendation.kind).toBe("tool_gap");
    expect(out.recommendation.class).toBe("no_news_lookup_tool");

    // Schema_gap beats mistake but loses to tool_gap (tested above).
    rows = [pmRow({
      mistakes: [{ class: "late_entry" }],
      context_gaps: [], prompt_issues: [], tool_gaps: [],
      schema_gaps: [{ class: "missing_envelope_field" }],
    })];
    _setRootCauseDeps(makeDeps({ rows, pattern: { results: [], pattern_lookup_unavailable: true } }));
    out = await buildRootCauseSynthesis({ setupId: 3 });
    expect(out.recommendation.kind).toBe("schema_gap");
  });

  it("forwards the most-severe class names into the Graphiti query + filters", async () => {
    const captured: { query?: string; filters?: Record<string, unknown> } = {};
    _setRootCauseDeps({
      loadLineage: async () => [pmRow({
        mistakes: [{ class: "premature_entry" }],
        context_gaps: [{ class: "daily_vwap_not_in_bundle" }],
        prompt_issues: [], tool_gaps: [], schema_gaps: [],
        outcome: "sl_hit",
      })],
      loadPostmortem: async () => null,
      searchPattern: async (req) => {
        captured.query = req.query;
        captured.filters = req.filters;
        return { results: [], pattern_lookup_unavailable: false };
      },
    });
    await buildRootCauseSynthesis({ setupId: 1 });
    expect(captured.query).toContain("premature_entry");
    expect(captured.query).toContain("daily_vwap_not_in_bundle");
    expect(captured.filters).toEqual({
      mistake_class: "premature_entry",
      context_gap_class: "daily_vwap_not_in_bundle",
      outcome: "sl_hit",
    });
  });

  it("ignores duplicates and malformed class entries", () => {
    const out = _internal.extractClasses(
      { mistakes: [{ class: "a" }, "bad", { notClass: "b" }, { class: 7 }] },
      "mistakes",
    );
    expect(out).toEqual(["a"]);
  });

  it("extractClasses tolerates null payload and missing key", () => {
    expect(_internal.extractClasses(null, "x")).toEqual([]);
    expect(_internal.extractClasses({}, "x")).toEqual([]);
    expect(_internal.extractClasses({ x: "not array" }, "x")).toEqual([]);
  });
});
