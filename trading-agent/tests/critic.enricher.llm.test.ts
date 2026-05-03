/**
 * Layer D — LLM enricher (`enricher/llm.ts`).
 *
 * Pure tests for prompt building, JSON parsing, the heuristic fallback,
 * and the provider integration; no DB. The sweep helper that calls
 * `updateFindingEnrichment` is covered separately in
 * `critic.scheduler.test.ts`-style fake-pg tests below.
 */
import { describe, it, expect } from "vitest";
import {
  buildLlmPrompt,
  parseLlmJson,
  heuristicEnrich,
  llmEnrichFinding,
  type LlmProvider,
} from "../src/critic/enricher/llm.js";
import type { IssueReport } from "../src/critic/store/issueReport.js";

function mkReport(overrides: Partial<IssueReport> = {}): IssueReport {
  return {
    oneLineDescription: "trend setup at 0.7 score lost 12 pips",
    detailed: "Detailed body for finding.",
    rule: { id: "lucky_win", name: "Lucky win heuristic",
      category: "outcome_anomaly", baseSeverity: "high", escalates: true },
    layer: "A",
    severity: "high",
    codePointers: [{ file: "src/x.ts", symbol_name: "scoreEntry",
      line_start: 10, line_end: 20 }],
    relatedRunIds: ["r-1"],
    acceptanceCriteria: [
      { label: "ac1", command: "npm test", expect: "passes" },
    ],
    ...overrides,
  };
}

describe("critic/enricher/llm — buildLlmPrompt", () => {
  it("contains the rule id and severity", () => {
    const p = buildLlmPrompt(mkReport());
    expect(p).toContain("lucky_win");
    expect(p).toContain("high");
    expect(p).toContain("scoreEntry");
  });
});

describe("critic/enricher/llm — parseLlmJson", () => {
  it("extracts the first balanced JSON object", () => {
    const out = parseLlmJson("garbage prefix {\"narrative\":\"ok\",\"fixOptions\":[\"a\"]} trailing");
    expect(out?.narrative).toBe("ok");
    expect(out?.fixOptions).toEqual(["a"]);
  });

  it("returns null on missing braces", () => {
    expect(parseLlmJson("no json here")).toBeNull();
    expect(parseLlmJson("")).toBeNull();
  });

  it("returns null on broken JSON inside braces", () => {
    expect(parseLlmJson("{not json}")).toBeNull();
  });
});

describe("critic/enricher/llm — heuristicEnrich", () => {
  it("produces a one-line, fix options, risk callout for outcome_anomaly", () => {
    const e = heuristicEnrich(mkReport());
    expect(e.rewrittenOneLine).toContain("HIGH");
    expect(e.rewrittenOneLine).toContain("Lucky win");
    expect(e.proposedFixOptions?.length).toBeGreaterThan(0);
    expect(e.riskCallout).toMatch(/Outcome shape/i);
    expect(e.model).toBe("heuristic@v1");
  });

  it("preserves the original acceptanceCriteria", () => {
    const r = mkReport();
    const e = heuristicEnrich(r);
    expect(e.refinedAcceptanceCriteria).toBe(r.acceptanceCriteria);
  });

  it("category-specific risk callout for counterfactual", () => {
    const e = heuristicEnrich(mkReport({
      rule: { id: "score_threshold_sweep", name: "sweep",
        category: "counterfactual", baseSeverity: "medium", escalates: true },
    }));
    expect(e.riskCallout).toMatch(/Counterfactual/i);
  });
});

describe("critic/enricher/llm — llmEnrichFinding", () => {
  const okProvider: LlmProvider = {
    name: "fake-llm",
    modelId: "fake-llm@v9",
    async complete() {
      return {
        text: "{\"narrative\":\"Score gate misfired on a noisy bar.\","
          + "\"rootCauseHypothesis\":\"Score includes ATR which spiked due to news.\","
          + "\"fixOptions\":[\"Cap ATR contribution\",\"Bypass on news\"],"
          + "\"refinedAcceptanceCriteria\":[{\"label\":\"replay\",\"command\":\"node replay.js\",\"expect\":\"score < 0.5\"}]}",
        usdCost: 0.0042,
      };
    },
  };

  it("merges the LLM JSON into report.enrichment and stamps model + cost", async () => {
    const r = mkReport();
    const out = await llmEnrichFinding(r, okProvider, { nowISO: "2026-04-23T00:00:00Z" });
    expect(out.fellBack).toBe(false);
    expect(out.providerName).toBe("fake-llm");
    expect(out.model).toBe("fake-llm@v9");
    expect(out.usdCost).toBe(0.0042);
    expect(out.report.enrichment?.rewrittenOneLine).toMatch(/Score gate/);
    expect(out.report.enrichment?.proposedFixOptions?.length).toBe(2);
    expect(out.report.enrichment?.refinedAcceptanceCriteria?.[0].label).toBe("replay");
    expect(out.report.enrichment?.riskCallout).toMatch(/ATR/);
    expect(out.report.enrichment?.enrichedAt).toBe("2026-04-23T00:00:00Z");
    // Original report not mutated.
    expect(r.enrichment).toBeUndefined();
  });

  it("falls back to heuristic when JSON parsing fails", async () => {
    const broken: LlmProvider = {
      name: "broken",
      async complete() { return { text: "not actually json" }; },
    };
    const out = await llmEnrichFinding(mkReport(), broken, { nowISO: "2026-04-23T00:00:00Z" });
    expect(out.fellBack).toBe(true);
    expect(out.providerName).toBe("heuristic");
    expect(out.report.enrichment?.model).toBe("heuristic@v1");
  });

  it("falls back to heuristic when provider throws", async () => {
    const throws: LlmProvider = {
      name: "throws",
      async complete() { throw new Error("network down"); },
    };
    const out = await llmEnrichFinding(mkReport(), throws);
    expect(out.fellBack).toBe(true);
    expect(out.report.enrichment?.model).toBe("heuristic@v1");
  });

  it("re-throws when heuristicFallback=false and parsing fails", async () => {
    const broken: LlmProvider = {
      name: "broken",
      async complete() { return { text: "not json" }; },
    };
    await expect(
      llmEnrichFinding(mkReport(), broken, { heuristicFallback: false }),
    ).rejects.toThrow(/not valid JSON/);
  });

  it("filters non-string fixOptions and bad acceptanceCriteria entries", async () => {
    const messy: LlmProvider = {
      name: "messy",
      async complete() {
        return {
          text: "{\"narrative\":\"ok\","
            + "\"fixOptions\":[\"a\",42,null,\"b\"],"
            + "\"refinedAcceptanceCriteria\":["
            + "{\"label\":\"good\",\"command\":\"x\",\"expect\":\"y\"},"
            + "{\"missing\":\"fields\"}"
            + "]}",
        };
      },
    };
    const out = await llmEnrichFinding(mkReport(), messy);
    expect(out.report.enrichment?.proposedFixOptions).toEqual(["a", "b"]);
    expect(out.report.enrichment?.refinedAcceptanceCriteria?.length).toBe(1);
  });
});
