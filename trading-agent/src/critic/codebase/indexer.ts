/**
 * ts-morph indexer with persistent cache (H7).
 *
 * Phase 0 STATUS: scaffold only — emits the cache layout + interfaces so
 * Phase 1 invariant rules can already declare CodePointer locations and
 * the bundler can validate them.
 *
 * Phase 1 will:
 *   - depend on `ts-morph` (added then to keep Phase 0 zero-new-deps)
 *   - walk cfg.sourceRoot
 *   - emit symbol → file:lineRange map keyed by stable signature
 *   - persist to {indexCacheDir}/index.json
 *   - mtime-invalidate per file on warm boot
 *
 * Stable symbol signatures are sha1(`${file}::${className?}::${name}`),
 * so refactors that move a function across files invalidate the symbol —
 * which is intentional (it MIGHT have changed semantics).
 */
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { loadCriticConfig } from "../config.js";
import { log } from "../../utils/log.js";

export interface SymbolEntry {
  /** sha1 signature of identity. */
  sig: string;
  file: string;
  symbolName: string;
  className?: string;
  lineStart: number;
  lineEnd: number;
}

export interface IndexFile {
  builtAt: string;
  sourceRoot: string;
  fileMtimes: Record<string, number>;
  symbols: SymbolEntry[];
}

const EMPTY: IndexFile = { builtAt: "", sourceRoot: "", fileMtimes: {}, symbols: [] };

/** Load cached index. Returns empty if missing. */
export async function loadIndex(): Promise<IndexFile> {
  const cfg = loadCriticConfig();
  const path = join(cfg.indexCacheDir, "index.json");
  try {
    const text = await fsp.readFile(path, "utf8");
    return JSON.parse(text) as IndexFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return EMPTY;
    log.warn("index cache read failed", { msg: (err as Error).message });
    return EMPTY;
  }
}

/** Persist the index. */
export async function saveIndex(idx: IndexFile): Promise<void> {
  const cfg = loadCriticConfig();
  const path = join(cfg.indexCacheDir, "index.json");
  await fsp.writeFile(path, JSON.stringify(idx));
}

/**
 * Validate a code pointer against the cached index. Used by enricher
 * hallucination guards — if the LLM emits a file:line that doesn't match
 * a known symbol, the enrichment is rejected.
 */
export function pointerExists(idx: IndexFile, file: string, symbolName: string): boolean {
  return idx.symbols.some((s) => s.file === file && s.symbolName === symbolName);
}

/** Phase 1 entry. Stub: returns empty index, logs a notice. */
export async function rebuildIndex(): Promise<IndexFile> {
  log.warn("ts-morph indexer not yet implemented (Phase 1 task)");
  return { ...EMPTY, builtAt: new Date().toISOString() };
}
