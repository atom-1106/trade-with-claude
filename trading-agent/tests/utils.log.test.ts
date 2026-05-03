import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { _resetConfig } from "../src/config/env.js";

describe("utils/log", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _resetConfig();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.resetModules();
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
    _resetConfig();
  });

  it("suppresses debug when LOG_LEVEL=info (default)", async () => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.LOG_LEVEL = "info";
    _resetConfig();
    const { log } = await import("../src/utils/log.js");
    log.debug("hidden");
    log.info("shown");
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0][0])).toContain("INFO shown");
  });

  it("emits debug when LOG_LEVEL=debug", async () => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.LOG_LEVEL = "debug";
    _resetConfig();
    vi.resetModules();
    const { log } = await import("../src/utils/log.js");
    log.debug("visible", { k: 1 });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0][0])).toContain("DEBUG visible");
    expect(String(logSpy.mock.calls[0][0])).toContain('"k":1');
  });

  it("always emits error even if config load fails", async () => {
    delete process.env.TWELVEDATA_API_KEY;
    _resetConfig();
    vi.resetModules();
    const { log } = await import("../src/utils/log.js");
    log.error("boom");
    expect(errorSpy).toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0][0])).toContain("ERROR boom");
  });

  it("warn goes to console.warn stream", async () => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.LOG_LEVEL = "info";
    _resetConfig();
    vi.resetModules();
    const { log } = await import("../src/utils/log.js");
    log.warn("attention");
    expect(warnSpy).toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("formats context as JSON suffix", async () => {
    process.env.TWELVEDATA_API_KEY = "demo";
    process.env.LOG_LEVEL = "info";
    _resetConfig();
    vi.resetModules();
    const { log } = await import("../src/utils/log.js");
    log.info("hello", { symbol: "EUR/USD", n: 3 });
    expect(String(logSpy.mock.calls[0][0])).toMatch(/INFO hello \{"symbol":"EUR\/USD","n":3\}/);
  });
});
