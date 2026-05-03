/**
 * Tiny levelled logger. Uses console.* with structured JSON-friendly suffix.
 * Keep zero-dependency.
 */
import { loadConfig } from "../config/env.js";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function shouldLog(level: Level): boolean {
  try {
    const cfg = loadConfig();
    return ORDER[level] >= ORDER[cfg.LOG_LEVEL as Level];
  } catch {
    return ORDER[level] >= ORDER.info;
  }
}

function fmt(level: Level, msg: string, ctx?: Record<string, unknown>): string {
  const base = `[${new Date().toISOString()}] ${level.toUpperCase()} ${msg}`;
  return ctx ? `${base} ${JSON.stringify(ctx)}` : base;
}

export const log = {
  debug: (msg: string, ctx?: Record<string, unknown>) => shouldLog("debug") && console.log(fmt("debug", msg, ctx)),
  info:  (msg: string, ctx?: Record<string, unknown>) => shouldLog("info")  && console.log(fmt("info",  msg, ctx)),
  warn:  (msg: string, ctx?: Record<string, unknown>) => shouldLog("warn")  && console.warn(fmt("warn", msg, ctx)),
  error: (msg: string, ctx?: Record<string, unknown>) => shouldLog("error") && console.error(fmt("error", msg, ctx)),
};
