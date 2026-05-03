/**
 * Config overlay store. Persists user edits made from the Config tab into a
 * JSON file alongside the trading-agent root (default `.config-overlay.json`)
 * so that subsequent process starts pick them up via the env loader.
 *
 * The store NEVER mutates `process.env` of the live process — we surface a
 * `restartRequired` hint per field so the UI can prompt the operator.
 *
 * Resolution order (read):
 *   process.env  →  overlay file  →  registry default
 *
 * The overlay only contains keys the user has written to. Secrets are stored
 * in plain text on disk (the same model as `.env` files); the API layer
 * masks them on read.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  CONFIG_FIELDS,
  type ConfigField,
  fieldsByGroup,
  getField,
  maskSecret,
  SUBGROUPS,
  type SubgroupSpec,
} from "./configRegistry.js";
import {
  readAllOverlay as dbReadAllOverlay,
  writeOverlay as dbWriteOverlay,
  deleteOverlay as dbDeleteOverlay,
  isBootstrapKey,
} from "../config/dbStore.js";

export interface ResolvedField {
  key: string;
  group: string;
  subgroup?: string;
  dependsOn?: { key: string; equals: string[] };
  dependsOnAny?: Array<{ key: string; equals: string[] }>;
  label: string;
  type: ConfigField["type"];
  sensitivity: ConfigField["sensitivity"];
  description: string;
  options?: string[];
  required?: boolean;
  restartRequired?: boolean;
  source: string;
  default?: string;
  /** Where the *current* effective value is sourced from. */
  origin: "env" | "overlay" | "default" | "unset";
  /** Effective value (masked for secrets). */
  value: string;
  /** Only for secrets: whether a value is present at all. */
  hasValue: boolean;
}

export interface ResolvedGroup {
  group: string;
  fields: ResolvedField[];
}

export interface ConfigSnapshot {
  groups: ResolvedGroup[];
  subgroups: SubgroupSpec[];
  overlayPath: string;
  overlayKeys: string[];
}

export interface ConfigStoreOptions {
  /** Override env source — tests pass a synthetic record. */
  env?: NodeJS.ProcessEnv;
  /** Override overlay file path — tests use a tmp file. */
  overlayPath?: string;
}

const DEFAULT_OVERLAY_FILENAME = ".config-overlay.json";

function defaultOverlayPath(): string {
  // overlay lives at the trading-agent project root (cwd of the process)
  return resolve(process.cwd(), DEFAULT_OVERLAY_FILENAME);
}

function readOverlay(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeOverlay(path: string, overlay: Record<string, string>): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(path, JSON.stringify(overlay, null, 2) + "\n", "utf8");
}

function resolveOne(
  field: ConfigField,
  env: NodeJS.ProcessEnv,
  overlay: Record<string, string>,
): ResolvedField {
  const envVal = env[field.key];
  const ovVal = overlay[field.key];
  let raw: string | undefined;
  let origin: ResolvedField["origin"] = "unset";
  // Resolution order: overlay > env > default. The dashboard is the
  // source of truth for runtime config — when the operator saves a value
  // in the UI it must win over the bootstrap `.env`. Otherwise saves
  // appear to "revert" because the env value silently shadows them.
  if (ovVal !== undefined && ovVal !== "") {
    raw = ovVal;
    origin = "overlay";
  } else if (envVal !== undefined && envVal !== "") {
    raw = envVal;
    origin = "env";
  } else if (field.default !== undefined) {
    raw = field.default;
    origin = "default";
  }
  const hasValue = raw !== undefined && raw !== "";
  const isSecret = field.sensitivity === "secret";
  const safe = isSecret ? maskSecret(raw) : (raw ?? "");
  return {
    key: field.key,
    group: field.group,
    subgroup: field.subgroup,
    dependsOn: field.dependsOn,
    dependsOnAny: field.dependsOnAny,
    label: field.label,
    type: field.type,
    sensitivity: field.sensitivity,
    description: field.description,
    options: field.options,
    required: field.required,
    restartRequired: field.restartRequired,
    source: field.source,
    default: field.default,
    origin,
    value: safe,
    hasValue,
  };
}

/**
 * One-shot, idempotent migration: copy the four legacy provider keys
 * (OPENAI_API_KEY/MODEL, ANTHROPIC_API_KEY/MODEL) into their unified
 * CRITIC_LLM_* equivalents and strip them from the overlay file. We
 * only migrate when the unified target is empty so we don't trample
 * an explicit operator choice. Safe to run on every load — it is a
 * no-op once the overlay no longer contains the legacy keys.
 *
 * Returns the (possibly mutated) overlay record.
 */
export function migrateLegacyOverlay(
  overlay: Record<string, string>,
  overlayPath: string,
): Record<string, string> {
  const LEGACY_KEYS = [
    "OPENAI_API_KEY",
    "OPENAI_MODEL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
  ] as const;
  const present = LEGACY_KEYS.some((k) => overlay[k] !== undefined);
  if (!present) return overlay;
  const next = { ...overlay };
  // Only migrate the *first* legacy key/model pair we find — both
  // openai and anthropic legacy keys cannot map into the single
  // CRITIC_LLM_API_KEY slot simultaneously. Prefer openai when both
  // exist (matches the previous auto-detect order).
  const apiKey = next.OPENAI_API_KEY ?? next.ANTHROPIC_API_KEY;
  const model = next.OPENAI_API_KEY
    ? next.OPENAI_MODEL
    : next.ANTHROPIC_API_KEY
    ? next.ANTHROPIC_MODEL
    : undefined;
  if (apiKey && !next.CRITIC_LLM_API_KEY) {
    next.CRITIC_LLM_API_KEY = apiKey;
  }
  if (model && !next.CRITIC_LLM_MODEL) {
    next.CRITIC_LLM_MODEL = model;
  }
  for (const k of LEGACY_KEYS) delete next[k];
  writeOverlay(overlayPath, next);
  return next;
}

export function loadSnapshot(opts: ConfigStoreOptions = {}): ConfigSnapshot {
  const env = opts.env ?? process.env;
  const overlayPath = opts.overlayPath ?? defaultOverlayPath();
  const overlay = migrateLegacyOverlay(readOverlay(overlayPath), overlayPath);
  const groups: ResolvedGroup[] = fieldsByGroup().map(({ group, fields }) => ({
    group,
    fields: fields.map((f) => resolveOne(f, env, overlay)),
  }));
  return { groups, subgroups: SUBGROUPS, overlayPath, overlayKeys: Object.keys(overlay).sort() };
}

/** DB-backed snapshot. Used by the dashboard HTTP endpoint when no
 *  `overlayPath` is supplied (production). Tests still go through the
 *  file-based `loadSnapshot()` to stay hermetic. */
export async function loadSnapshotFromDb(
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<ConfigSnapshot> {
  const env = opts.env ?? process.env;
  const overlay = await dbReadAllOverlay();
  const groups: ResolvedGroup[] = fieldsByGroup().map(({ group, fields }) => ({
    group,
    fields: fields.map((f) => resolveOne(f, env, overlay)),
  }));
  return {
    groups,
    subgroups: SUBGROUPS,
    overlayPath: "db:app_config",
    overlayKeys: Object.keys(overlay).sort(),
  };
}

export type UpdateResult =
  | { ok: true; key: string; origin: ResolvedField["origin"]; restartRequired: boolean }
  | { ok: false; key: string; error: string };

function validate(field: ConfigField, value: string): string | null {
  if (field.type === "number") {
    if (!/^-?\d+(\.\d+)?$/.test(value)) return "must be a number";
    return null;
  }
  if (field.type === "boolean") {
    if (value !== "true" && value !== "false") return "must be true|false";
    return null;
  }
  if (field.type === "url") {
    try { new URL(value); return null; } catch { return "must be a valid URL"; }
  }
  if (field.type === "select") {
    if (!field.options || !field.options.includes(value)) {
      return "must be one of " + (field.options || []).join("|");
    }
    return null;
  }
  return null;
}

export function applyUpdate(
  key: string,
  rawValue: string,
  opts: ConfigStoreOptions = {},
): UpdateResult {
  const field = getField(key);
  if (!field) return { ok: false, key, error: "unknown_key" };
  if (field.sensitivity === "readonly") {
    return { ok: false, key, error: "readonly_field" };
  }
  const value = rawValue == null ? "" : String(rawValue);
  // Empty value clears the overlay entry (revert to env/default)
  if (value !== "") {
    const err = validate(field, value);
    if (err) return { ok: false, key, error: err };
  }
  const overlayPath = opts.overlayPath ?? defaultOverlayPath();
  const overlay = readOverlay(overlayPath);
  if (value === "") delete overlay[key];
  else overlay[key] = value;
  writeOverlay(overlayPath, overlay);
  // Re-resolve to report the new origin
  const env = opts.env ?? process.env;
  const resolved = resolveOne(field, env, overlay);
  return {
    ok: true,
    key,
    origin: resolved.origin,
    restartRequired: !!field.restartRequired,
  };
}

/** Test-only export: how many fields the registry covers. */
export const _registrySize = CONFIG_FIELDS.length;

/** DB-backed write path (production). Returns the same shape as the file
 *  variant. `actor` is recorded in `app_config_audit`. Bootstrap-only
 *  keys (TIMESCALE_URL, REDIS_URL) are rejected because they must stay in
 *  .env to open the DB pool in the first place. */
export async function applyUpdateToDb(
  key: string,
  rawValue: string,
  opts: { env?: NodeJS.ProcessEnv; actor?: string } = {},
): Promise<UpdateResult> {
  const field = getField(key);
  if (!field) return { ok: false, key, error: "unknown_key" };
  if (field.sensitivity === "readonly") {
    return { ok: false, key, error: "readonly_field" };
  }
  if (isBootstrapKey(key)) {
    return { ok: false, key, error: "bootstrap_only_key" };
  }
  const value = rawValue == null ? "" : String(rawValue);
  const actor = opts.actor ?? "dashboard";
  if (value === "") {
    await dbDeleteOverlay(key, actor);
    const env = opts.env ?? process.env;
    const resolved = resolveOne(field, env, await dbReadAllOverlay());
    return {
      ok: true,
      key,
      origin: resolved.origin,
      restartRequired: !!field.restartRequired,
    };
  }
  const err = validate(field, value);
  if (err) return { ok: false, key, error: err };
  await dbWriteOverlay(key, value, actor);
  const env = opts.env ?? process.env;
  const resolved = resolveOne(field, env, await dbReadAllOverlay());
  return {
    ok: true,
    key,
    origin: resolved.origin,
    restartRequired: !!field.restartRequired,
  };
}
