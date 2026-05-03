import { describe, it, expect } from "vitest";
import {
  estimateTokens,
  priceUsd,
  parseOpenAiResponse,
  parseAnthropicResponse,
  createOpenAiProvider,
  createAnthropicProvider,
  providerFromEnv,
} from "../src/critic/enricher/llmHttp.js";

describe("llmHttp utilities", () => {
  it("estimateTokens uses ~4 chars/token", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("a".repeat(100))).toBe(25);
  });

  it("priceUsd returns 0 for unknown model", () => {
    expect(priceUsd({ "x": { in: 1, out: 2 } }, "y", 1000, 1000)).toBe(0);
  });

  it("priceUsd computes input+output", () => {
    const got = priceUsd({ a: { in: 0.001, out: 0.002 } }, "a", 2000, 500);
    expect(got).toBeCloseTo(0.001 * 2 + 0.002 * 0.5, 10);
  });
});

describe("parseOpenAiResponse", () => {
  it("extracts text and usage cost", () => {
    const res = parseOpenAiResponse({
      choices: [{ message: { content: "hello" } }],
      usage: { prompt_tokens: 1000, completion_tokens: 500 },
    }, "gpt-4o-mini");
    expect(res.text).toBe("hello");
    // gpt-4o-mini: 0.00015 in, 0.0006 out per 1K
    expect(res.usdCost).toBeCloseTo(0.00015 + 0.0006 * 0.5, 10);
  });

  it("estimates completion tokens when usage missing", () => {
    const res = parseOpenAiResponse({
      choices: [{ message: { content: "x".repeat(40) } }],
    }, "gpt-4o-mini");
    expect(res.text.length).toBe(40);
    expect((res.usdCost ?? 0)).toBeGreaterThan(0);
  });

  it("throws on missing content", () => {
    expect(() => parseOpenAiResponse({ choices: [] }, "gpt-4o-mini")).toThrow();
  });
});

describe("parseAnthropicResponse", () => {
  it("picks the first text content block", () => {
    const res = parseAnthropicResponse({
      content: [
        { type: "tool_use" },
        { type: "text", text: "answer" },
      ],
      usage: { input_tokens: 200, output_tokens: 100 },
    }, "claude-3-5-haiku-latest", 800);
    expect(res.text).toBe("answer");
    // 0.0008 * 0.2 + 0.004 * 0.1
    expect(res.usdCost).toBeCloseTo(0.0008 * 0.2 + 0.004 * 0.1, 10);
  });

  it("throws on missing text block", () => {
    expect(() => parseAnthropicResponse({ content: [] }, "claude-3-5-haiku-latest", 0)).toThrow();
  });
});

function makeFetch(handler: (url: string, init: RequestInit) => Promise<Response>): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init ?? {})) as unknown as typeof fetch;
}

describe("createOpenAiProvider", () => {
  it("posts to /chat/completions with bearer auth and parses 200", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: any = null;
    const fetchImpl = makeFetch(async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers as Record<string, string>;
      capturedBody = JSON.parse(init.body as string);
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"narrative":"hi"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const p = createOpenAiProvider({ apiKey: "sk-test", model: "gpt-4o-mini", fetchImpl });
    const out = await p.complete("hello world");
    expect(capturedUrl).toBe("https://api.openai.com/v1/chat/completions");
    expect(capturedHeaders.authorization).toBe("Bearer sk-test");
    expect(capturedBody.model).toBe("gpt-4o-mini");
    expect(capturedBody.messages[0].content).toBe("hello world");
    expect(out.text).toBe('{"narrative":"hi"}');
    expect(out.usdCost).toBeGreaterThan(0);
  });

  it("throws on non-2xx (so the enricher heuristic-fallback triggers)", async () => {
    const fetchImpl = makeFetch(async () => new Response("rate limited", { status: 429 }));
    const p = createOpenAiProvider({ apiKey: "sk", fetchImpl });
    await expect(p.complete("x")).rejects.toThrow(/openai 429/);
  });

  it("throws on 500", async () => {
    const fetchImpl = makeFetch(async () => new Response("boom", { status: 500 }));
    const p = createOpenAiProvider({ apiKey: "sk", fetchImpl });
    await expect(p.complete("x")).rejects.toThrow(/openai 500/);
  });
});

describe("createAnthropicProvider", () => {
  it("posts to /messages with x-api-key + anthropic-version and parses 200", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedUrl = "";
    const fetchImpl = makeFetch(async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers as Record<string, string>;
      return new Response(JSON.stringify({
        content: [{ type: "text", text: '{"narrative":"hello"}' }],
        usage: { input_tokens: 8, output_tokens: 4 },
      }), { status: 200 });
    });
    const p = createAnthropicProvider({ apiKey: "ak", model: "claude-3-5-haiku-latest", fetchImpl });
    const out = await p.complete("hi");
    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedHeaders["x-api-key"]).toBe("ak");
    expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(out.text).toBe('{"narrative":"hello"}');
  });

  it("throws on non-2xx", async () => {
    const fetchImpl = makeFetch(async () => new Response("nope", { status: 401 }));
    const p = createAnthropicProvider({ apiKey: "ak", fetchImpl });
    await expect(p.complete("x")).rejects.toThrow(/anthropic 401/);
  });
});

describe("providerFromEnv", () => {
  it("returns null when no keys present", () => {
    expect(providerFromEnv({} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("returns null when CRITIC_LLM_PROVIDER=disabled", () => {
    const p = providerFromEnv({
      CRITIC_LLM_PROVIDER: "disabled",
      CRITIC_LLM_API_KEY: "sk",
    } as unknown as NodeJS.ProcessEnv);
    expect(p).toBeNull();
  });

  it("returns null when provider is set but key is missing", () => {
    const p = providerFromEnv({
      CRITIC_LLM_PROVIDER: "openai",
    } as unknown as NodeJS.ProcessEnv);
    expect(p).toBeNull();
  });

  it("ignores legacy OPENAI_API_KEY without CRITIC_LLM_PROVIDER", () => {
    const p = providerFromEnv({ OPENAI_API_KEY: "sk" } as unknown as NodeJS.ProcessEnv);
    expect(p).toBeNull();
  });

  it("ignores legacy ANTHROPIC_API_KEY without CRITIC_LLM_PROVIDER", () => {
    const p = providerFromEnv({ ANTHROPIC_API_KEY: "ak" } as unknown as NodeJS.ProcessEnv);
    expect(p).toBeNull();
  });

  it("builds an openai provider from CRITIC_LLM_PROVIDER + CRITIC_LLM_API_KEY", () => {
    const p = providerFromEnv({
      CRITIC_LLM_PROVIDER: "openai",
      CRITIC_LLM_API_KEY: "sk",
    } as unknown as NodeJS.ProcessEnv);
    expect(p?.name).toBe("openai");
  });

  it("builds an anthropic provider from CRITIC_LLM_PROVIDER + CRITIC_LLM_API_KEY", () => {
    const p = providerFromEnv({
      CRITIC_LLM_PROVIDER: "anthropic",
      CRITIC_LLM_API_KEY: "ak",
    } as unknown as NodeJS.ProcessEnv);
    expect(p?.name).toBe("anthropic");
  });
});

describe("integration with llmEnrichFinding heuristic fallback", () => {
  it("falls back to heuristic when provider throws", async () => {
    const { llmEnrichFinding } = await import("../src/critic/enricher/llm.js");
    const fetchImpl = makeFetch(async () => new Response("err", { status: 500 }));
    const provider = createOpenAiProvider({ apiKey: "sk", fetchImpl });
    const report = {
      rule: { id: "x.y", name: "Test rule", category: "drift" as const, layer: "B" as const, defaultSeverity: "med" as const },
      layer: "B" as const,
      severity: "med" as const,
      oneLineDescription: "x",
      detailed: "y",
      codePointers: [],
      acceptanceCriteria: [],
      relatedRunIds: [],
      tags: [],
      signatureKey: "k",
    };
    const r = await llmEnrichFinding(report as any, provider, { nowISO: "2026-04-23T00:00:00.000Z" });
    expect(r.fellBack).toBe(true);
    expect(r.providerName).toBe("heuristic");
    expect(r.report.enrichment?.model).toBe("heuristic@v1");
  });
});
