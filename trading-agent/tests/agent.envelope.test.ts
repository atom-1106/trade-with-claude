import { describe, it, expect } from "vitest";
import {
  AgentEnvelopeSchema,
  extractJsonObject,
  parseAgentEnvelope,
} from "../src/agent/contracts/agentEnvelope.js";

const validEnvelope = {
  schemaVersion: "atlas.v2",
  analysis: "HTF bullish, waiting for retracement into 1h OB.",
  immediateAction: null,
  armedSetups: [
    {
      clientSetupId: "eurusd-long-1h-ob-1",
      symbol: "EUR/USD",
      direction: "long",
      trigger: { type: "price_touch", level: 1.082 },
      entry: 1.082,
      stopLoss: 1.0795,
      takeProfit: 1.0875,
      riskRewardR: 2.2,
      expiresAt: new Date(Date.now() + 7_200_000).toISOString(),
      rationale: "1h OB at 1.082 stacked with htf.bias bullish (gate.G7=0.78).",
    },
  ],
  setupMutations: [],
  managementNotes: [],
  uncertaintyFlags: ["late_session"],
};

describe("AgentEnvelopeSchema", () => {
  it("accepts a well-formed envelope", () => {
    const r = AgentEnvelopeSchema.safeParse(validEnvelope);
    expect(r.success).toBe(true);
  });

  it("rejects unknown schemaVersion", () => {
    const bad = { ...validEnvelope, schemaVersion: "atlas.v1" };
    expect(AgentEnvelopeSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects negative entry", () => {
    const bad = {
      ...validEnvelope,
      armedSetups: [{ ...validEnvelope.armedSetups[0], entry: -1 }],
    };
    expect(AgentEnvelopeSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects unknown uncertainty flag", () => {
    const bad = { ...validEnvelope, uncertaintyFlags: ["mood_swing"] };
    expect(AgentEnvelopeSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects unknown trigger type", () => {
    const bad = {
      ...validEnvelope,
      armedSetups: [
        {
          ...validEnvelope.armedSetups[0],
          trigger: { type: "telepathy", level: 1.0 },
        },
      ],
    };
    expect(AgentEnvelopeSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects analysis longer than 600 chars", () => {
    const bad = { ...validEnvelope, analysis: "x".repeat(601) };
    expect(AgentEnvelopeSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects rationale longer than 280 chars", () => {
    const bad = {
      ...validEnvelope,
      armedSetups: [
        { ...validEnvelope.armedSetups[0], rationale: "x".repeat(281) },
      ],
    };
    expect(AgentEnvelopeSchema.safeParse(bad).success).toBe(false);
  });

  it("defaults arrays when omitted", () => {
    const minimal = {
      schemaVersion: "atlas.v2",
      analysis: "no action",
    };
    const r = AgentEnvelopeSchema.safeParse(minimal);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.armedSetups).toEqual([]);
      expect(r.data.setupMutations).toEqual([]);
      expect(r.data.managementNotes).toEqual([]);
      expect(r.data.uncertaintyFlags).toEqual([]);
    }
  });
});

describe("extractJsonObject", () => {
  it("returns the first balanced JSON object from a string", () => {
    const txt = 'thinking: "foo"  {"a":1,"b":2}  trailing';
    expect(extractJsonObject(txt)).toEqual({ a: 1, b: 2 });
  });

  it("handles braces inside strings", () => {
    const txt = '{"label":"with } brace inside","x":1}';
    expect(extractJsonObject(txt)).toEqual({
      label: "with } brace inside",
      x: 1,
    });
  });

  it("handles escaped quotes inside strings", () => {
    const txt = '{"q":"he said \\"hi\\""}';
    expect(extractJsonObject(txt)).toEqual({ q: 'he said "hi"' });
  });

  it("returns null when no JSON object exists", () => {
    expect(extractJsonObject("just prose")).toBeNull();
    expect(extractJsonObject("")).toBeNull();
  });

  it("skips an unparseable block and returns the next valid one", () => {
    const txt = "{not valid} {then this is}, {\"x\":1}";
    expect(extractJsonObject(txt)).toEqual({ x: 1 });
  });
});

describe("parseAgentEnvelope", () => {
  it("parses an envelope wrapped in prose", () => {
    const txt = `Here's my decision:\n${JSON.stringify(validEnvelope)}\nthanks.`;
    const r = parseAgentEnvelope(txt);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.envelope.armedSetups[0].clientSetupId).toBe("eurusd-long-1h-ob-1");
  });

  it("returns errors on duplicate clientSetupId", () => {
    const dupe = {
      ...validEnvelope,
      armedSetups: [
        validEnvelope.armedSetups[0],
        { ...validEnvelope.armedSetups[0], entry: 1.083 },
      ],
    };
    const r = parseAgentEnvelope(JSON.stringify(dupe));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/duplicate clientSetupId/);
  });

  it("returns no_json_object_found when text has none", () => {
    const r = parseAgentEnvelope("the model went off the rails");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain("no_json_object_found");
  });

  it("returns Zod errors with field paths on schema mismatch", () => {
    const bad = { ...validEnvelope, schemaVersion: "atlas.v1" };
    const r = parseAgentEnvelope(JSON.stringify(bad));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.some((e) => e.includes("schemaVersion"))).toBe(true);
      expect(r.raw).toBeDefined();
    }
  });
});
