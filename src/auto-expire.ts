#!/usr/bin/env node
/**
 * Benefits City — Deterministic Auto-Expire Hygiene.
 *
 * Scans `seed-data/*.json` and transitions any offer whose explicit `expiry_date`
 * is strictly before today (US Eastern) to `"status": "expired"`.
 * Never adds, invents, or auto-publishes offers — strictly deterministic date hygiene.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { todayUsEastern } from "./eligibility.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.resolve(__dirname, "..", "seed-data");

export interface AutoExpireResult {
  as_of_et: string;
  files_scanned: number;
  files_modified: number;
  expired_ids: string[];
}

export function autoExpireSeedData(opts: { seedDir?: string; now?: Date; dryRun?: boolean } = {}): AutoExpireResult {
  const seedDir = opts.seedDir ?? SEED_DIR;
  const today = todayUsEastern(opts.now ?? new Date());
  const files = fs
    .readdirSync(seedDir)
    .filter((f) => f.endsWith(".json"))
    .sort();

  const expiredIds: string[] = [];
  let filesModified = 0;

  for (const file of files) {
    const fullPath = path.join(seedDir, file);
    const raw = fs.readFileSync(fullPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) continue;

    let changed = false;
    for (const rec of parsed) {
      if (!rec || typeof rec !== "object") continue;
      const exp = typeof rec.expiry_date === "string" ? rec.expiry_date.trim() : null;
      if (exp && /^\d{4}-\d{2}-\d{2}$/.test(exp) && exp < today && rec.status !== "expired") {
        rec.status = "expired";
        changed = true;
        if (typeof rec.id === "string") expiredIds.push(rec.id);
      }
    }

    if (changed) {
      filesModified++;
      if (!opts.dryRun) {
        fs.writeFileSync(fullPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      }
    }
  }

  return {
    as_of_et: today,
    files_scanned: files.length,
    files_modified: filesModified,
    expired_ids: expiredIds,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dryRun = process.argv.includes("--dry-run");
  const res = autoExpireSeedData({ dryRun });
  console.log(JSON.stringify(res, null, 2));
}
