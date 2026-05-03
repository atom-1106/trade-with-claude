/**
 * Config registry + overlay store unit tests. Drives `loadSnapshot` and
 * `applyUpdate` against a synthetic env + a tmp overlay file so the tests
 * never touch the developer's real `.config-overlay.json`.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONFIG_FIELDS,
  CONFIG_GROUPS,
  fieldsByGroup,
  getField,
  maskSecret,
} from "../src/dashboard/configRegistry.js";
import { loadSnapshot, applyUpdate, migrateLegacyOverlay, _registrySize } from "../src/dashboard/configStore.js";

let tmpRoot: string;
let overlayPath: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "cfgstore-"));
  overlayPath = join(tmpRoot, ".config-overlay.json");
});

describe("configRegistry", () => {
  it("ships at least one field for every declared group", () => {
    const counts: Record<string, number> = {};
    for (const f of CONFIG_FIELDS) counts[f.group] = (counts[f.group] || 0) + 1;
    for (const g of CONFIG_GROUPS) {
      expect(counts[g] || 0, "group " + g + " has no fields").toBeGreaterThan(0);
    }
  });

  it("has no duplicate keys", () => {
    const seen = new Set<string>();
    for (const f of CONFIG_FIELDS) {
      expect(seen.has(f.key), "duplicate key " + f.key).toBe(false);
      seen.add(f.key);
    }
  });

  it("every field declares a group from the canonical list", () => {
    const groupSet = new Set<string>(CONFIG_GROUPS);
    for (const f of CONFIG_FIELDS) {
      expect(groupSet.has(f.group), f.key + " has unknown group " + f.group).toBe(true);
    }
  });

  it("select fields ship a non-empty options list", () => {
    for (const f of CONFIG_FIELDS) {
      if (f.type === "select") {
        expect(f.options && f.options.length > 0, f.key + " missing options").toBe(true);
      }
    }
  });

  it("covers the critical API-key fields", () => {
    const keys = new Set(CONFIG_FIELDS.map((f) => f.key));
    expect(keys.has("TWELVEDATA_API_KEY")).toBe(true);
    expect(keys.has("CRITIC_LLM_API_KEY")).toBe(true);
  });

  it("ships the Atlas v2 Graphiti fields", () => {
    const keys = new Set(CONFIG_FIELDS.map((f) => f.key));
    // Graphiti / FalkorDB
    for (const k of [
      "GRAPHITI_ENABLED", "GRAPHITI_STREAM_KEY", "GRAPHITI_STREAM_MAXLEN",
      "GRAPHITI_PROJECT_REVALIDATIONS", "GRAPHITI_PROJECTOR_URL",
      "GRAPHITI_QUERY_TIMEOUT_MS", "LLM_GRAPHITI_DAILY_USD_CAP",
      "FALKORDB_URL", "FALKORDB_GRAPH",
    ]) {
      expect(keys.has(k), "missing Graphiti field " + k).toBe(true);
    }
    expect(getField("GRAPHITI_ENABLED")!.group).toBe("Atlas v2");
  });

  it("no longer ships legacy OPENAI_/ANTHROPIC_ provider fields", () => {
    const keys = new Set(CONFIG_FIELDS.map((f) => f.key));
    expect(keys.has("OPENAI_API_KEY")).toBe(false);
    expect(keys.has("OPENAI_MODEL")).toBe(false);
    expect(keys.has("ANTHROPIC_API_KEY")).toBe(false);
    expect(keys.has("ANTHROPIC_MODEL")).toBe(false);
  });

  it("ships the Vertex flavor selector for the critic, gated on provider=vertex", () => {
    const critic = getField("CRITIC_VERTEX_FLAVOR");
    expect(critic, "missing CRITIC_VERTEX_FLAVOR").toBeTruthy();
    expect(critic!.type).toBe("select");
    expect(critic!.options).toEqual(["anthropic", "gemini"]);
    expect(critic!.dependsOn).toEqual({ key: "CRITIC_LLM_PROVIDER", equals: ["vertex"] });
  });

  it("flags every API key as a secret", () => {
    for (const k of ["TWELVEDATA_API_KEY", "CRITIC_LLM_API_KEY", "WEBHOOK_URL", "TIMESCALE_URL", "REDIS_URL", "CRITIC_DB_URL"]) {
      const f = getField(k);
      expect(f, "missing " + k).toBeTruthy();
      expect(f!.sensitivity).toBe("secret");
    }
  });

  it("fieldsByGroup preserves canonical ordering", () => {
    const got = fieldsByGroup().map((g) => g.group);
    expect(got).toEqual([...CONFIG_GROUPS]);
  });

  it("maskSecret produces an obfuscated tail", () => {
    expect(maskSecret(undefined)).toBe("");
    expect(maskSecret("")).toBe("");
    expect(maskSecret("abcd")).toBe("••••");
    // 11-char input → 7 dots (length-4) + last4 "cret"
    expect(maskSecret("supersecret")).toBe("•••••••cret");
    expect(maskSecret("xxx-zyab")).toMatch(/zyab$/);
  });
});

describe("configStore.loadSnapshot", () => {
  it("returns every field grouped, with origin=default when nothing is set", () => {
    const snap = loadSnapshot({ env: {}, overlayPath });
    expect(snap.groups.length).toBe(CONFIG_GROUPS.length);
    let total = 0;
    for (const g of snap.groups) total += g.fields.length;
    expect(total).toBe(_registrySize);
    const profile = snap.groups
      .flatMap((g) => g.fields)
      .find((f) => f.key === "PROFILE");
    expect(profile?.origin).toBe("default");
    expect(profile?.value).toBe("intraday_15min");
  });

  it("prefers overlay over env over default", () => {
    writeFileSync(overlayPath, JSON.stringify({ PROFILE: "swing_1h", LOG_LEVEL: "warn" }));
    const snap = loadSnapshot({
      env: { PROFILE: "scalp_5min" },
      overlayPath,
    });
    const fields = snap.groups.flatMap((g) => g.fields);
    const profile = fields.find((f) => f.key === "PROFILE")!;
    const log = fields.find((f) => f.key === "LOG_LEVEL")!;
    // overlay wins over env so UI saves are not silently shadowed
    expect(profile.origin).toBe("overlay");
    expect(profile.value).toBe("swing_1h");
    expect(log.origin).toBe("overlay");
    expect(log.value).toBe("warn");
  });

  it("masks secret values and never exposes the raw API key", () => {
    const snap = loadSnapshot({
      env: { TWELVEDATA_API_KEY: "td-live-1234567890ABCDEF" },
      overlayPath,
    });
    const td = snap.groups
      .flatMap((g) => g.fields)
      .find((f) => f.key === "TWELVEDATA_API_KEY")!;
    expect(td.hasValue).toBe(true);
    expect(td.value).not.toContain("td-live");
    expect(td.value).not.toContain("1234567890");
    expect(td.value).toMatch(/CDEF$/);
    expect(td.origin).toBe("env");
  });

  it("reports overlayKeys list", () => {
    writeFileSync(overlayPath, JSON.stringify({ MAX_CONCURRENCY: "8", PROFILE: "swing_1h" }));
    const snap = loadSnapshot({ env: {}, overlayPath });
    expect(snap.overlayKeys.sort()).toEqual(["MAX_CONCURRENCY", "PROFILE"]);
  });
});

describe("configStore.applyUpdate", () => {
  it("writes a new overlay file and reports origin=overlay", () => {
    const r = applyUpdate("MAX_CONCURRENCY", "5", { env: {}, overlayPath });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.origin).toBe("overlay");
      expect(r.restartRequired).toBe(true);
    }
    expect(existsSync(overlayPath)).toBe(true);
    const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(persisted.MAX_CONCURRENCY).toBe("5");
  });

  it("rejects unknown keys", () => {
    const r = applyUpdate("NOT_A_REAL_KEY", "x", { env: {}, overlayPath });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("unknown_key");
  });

  it("rejects writes to readonly fields", () => {
    const r = applyUpdate("TWELVEDATA_BASE_URL", "https://example.com", { env: {}, overlayPath });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("readonly_field");
  });

  it("validates numeric input", () => {
    const r = applyUpdate("MAX_CONCURRENCY", "not-a-number", { env: {}, overlayPath });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/number/);
  });

  it("validates select options", () => {
    const r = applyUpdate("PROFILE", "garbage", { env: {}, overlayPath });
    expect(r.ok).toBe(false);
    const r2 = applyUpdate("PROFILE", "swing_1h", { env: {}, overlayPath });
    expect(r2.ok).toBe(true);
  });

  it("validates boolean input", () => {
    expect(applyUpdate("CRITIC_ENABLED", "yes", { env: {}, overlayPath }).ok).toBe(false);
    expect(applyUpdate("CRITIC_ENABLED", "true", { env: {}, overlayPath }).ok).toBe(true);
  });

  it("validates URL input", () => {
    expect(applyUpdate("CRITIC_LLM_BASE_URL", "not-a-url", { env: {}, overlayPath }).ok).toBe(false);
    expect(applyUpdate("CRITIC_LLM_BASE_URL", "http://localhost:1234/v1", { env: {}, overlayPath }).ok).toBe(true);
  });

  it("clears the overlay entry on empty value", () => {
    writeFileSync(overlayPath, JSON.stringify({ MAX_CONCURRENCY: "9", PROFILE: "swing_1h" }));
    const r = applyUpdate("MAX_CONCURRENCY", "", { env: {}, overlayPath });
    expect(r.ok).toBe(true);
    const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(persisted.MAX_CONCURRENCY).toBeUndefined();
    expect(persisted.PROFILE).toBe("swing_1h");
  });

  it("accepts secret writes and persists them in overlay (raw on disk)", () => {
    const r = applyUpdate("CRITIC_LLM_API_KEY", "sk-test-abc-1234", { env: {}, overlayPath });
    expect(r.ok).toBe(true);
    const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(persisted.CRITIC_LLM_API_KEY).toBe("sk-test-abc-1234");
    // …but the snapshot must still mask it.
    const snap = loadSnapshot({ env: {}, overlayPath });
    const fld = snap.groups.flatMap((g) => g.fields).find((f) => f.key === "CRITIC_LLM_API_KEY")!;
    expect(fld.hasValue).toBe(true);
    expect(fld.value).not.toContain("sk-test-abc");
    expect(fld.value).toMatch(/1234$/);
  });

  // Cleanup: remove the tmp dir between describes
  it("cleanup", () => {
    if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});

describe("configStore.migrateLegacyOverlay", () => {
  it("copies legacy openai keys into CRITIC_LLM_* and strips them", () => {
    writeFileSync(
      overlayPath,
      JSON.stringify({ OPENAI_API_KEY: "sk-x", OPENAI_MODEL: "gpt-4o" }),
    );
    const snap = loadSnapshot({ env: {}, overlayPath });
    const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(persisted.OPENAI_API_KEY).toBeUndefined();
    expect(persisted.OPENAI_MODEL).toBeUndefined();
    expect(persisted.CRITIC_LLM_API_KEY).toBe("sk-x");
    expect(persisted.CRITIC_LLM_MODEL).toBe("gpt-4o");
    // Snapshot reflects the migrated value (masked since it's a secret).
    const fld = snap.groups.flatMap((g) => g.fields).find((f) => f.key === "CRITIC_LLM_API_KEY")!;
    expect(fld.hasValue).toBe(true);
  });

  it("copies legacy anthropic keys when no openai legacy is present", () => {
    writeFileSync(
      overlayPath,
      JSON.stringify({ ANTHROPIC_API_KEY: "ak-y", ANTHROPIC_MODEL: "claude-3-5-haiku-latest" }),
    );
    loadSnapshot({ env: {}, overlayPath });
    const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(persisted.ANTHROPIC_API_KEY).toBeUndefined();
    expect(persisted.CRITIC_LLM_API_KEY).toBe("ak-y");
    expect(persisted.CRITIC_LLM_MODEL).toBe("claude-3-5-haiku-latest");
  });

  it("does not overwrite an existing CRITIC_LLM_API_KEY", () => {
    writeFileSync(
      overlayPath,
      JSON.stringify({
        OPENAI_API_KEY: "sk-old",
        CRITIC_LLM_API_KEY: "sk-keep",
        CRITIC_LLM_MODEL: "gpt-4o-mini",
      }),
    );
    loadSnapshot({ env: {}, overlayPath });
    const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(persisted.OPENAI_API_KEY).toBeUndefined();
    expect(persisted.CRITIC_LLM_API_KEY).toBe("sk-keep");
    expect(persisted.CRITIC_LLM_MODEL).toBe("gpt-4o-mini");
  });

  it("is a no-op when no legacy keys are present", () => {
    const before = { CRITIC_LLM_API_KEY: "sk", PROFILE: "swing_1h" };
    writeFileSync(overlayPath, JSON.stringify(before));
    const out = migrateLegacyOverlay({ ...before }, overlayPath);
    expect(out).toEqual(before);
    // File should be unchanged (we don't rewrite when nothing to migrate).
    const persisted = JSON.parse(readFileSync(overlayPath, "utf8"));
    expect(persisted).toEqual(before);
  });

  it("cleanup", () => {
    if (existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});
