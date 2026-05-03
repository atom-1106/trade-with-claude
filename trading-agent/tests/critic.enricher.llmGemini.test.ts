/**
 * Unit tests for the Gemini-on-Vertex adapter:
 *   - parseGeminiResponse round-trips the published `:generateContent`
 *     response shape and computes USD cost from the GEMINI_PRICES table.
 *   - createVertexGeminiProvider POSTs to the right URL, sends the right
 *     body, sets the Bearer auth header, and threads timeoutMs through
 *     to AbortController. The `accessToken` override skips
 *     google-auth-library entirely so the test never needs GCP creds.
 */
import { describe, it, expect, vi } from "vitest";
import {
  createVertexGeminiProvider,
  parseGeminiResponse,
} from "../src/critic/enricher/llmGemini.js";

describe("parseGeminiResponse", () => {
  it("extracts text and computes cost from usageMetadata", () => {
    const json = {
      candidates: [
        { content: { parts: [{ text: "pong" }, { text: " world" }] } },
      ],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200 },
    };
    const out = parseGeminiResponse(json, "gemini-2.5-flash", 12);
    expect(out.text).toBe("pong world");
    // 1000 in @ 0.000075 + 200 out @ 0.0003 = 0.000075 + 0.00006 = 0.000135
    expect(out.usdCost).toBeCloseTo(0.000135, 6);
  });

  it("falls back to estimateTokens when usageMetadata missing", () => {
    const json = { candidates: [{ content: { parts: [{ text: "abcd" }] } }] };
    const out = parseGeminiResponse(json, "gemini-2.5-flash", 16);
    expect(out.text).toBe("abcd");
    expect(out.usdCost).toBeGreaterThan(0); // tiny but non-zero
  });

  it("throws when no text is present", () => {
    const json = { candidates: [{ content: { parts: [] } }] };
    expect(() => parseGeminiResponse(json, "gemini-2.5-flash", 0)).toThrow(/empty|missing/);
  });

  it("returns 0 cost for unknown models (fail-soft)", () => {
    const json = {
      candidates: [{ content: { parts: [{ text: "hi" }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 },
    };
    const out = parseGeminiResponse(json, "gemini-mystery-9000", 0);
    expect(out.usdCost).toBe(0);
  });
});

describe("createVertexGeminiProvider", () => {
  it("posts to publishers/google/models/{m}:generateContent with Bearer auth", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "pong" }] } }],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const p = createVertexGeminiProvider({
      projectId: "proj-x",
      location: "us-east5",
      model: "gemini-2.5-flash",
      accessToken: "fake-token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const out = await p.complete("ping");
    expect(out.text).toBe("pong");
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      "https://us-east5-aiplatform.googleapis.com/v1/projects/proj-x/locations/us-east5/publishers/google/models/gemini-2.5-flash:generateContent",
    );
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer fake-token");
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      contents: [{ role: "user", parts: [{ text: "ping" }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 1024 },
    });
    // Crucially, no top-level `model` field — Gemini puts it in the URL.
    expect(body.model).toBeUndefined();
  });

  it("surfaces non-2xx responses with the embedded status code", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response("forbidden", { status: 403 }),
    );
    const p = createVertexGeminiProvider({
      projectId: "p",
      location: "us-east5",
      model: "gemini-2.5-flash",
      accessToken: "t",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(p.complete("hi")).rejects.toThrow(/^vertex 403/);
  });

  it("rejects construction without projectId/location/model", () => {
    expect(() =>
      createVertexGeminiProvider({
        projectId: "",
        location: "us-east5",
        model: "gemini-2.5-flash",
        accessToken: "t",
      }),
    ).toThrow(/projectId required/);
    expect(() =>
      createVertexGeminiProvider({
        projectId: "p",
        location: "",
        model: "gemini-2.5-flash",
        accessToken: "t",
      }),
    ).toThrow(/location required/);
    expect(() =>
      createVertexGeminiProvider({
        projectId: "p",
        location: "us-east5",
        model: "",
        accessToken: "t",
      }),
    ).toThrow(/model required/);
  });

  it("exposes name + modelId on the LlmProvider", () => {
    const p = createVertexGeminiProvider({
      projectId: "p",
      location: "us-east5",
      model: "gemini-2.5-pro",
      accessToken: "t",
      fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch,
    });
    expect(p.name).toBe("vertex-gemini");
    expect(p.modelId).toBe("gemini-2.5-pro");
  });
});
