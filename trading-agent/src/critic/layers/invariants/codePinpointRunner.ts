/**
 * Code-pinpoint runner.
 *
 * Walks the trading-agent `sourceRoot` (`*.ts` only by default), feeds the
 * file contents to every `CodePinpointRule`, and persists the resulting
 * findings via the same single-writer queue as Layer A.
 *
 * Stage placement in the daily scheduler: stage 0.5, BEFORE Layer A so the
 * code-pinpoint findings share the day's "monitor_runs" timeline. The
 * scanner is independent of WAL state and can run any time.
 *
 * Performance: a full repo walk for a small project (~500 files, ~200KB
 * each) takes well under a second on a warm disk. We don't bother caching
 * — the next iteration can adopt the ts-morph index cache (H7) if needed.
 */
import { promises as fsp } from "node:fs";
import { join, posix, sep, relative } from "node:path";
import { loadCriticConfig } from "../../config.js";
import { startRun, endRun, type RunStatus } from "../../store/runs.js";
import { insertFinding, type InsertFindingResult } from "../../store/findings.js";
import type { IssueReport, RuleRef } from "../../store/issueReport.js";
import { canonicalRuleId } from "../../clustering/signature.js";
import { log } from "../../../utils/log.js";
import {
  CODE_PINPOINT_RULES,
  type CodePinpointRule,
  type SourceFile,
} from "./codePinpoint.js";
import type { RuleFinding } from "./rule.js";

export interface CodePinpointSummary {
  runId: number;
  filesScanned: number;
  rulesEvaluated: number;
  findingsEmitted: number;
  newParents: number;
  childrenAppended: number;
  absorbedByWontfix: number;
  errors: number;
}

export interface CodePinpointOptions {
  /** Override repo root. Default = config.sourceRoot. */
  rootDir?: string;
  /** File glob extensions to include. Default ["ts", "tsx"]. */
  extensions?: string[];
  /** Rules to run. Default CODE_PINPOINT_RULES. */
  rules?: CodePinpointRule[];
  /** Max bytes per file. Files larger than this are skipped. Default 1 MB. */
  maxBytes?: number;
  /** Override file loader (test injection). Default walks the filesystem. */
  loadFiles?: () => Promise<SourceFile[]>;
}

export async function runCodePinpoint(
  opts: CodePinpointOptions = {},
): Promise<CodePinpointSummary> {
  const cfg = loadCriticConfig();
  const rootDir = opts.rootDir ?? cfg.sourceRoot;
  const exts = (opts.extensions ?? ["ts", "tsx"]).map((e) => e.replace(/^\./, ""));
  const rules = opts.rules ?? CODE_PINPOINT_RULES;
  const maxBytes = opts.maxBytes ?? 1_048_576;

  const monitorRunId = await startRun("A");
  const summary: CodePinpointSummary = {
    runId: monitorRunId,
    filesScanned: 0,
    rulesEvaluated: 0,
    findingsEmitted: 0,
    newParents: 0,
    childrenAppended: 0,
    absorbedByWontfix: 0,
    errors: 0,
  };

  try {
    const files: SourceFile[] = opts.loadFiles
      ? await opts.loadFiles()
      : await loadSourceFiles(rootDir, exts, maxBytes);
    summary.filesScanned = files.length;

    for (const rule of rules) {
      summary.rulesEvaluated += 1;
      let findings: RuleFinding[] = [];
      try {
        findings = rule.detect(files);
      } catch (err) {
        summary.errors += 1;
        log.error("code-pinpoint rule threw", { ruleId: rule.id, msg: (err as Error).message });
        continue;
      }
      for (const f of findings) {
        try {
          const result = await persistPinpointFinding(monitorRunId, rule, f);
          summary.findingsEmitted += 1;
          if (result.isNewParent) summary.newParents += 1;
          else if (result.absorbedByWontfix) summary.absorbedByWontfix += 1;
          else summary.childrenAppended += 1;
        } catch (err) {
          summary.errors += 1;
          log.error("code-pinpoint persist failed", { ruleId: rule.id, msg: (err as Error).message });
        }
      }
    }

    const status: RunStatus = summary.errors === 0 ? "ok" : "partial";
    await endRun(monitorRunId, status, {
      filesScanned: summary.filesScanned,
      findingsEmitted: summary.findingsEmitted,
      newParents: summary.newParents,
      childrenAppended: summary.childrenAppended,
      absorbedByWontfix: summary.absorbedByWontfix,
      errors: summary.errors,
    });
  } catch (err) {
    await endRun(monitorRunId, "failed", { filesScanned: summary.filesScanned }, (err as Error).message);
    throw err;
  }

  return summary;
}

// ─────────────────────────────────────────────────────────── filesystem walk

const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", ".git", ".next", "coverage",
  ".turbo", ".vercel", ".critic", "out",
]);

async function loadSourceFiles(
  rootDir: string,
  exts: string[],
  maxBytes: number,
): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  const extSet = new Set(exts.map((e) => e.toLowerCase()));
  await walk(rootDir, async (abs, stat) => {
    const dot = abs.lastIndexOf(".");
    if (dot < 0) return;
    const ext = abs.slice(dot + 1).toLowerCase();
    if (!extSet.has(ext)) return;
    if (stat.size > maxBytes) return;
    try {
      const contents = await fsp.readFile(abs, "utf8");
      const rel = relative(rootDir, abs).split(sep).join(posix.sep);
      out.push({ file: rel, contents });
    } catch (err) {
      log.warn("code-pinpoint: read failed", { abs, msg: (err as Error).message });
    }
  });
  return out;
}

async function walk(
  dir: string,
  onFile: (abs: string, stat: import("node:fs").Stats) => Promise<void>,
): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".") && ent.name !== ".") continue;
    if (SKIP_DIRS.has(ent.name)) continue;
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) {
      await walk(abs, onFile);
    } else if (ent.isFile()) {
      try {
        const stat = await fsp.stat(abs);
        await onFile(abs, stat);
      } catch {
        /* ignore individual stat failures */
      }
    }
  }
}

// ─────────────────────────────────────────────────────────── persistence

async function persistPinpointFinding(
  monitorRunId: number,
  rule: CodePinpointRule,
  f: RuleFinding,
): Promise<InsertFindingResult> {
  const ruleRef: RuleRef = {
    id: canonicalRuleId(rule.id),
    name: rule.name,
    category: rule.category,
    baseSeverity: rule.baseSeverity,
    escalates: rule.escalates,
  };
  const body: IssueReport = {
    oneLineDescription: f.oneLine,
    detailed: f.detailed,
    rule: ruleRef,
    layer: "A",
    severity: f.severity,
    codePointers: f.codePointers,
    relatedRunIds: [],
    acceptanceCriteria: f.acceptanceCriteria,
  };
  return insertFinding({
    runId: monitorRunId,
    layer: "A",
    ruleId: ruleRef.id,
    severity: f.severity,
    baseSeverity: rule.baseSeverity,
    category: rule.category,
    title: f.title,
    body,
    codePointers: f.codePointers,
    relatedRunIds: [],
    clusterId: f.clusterSig,
  });
}
