/**
 * Code-pinpoint rules.
 *
 * Static-analysis rules that scan a list of `(file, contents)` pairs for
 * known anti-patterns. They do NOT consume the WAL — they're meant to be
 * driven by the daily scheduler over the source tree (using ts-morph or
 * a plain glob walk + read).
 *
 * Contract differs slightly from `InvariantRule`: detector takes
 * `SourceFile[]` and emits `RuleFinding[]`. The runner persists each
 * finding the same way as Layer A WAL findings.
 */
import { clusterSigLayerA } from "../../clustering/signature.js";
import type { RuleFinding } from "./rule.js";
import type { Severity } from "../../store/issueReport.js";

export interface SourceFile {
  /** Repo-relative POSIX path. */
  file: string;
  /** Full file text. */
  contents: string;
}

export interface CodePinpointRule {
  id: string;
  name: string;
  category: string;
  baseSeverity: Severity;
  escalates: boolean;
  detect: (files: SourceFile[]) => RuleFinding[];
}

interface LineHit { file: string; line: number; lineText: string }

function lineHits(files: SourceFile[], pattern: RegExp, opts: { skipFiles?: RegExp } = {}): LineHit[] {
  const out: LineHit[] = [];
  for (const f of files) {
    if (opts.skipFiles?.test(f.file)) continue;
    const lines = f.contents.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (pattern.test(lines[i])) {
        out.push({ file: f.file, line: i + 1, lineText: lines[i].trim() });
      }
    }
  }
  return out;
}

/**
 * CP-01: Hardcoded pip factor. Multiplying or dividing by `10000` literally
 * (or `100` in JPY contexts) breaks for symbols with a different pip size.
 * Code should use `pipSize(symbol)` from the critic helper or the
 * trading-agent equivalent.
 *
 * Heuristic: any `* 10000` / `/ 10000` / `* 100` / `/ 100` literal that
 * appears in proximity to a "pip" identifier on the same line.
 */
export const pipFactorHeuristic: CodePinpointRule = {
  id: "pip_factor_heuristic",
  name: "Hardcoded pip-conversion factor",
  category: "code_pinpoint",
  baseSeverity: "high",
  escalates: false,
  detect(files): RuleFinding[] {
    const skip = /critic[\\\/]layers[\\\/]counterfactual[\\\/]pipSize\.ts$|critic[\\\/]layers[\\\/]invariants[\\\/]codePinpoint\.ts$|tests?[\\\/]/i;
    // Match assignments of identifiers containing "pip" to expressions
    // multiplied or divided by 10000 / 100, OR the inverse form. We require
    // the literal to be in an arithmetic relation to a pip-named identifier
    // so unrelated `* 10000` arithmetic is ignored.
    const pattern = /\b\w*pip\w*\b\s*=[^;\n]*[*/]\s*(?:10000|100)\b|\b(?:10000|100)\s*[*/][^;\n]*\b\w*pip\w*\b/i;
    const hits = lineHits(files, pattern, { skipFiles: skip });
    if (hits.length === 0) return [];
    // Group hits by (file) and emit one finding per file so the cluster engine
    // dedupes refactors-in-place but still surfaces each file once.
    const byFile = new Map<string, LineHit[]>();
    for (const h of hits) {
      const arr = byFile.get(h.file) ?? [];
      arr.push(h);
      byFile.set(h.file, arr);
    }
    const out: RuleFinding[] = [];
    for (const [file, fileHits] of byFile) {
      const first = fileHits[0];
      out.push({
        ruleId: this.id,
        title: "Hardcoded pip-conversion factor",
        oneLine: `${file}:${first.line} uses a hardcoded pip factor`,
        detailed:
          `Line ${first.line} in ${file} contains a hardcoded numeric pip factor (10000 or 100). ` +
          `JPY-quoted symbols use 0.01 pip size while non-JPY use 0.0001 — a single hardcoded ` +
          `multiplier silently produces 100× wrong values for the other family. Replace with ` +
          `\`pipSize(symbol)\` (or equivalent symbol-aware helper) and convert per event.\n\n` +
          `Hits in this file (${fileHits.length}):\n` +
          fileHits.slice(0, 10).map((h) => `  ${h.line}: ${h.lineText}`).join("\n"),
        severity: "high",
        codePointers: [
          { file, symbol_name: "pip_factor_literal", line_start: first.line, line_end: first.line, excerpt: first.lineText },
        ],
        acceptanceCriteria: [
          { label: "Re-scan", command: "rerun code-pinpoint after fix", expect: "0 hits in this file" },
        ],
        clusterSig: clusterSigLayerA({ ruleId: this.id, file, symbolName: "pip_factor_literal" }),
        extra: { hits: fileHits.length, firstLine: first.line, lines: fileHits.map((h) => h.line) },
      });
    }
    return out;
  },
};

export const CODE_PINPOINT_RULES: CodePinpointRule[] = [
  pipFactorHeuristic,
];

/** Convenience runner: feed source files in, get all findings out. */
export function runCodePinpointRules(files: SourceFile[]): RuleFinding[] {
  const out: RuleFinding[] = [];
  for (const r of CODE_PINPOINT_RULES) {
    try {
      out.push(...r.detect(files));
    } catch (err) {
      // Swallow per-rule failure — code-pinpoint is best-effort.
      // The runner's logging tier picks this up via the empty result.
      void err;
    }
  }
  return out;
}
