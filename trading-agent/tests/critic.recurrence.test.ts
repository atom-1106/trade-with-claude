import { describe, it, expect } from "vitest";
import { escalateBySeverityRule } from "../src/critic/clustering/recurrence.js";

describe("critic/clustering/recurrence", () => {
  it("does nothing when escalates=false", () => {
    const r = escalateBySeverityRule({ baseSeverity: "low", currentSeverity: "low", escalates: false, count24h: 100, count7d: 100 });
    expect(r.changed).toBe(false);
    expect(r.newSeverity).toBe("low");
  });

  it("critical never escalates further", () => {
    const r = escalateBySeverityRule({ baseSeverity: "critical", currentSeverity: "critical", escalates: true, count24h: 100, count7d: 100 });
    expect(r.changed).toBe(false);
    expect(r.newSeverity).toBe("critical");
  });

  it("3+/24h bumps +1 from base", () => {
    const r = escalateBySeverityRule({ baseSeverity: "low", currentSeverity: "low", escalates: true, count24h: 3, count7d: 3 });
    expect(r.newSeverity).toBe("medium");
    expect(r.changed).toBe(true);
  });

  it("5+/7d (without 24h trigger) bumps +1", () => {
    const r = escalateBySeverityRule({ baseSeverity: "low", currentSeverity: "low", escalates: true, count24h: 1, count7d: 5 });
    expect(r.newSeverity).toBe("medium");
    expect(r.changed).toBe(true);
  });

  it("10+/7d bumps +2", () => {
    const r = escalateBySeverityRule({ baseSeverity: "low", currentSeverity: "low", escalates: true, count24h: 5, count7d: 10 });
    expect(r.newSeverity).toBe("high");
    expect(r.changed).toBe(true);
  });

  it("escalation is capped at critical", () => {
    const r = escalateBySeverityRule({ baseSeverity: "high", currentSeverity: "high", escalates: true, count24h: 100, count7d: 100 });
    expect(r.newSeverity).toBe("critical");
  });

  it("de-escalates back to base when recurrence fades", () => {
    const r = escalateBySeverityRule({ baseSeverity: "low", currentSeverity: "high", escalates: true, count24h: 0, count7d: 0 });
    expect(r.newSeverity).toBe("low");
    expect(r.changed).toBe(true);
  });
});
