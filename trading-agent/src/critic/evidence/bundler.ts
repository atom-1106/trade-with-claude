/**
 * Evidence bundler (C2 / P2).
 *
 * For every persisted finding (from Layer A / B / C), produce a
 * self-contained directory under `cfg.evidenceDir/<findingId>/` containing:
 *
 *   - `meta.json`       — finding summary, related runIds, git SHA, timestamps
 *   - `reproduce.ts`    — minimal runnable script that streams the involved
 *                         WAL run and re-runs the rule to confirm it fires
 *   - `suggested-test.test.ts` — vitest skeleton a human can fill in
 *   - `code/…`          — copies of source files referenced in codePointers
 *   - `events.jsonl`    — raw WAL events for each related runId
 *   - `replay-cluster.ts` (optional) — re-runs the rule over the last N
 *                         occurrences of this cluster
 *
 * The bundler is best-effort: any individual step may fail (e.g. missing
 * source file, git not available) without aborting the whole bundle.
 */
import { promises as fsp } from "node:fs";
import { join, dirname } from "node:path";
import { execFile } from "node:child_process";
import { loadCriticConfig } from "../config.js";
import { streamRun } from "../wal/reader.js";
import type { IssueReport } from "../store/issueReport.js";
import { log } from "../../utils/log.js";

export interface BundleInput {
  findingId: number;
  clusterId: string;
  ruleId: string;
  report: IssueReport;
}

export interface BundleResult {
  bundleDir: string;
  gitSha: string;
  wroteFiles: string[];
  errors: string[];
}

export async function bundleEvidence(input: BundleInput): Promise<BundleResult> {
  const cfg = loadCriticConfig();
  const bundleDir = join(cfg.evidenceDir, String(input.findingId));
  await fsp.mkdir(bundleDir, { recursive: true });

  const errors: string[] = [];
  const wroteFiles: string[] = [];
  const gitSha = await safeGitSha(cfg.sourceRoot).catch((e) => {
    errors.push(`git sha failed: ${(e as Error).message}`);
    return "unknown";
  });

  // 1. events.jsonl — raw WAL for each related runId.
  try {
    const eventsPath = join(bundleDir, "events.jsonl");
    const fh = await fsp.open(eventsPath, "w");
    try {
      for (const runId of input.report.relatedRunIds) {
        for await (const ev of streamRun(runId)) {
          await fh.write(`${JSON.stringify(ev)}\n`);
        }
      }
    } finally {
      await fh.close();
    }
    wroteFiles.push(eventsPath);
  } catch (err) {
    errors.push(`events.jsonl: ${(err as Error).message}`);
  }

  // 2. code/ — copy referenced source files.
  for (const ptr of input.report.codePointers) {
    try {
      const srcAbs = join(cfg.sourceRoot, "..", ptr.file); // file is repo-relative
      const dstAbs = join(bundleDir, "code", ptr.file);
      await fsp.mkdir(dirname(dstAbs), { recursive: true });
      await fsp.copyFile(srcAbs, dstAbs);
      wroteFiles.push(dstAbs);
    } catch (err) {
      errors.push(`copy ${ptr.file}: ${(err as Error).message}`);
    }
  }

  // 3. reproduce.ts — minimal script that re-runs the rule over the WAL.
  try {
    const reproPath = join(bundleDir, "reproduce.ts");
    await fsp.writeFile(reproPath, makeReproduceScript(input), "utf8");
    wroteFiles.push(reproPath);
  } catch (err) {
    errors.push(`reproduce.ts: ${(err as Error).message}`);
  }

  // 4. suggested-test.test.ts — vitest skeleton.
  try {
    const testPath = join(bundleDir, "suggested-test.test.ts");
    await fsp.writeFile(testPath, makeSuggestedTest(input), "utf8");
    wroteFiles.push(testPath);
  } catch (err) {
    errors.push(`suggested-test.test.ts: ${(err as Error).message}`);
  }

  // 5. replay-cluster.ts — re-run the rule across the last N cluster runs.
  try {
    const clusterPath = join(bundleDir, "replay-cluster.ts");
    await fsp.writeFile(clusterPath, makeReplayCluster(input), "utf8");
    wroteFiles.push(clusterPath);
  } catch (err) {
    errors.push(`replay-cluster.ts: ${(err as Error).message}`);
  }

  // 6. meta.json — summary.
  try {
    const metaPath = join(bundleDir, "meta.json");
    const meta = {
      findingId: input.findingId,
      clusterId: input.clusterId,
      ruleId: input.ruleId,
      severity: input.report.severity,
      oneLine: input.report.oneLineDescription,
      relatedRunIds: input.report.relatedRunIds,
      codePointers: input.report.codePointers,
      gitSha,
      bundledAt: new Date().toISOString(),
      errors,
    };
    await fsp.writeFile(metaPath, JSON.stringify(meta, null, 2), "utf8");
    wroteFiles.push(metaPath);
  } catch (err) {
    errors.push(`meta.json: ${(err as Error).message}`);
  }

  if (errors.length > 0) {
    log.warn("bundleEvidence had non-fatal errors", { findingId: input.findingId, errors });
  }

  return { bundleDir, gitSha, wroteFiles, errors };
}

function safeGitSha(cwd: string): Promise<string> {
  return new Promise((res, rej) => {
    execFile("git", ["rev-parse", "HEAD"], { cwd }, (err, stdout) => {
      if (err) return rej(err);
      res(stdout.trim());
    });
  });
}

function makeReproduceScript(input: BundleInput): string {
  const runIds = JSON.stringify(input.report.relatedRunIds);
  return `/**
 * Auto-generated reproducer for finding #${input.findingId} (rule: ${input.ruleId}).
 *
 * Usage:
 *   npx tsx reproduce.ts
 *
 * Exits 0 if the rule fires as expected, non-zero otherwise.
 */
import { streamRun } from "../../../src/critic/wal/reader.js";
import { groupEvents } from "../../../src/critic/layers/invariants/rule.js";
import { getRuleById } from "../../../src/critic/layers/invariants/catalog.js";

const RUN_IDS: string[] = ${runIds};
const RULE_ID = ${JSON.stringify(input.ruleId)};

async function main() {
  const rule = getRuleById(RULE_ID);
  if (!rule) { console.error("rule not found:", RULE_ID); process.exit(2); }
  let fired = 0;
  for (const runId of RUN_IDS) {
    const events = [];
    for await (const ev of streamRun(runId)) events.push(ev);
    const bundle = groupEvents(runId, events);
    fired += rule.detect(bundle).length;
  }
  console.log("findings emitted:", fired);
  process.exit(fired > 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(3); });
`;
}

function makeSuggestedTest(input: BundleInput): string {
  const safeTitle = input.ruleId.replace(/[^a-zA-Z0-9_]/g, "_");
  return `import { describe, it, expect } from "vitest";
import { getRuleById } from "../../../src/critic/layers/invariants/catalog.js";
import { groupEvents } from "../../../src/critic/layers/invariants/rule.js";

/**
 * Regression test for finding #${input.findingId}.
 * TODO: replace the synthetic events below with a minimal reproducer
 * derived from events.jsonl in this bundle.
 */
describe("regression: ${safeTitle}", () => {
  it("rule ${input.ruleId} fires on the captured scenario", () => {
    const rule = getRuleById(${JSON.stringify(input.ruleId)})!;
    const events: any[] = [
      // TODO: paste the trimmed WAL events that reproduce the bug
    ];
    const bundle = groupEvents("replay", events);
    const out = rule.detect(bundle);
    expect(out.length).toBeGreaterThan(0);
  });
});
`;
}

function makeReplayCluster(input: BundleInput): string {
  return `/**
 * Replay cluster ${input.clusterId} against recent findings.
 * Usage: npx tsx replay-cluster.ts
 */
import { getCriticPool } from "../../../src/critic/store/db.js";
import { streamRun } from "../../../src/critic/wal/reader.js";
import { groupEvents } from "../../../src/critic/layers/invariants/rule.js";
import { getRuleById } from "../../../src/critic/layers/invariants/catalog.js";

async function main() {
  const rule = getRuleById(${JSON.stringify(input.ruleId)});
  if (!rule) { console.error("rule not found"); process.exit(2); }

  const { rows } = await getCriticPool().query<{ related_run_ids: string[] }>(
    \`SELECT related_run_ids FROM monitor_findings
      WHERE cluster_id = $1
      ORDER BY created_at DESC
      LIMIT 25\`,
    [${JSON.stringify(input.clusterId)}],
  );

  let total = 0;
  for (const r of rows) {
    for (const runId of r.related_run_ids ?? []) {
      const events = [];
      for await (const ev of streamRun(runId)) events.push(ev);
      total += rule.detect(groupEvents(runId, events)).length;
    }
  }
  console.log("total findings across cluster replay:", total);
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
`;
}
