/**
 * Benefits City — Unified Persistent Storage Path Resolver.
 *
 * Ensures all SQLite databases (terms history, observed outcomes, agent credits,
 * candidate intake queue, metrics, and x402 settlement state) automatically persist
 * across Railway deploys when a persistent volume is mounted at `/data` or configured
 * via `BENEFITS_DATA_DIR`, while keeping explicit per-DB env overrides (and `:memory:`
 * in unit tests) 100% honored.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");

function isWritableDir(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) return false;
    if (!fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the canonical persistent data directory:
 *   1. `BENEFITS_DATA_DIR` env var (if set)
 *   2. `/data` if mounted and writable (Railway persistent volume)
 *   3. `<PROJECT_ROOT>/data` (local dev fallback)
 */
export function resolvePersistentDataDir(): string {
  const explicit = (process.env.BENEFITS_DATA_DIR ?? "").trim();
  if (explicit) return explicit;
  if (isWritableDir("/data")) return "/data";
  return path.join(PROJECT_ROOT, "data");
}

/** True when a persistent volume or explicit BENEFITS_DATA_DIR is active. */
export function isPersistentVolumeActive(): boolean {
  if ((process.env.BENEFITS_DATA_DIR ?? "").trim()) return true;
  return isWritableDir("/data");
}

/**
 * Resolve a specific SQLite store path with precedence:
 *   1. Explicit per-store env var (e.g. `OUTCOMES_DB_PATH`, `HISTORY_DB_PATH`)
 *   2. Sibling of `DB_PATH` (if set and not `:memory:`)
 *   3. `<resolvePersistentDataDir()>/<filename>`
 */
export function resolveStorePath(
  envVarName: string,
  filename: string,
  opts: { allowDbPathSibling?: boolean } = { allowDbPathSibling: true },
): string {
  const explicit = (process.env[envVarName] ?? "").trim();
  if (explicit) return explicit;
  if (opts.allowDbPathSibling !== false) {
    const mainDb = (process.env.DB_PATH ?? "").trim();
    if (mainDb && mainDb !== ":memory:") {
      return path.join(path.dirname(mainDb), filename);
    }
  }
  return path.join(resolvePersistentDataDir(), filename);
}
