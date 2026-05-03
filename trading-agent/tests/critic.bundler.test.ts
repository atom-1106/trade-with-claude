import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { _resetCriticConfig } from "../src/critic/config.js";
import { bundleEvidence } from "../src/critic/evidence/bundler.js";
import type { IssueReport } from "../src/critic/store/issueReport.js";

let tmpRoot: string;
const prev: Record<string, string | undefined> = {};

function setEnv(k: string, v: string) {
  prev[k] = process.env[k];
  process.env[k] = v;
}

describe("critic/evidence/bundler", () => {
  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(join(tmpdir(), "critic-evidence-"));
    setEnv("CRITIC_WAL_DIR", join(tmpRoot, "wal"));
    setEnv("CRITIC_SNAPSHOT_DIR", join(tmpRoot, "snap"));
    setEnv("CRITIC_EVIDENCE_DIR", join(tmpRoot, "evidence"));
    setEnv("CRITIC_INDEX_CACHE_DIR", join(tmpRoot, "cache"));
    setEnv("CRITIC_SOURCE_ROOT", join(tmpRoot, "src"));
    await fsp.mkdir(join(tmpRoot, "src"), { recursive: true });
    _resetCriticConfig();
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    _resetCriticConfig();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("writes reproduce.ts, suggested-test.test.ts, replay-cluster.ts, meta.json", async () => {
    const report: IssueReport = {
      oneLineDescription: "test one-liner",
      detailed: "details",
      rule: { id: "lucky_win", name: "lucky", category: "outcome_quality", baseSeverity: "medium", escalates: true },
      layer: "A",
      severity: "medium",
      codePointers: [],
      relatedRunIds: [], // skip streamRun path
      acceptanceCriteria: [],
    };
    const result = await bundleEvidence({
      findingId: 777,
      clusterId: "cluster-abc",
      ruleId: "lucky_win",
      report,
    });

    const files = await fsp.readdir(result.bundleDir);
    expect(files).toContain("reproduce.ts");
    expect(files).toContain("suggested-test.test.ts");
    expect(files).toContain("replay-cluster.ts");
    expect(files).toContain("meta.json");
    expect(files).toContain("events.jsonl");

    const meta = JSON.parse(await fsp.readFile(join(result.bundleDir, "meta.json"), "utf8"));
    expect(meta.findingId).toBe(777);
    expect(meta.ruleId).toBe("lucky_win");
    expect(meta.clusterId).toBe("cluster-abc");
  });
});
