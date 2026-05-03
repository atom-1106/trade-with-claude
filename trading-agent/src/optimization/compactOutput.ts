/**
 * Compact Output Formatter
 * 
 * Reduces token count by:
 * 1. Using JSON.stringify() without pretty-print (saves ~35% on large objects)
 * 2. Stripping null/undefined/empty fields
 * 3. Abbreviating common field names (optional "ultra" mode)
 * 4. Summarizing large arrays (e.g. "12 zones" instead of full zone objects)
 * 5. Rounding numbers to relevant precision
 * 
 * Modes:
 *   "full"    — Pretty JSON, no stripping (current behavior)
 *   "compact" — Minified JSON, nulls stripped
 *   "summary" — Key verdict + counts only, no intermediate data
 */

export type OutputMode = "full" | "compact" | "summary";

// Global output mode — set once via tool, applies to all subsequent results
let currentMode: OutputMode = "compact";

export function setOutputMode(mode: OutputMode): void {
  currentMode = mode;
}

export function getOutputMode(): OutputMode {
  return currentMode;
}

/** Format a tool result based on current output mode */
export function formatResult(result: any, summaryFn?: (r: any) => any): string {
  switch (currentMode) {
    case "full":
      return JSON.stringify(result, null, 2);

    case "compact":
      return JSON.stringify(stripEmpty(roundNumbers(result)));

    case "summary":
      if (summaryFn) {
        return JSON.stringify(stripEmpty(roundNumbers(summaryFn(result))));
      }
      return JSON.stringify(stripEmpty(autoSummarize(roundNumbers(result))));

    default:
      return JSON.stringify(result);
  }
}

/** Strip null, undefined, empty arrays, empty strings */
function stripEmpty(obj: any): any {
  if (obj === null || obj === undefined) return undefined;
  if (Array.isArray(obj)) {
    const filtered = obj.map(stripEmpty).filter((v) => v !== undefined);
    return filtered.length > 0 ? filtered : undefined;
  }
  if (typeof obj === "object" && obj !== null) {
    const cleaned: Record<string, any> = {};
    for (const [key, value] of Object.entries(obj)) {
      const v = stripEmpty(value);
      if (v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0)) {
        cleaned[key] = v;
      }
    }
    return Object.keys(cleaned).length > 0 ? cleaned : undefined;
  }
  return obj;
}

/** Round numbers to 5 decimal places (price precision) */
function roundNumbers(obj: any, precision: number = 5): any {
  if (typeof obj === "number") {
    return Number.isInteger(obj) ? obj : +obj.toFixed(precision);
  }
  if (Array.isArray(obj)) return obj.map((v) => roundNumbers(v, precision));
  if (typeof obj === "object" && obj !== null) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = roundNumbers(v, precision);
    }
    return out;
  }
  return obj;
}

/** Auto-summarize: collapse large arrays into counts, keep key verdicts */
function autoSummarize(obj: any): any {
  if (typeof obj !== "object" || obj === null) return obj;

  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (Array.isArray(value)) {
      if (value.length > 3 && isObjectArray(value)) {
        // Collapse large object arrays to count + first item sample
        out[key] = { count: value.length, sample: value[0] };
      } else {
        out[key] = value;
      }
    } else if (typeof value === "object" && value !== null) {
      out[key] = autoSummarize(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function isObjectArray(arr: any[]): boolean {
  return arr.length > 0 && typeof arr[0] === "object" && arr[0] !== null && !Array.isArray(arr[0]);
}

// ── Summary extractors for specific tool categories ──

/** Generic step summary: verdict + key metrics only */
export function stepSummary(stepResult: any): any {
  const { status, gateResult, duration, toolsUsed, errors } = stepResult;
  const summary: any = { status, duration, tools: toolsUsed?.length ?? 0 };
  if (gateResult) summary.gate = { passed: gateResult.passed, reason: gateResult.reason };
  if (errors?.length) summary.errors = errors;
  return summary;
}

/** Pipeline summary: final verdict + step pass/fail list */
export function pipelineSummary(pipelineResult: any): any {
  return {
    symbol: pipelineResult.summary?.symbol,
    verdict: pipelineResult.summary?.verdict,
    score: pipelineResult.summary?.score,
    direction: pipelineResult.summary?.direction,
    duration: pipelineResult.summary?.totalDuration,
    stepsRun: pipelineResult.summary?.stepsCompleted,
    gatesFailed: pipelineResult.summary?.gatesFailed,
    abortedAt: pipelineResult.summary?.abortedAt,
  };
}
