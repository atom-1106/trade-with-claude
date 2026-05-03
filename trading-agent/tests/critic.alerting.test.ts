import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { shouldAlert, maybeSendAlert } from "../src/critic/alerting/webhook.js";
import type { IssueReport } from "../src/critic/store/issueReport.js";

function makeReport(severity: IssueReport["severity"]): IssueReport {
  return {
    oneLineDescription: "one",
    detailed: "d",
    rule: { id: "r", name: "n", category: "c", baseSeverity: severity, escalates: false },
    layer: "A",
    severity,
    codePointers: [],
    relatedRunIds: ["run-1"],
    acceptanceCriteria: [],
  };
}

describe("critic/alerting/shouldAlert", () => {
  it("only critical new parents alert", () => {
    expect(shouldAlert({ severity: "critical", isNewParent: true,  absorbedByWontfix: false })).toBe(true);
    expect(shouldAlert({ severity: "critical", isNewParent: false, absorbedByWontfix: false })).toBe(false);
    expect(shouldAlert({ severity: "high",     isNewParent: true,  absorbedByWontfix: false })).toBe(false);
    expect(shouldAlert({ severity: "critical", isNewParent: true,  absorbedByWontfix: true  })).toBe(false);
  });
});

describe("critic/alerting/maybeSendAlert", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    (globalThis as { fetch: typeof fetch }).fetch = vi.fn(async () => new Response("ok", { status: 200 })) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("skips when no url configured", async () => {
    const r = await maybeSendAlert({
      findingId: 1, clusterId: "c", ruleId: "r",
      report: makeReport("critical"), isNewParent: true, absorbedByWontfix: false,
    }, { CRITIC_ALERT_WEBHOOK_URL: "" });
    expect(r.sent).toBe(false);
    expect(r.skipped).toBe("no_url");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("skips when severity policy rejects", async () => {
    const r = await maybeSendAlert({
      findingId: 1, clusterId: "c", ruleId: "r",
      report: makeReport("medium"), isNewParent: true, absorbedByWontfix: false,
    }, { CRITIC_ALERT_WEBHOOK_URL: "https://example/hook" });
    expect(r.sent).toBe(false);
    expect(r.skipped).toBe("policy");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("POSTs on critical new parent", async () => {
    const r = await maybeSendAlert({
      findingId: 42, clusterId: "c", ruleId: "r",
      report: makeReport("critical"), isNewParent: true, absorbedByWontfix: false,
    }, { CRITIC_ALERT_WEBHOOK_URL: "https://example/hook" });
    expect(r.sent).toBe(true);
    expect(r.status).toBe(200);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("reports error on non-2xx", async () => {
    (globalThis as { fetch: typeof fetch }).fetch = vi.fn(async () => new Response("bad", { status: 500 })) as typeof fetch;
    const r = await maybeSendAlert({
      findingId: 1, clusterId: "c", ruleId: "r",
      report: makeReport("critical"), isNewParent: true, absorbedByWontfix: false,
    }, { CRITIC_ALERT_WEBHOOK_URL: "https://example/hook" });
    expect(r.sent).toBe(false);
    expect(r.status).toBe(500);
    expect(r.skipped).toBe("error");
  });
});
