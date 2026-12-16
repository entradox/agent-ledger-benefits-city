#!/usr/bin/env node
/**
 * Benefits City — Automated Daily Intelligence Refresh Pipeline.
 *
 * Runs the end-to-end daily refresh without ever silently auto-publishing unverified offers:
 *   1. Records immutable terms-history snapshots for every record in the store (`terms-history.sqlite`).
 *   2. Runs the competitor coverage diff dry-run (missing offers, term mismatches, >30d stale records).
 *   3. Summarizes pending agent-submitted universal opportunity candidates (`candidates.sqlite`).
 *   4. Optionally runs the live HTTP freshness sweep when `--fetch` is passed.
 *   5. Writes a structured JSON report to `<dataDir>/daily-refresh-report.json`.
 *
 * Usage:
 *   npm run refresh:daily             # fast offline snapshot + coverage diff + candidate digest
 *   npm run refresh:daily -- --fetch  # also runs live polite HTTP freshness checks
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listOpportunityCandidates } from "./candidates.js";
import { coverageScore, runCoverageDiffDryRun } from "./coverage-engine.js";
import { allRecords } from "./db.js";
import { getMaterialChangesSince, historyStats, recordTermsSnapshot } from "./history.js";
import { resolvePersistentDataDir } from "./storage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface DailyRefreshReport {
  generated_at: string;
  auto_published: 0;
  data_dir: string;
  terms_snapshot: {
    appended: number;
    unchanged: number;
    total_snapshots: number;
    tracked_offers: number;
    version_cursor: number;
  };
  coverage: {
    active_offers: number;
    overall_nationwide_200_plus_pct: number;
    issuer_confirmed_count: number;
    stale_over_30d_count: number;
    verification_tasks_total: number;
    missing_offers_count: number;
    term_mismatches_count: number;
  };
  universal_candidates: {
    total_queued: number;
    pending_verification_count: number;
  };
  live_freshness_fetch: {
    executed: boolean;
    exit_code: number | null;
  };
}

export function runDailyRefresh(opts: { fetchLive?: boolean; now?: Date } = {}): DailyRefreshReport {
  const now = opts.now ?? new Date();
  const records = allRecords();
  if (records.length === 0) {
    throw new Error("DAILY REFRESH BROKEN: zero records loaded in store.");
  }

  // 1. Immutable terms snapshot (append-only)
  const snapRes = recordTermsSnapshot(records, now);
  const hStats = historyStats();
  const changes = getMaterialChangesSince();

  // 2. Coverage score & competitor diff dry-run (never auto-publishes)
  const cov = coverageScore(now, records);
  const diff = runCoverageDiffDryRun(now, records);

  // 3. Universal candidate intake queue digest
  const cand = listOpportunityCandidates({ limit: 50 });

  // 4. Optional live polite HTTP freshness sweep
  let fetchExit: number | null = null;
  if (opts.fetchLive) {
    const cliPath = path.join(__dirname, "freshness-cli.js");
    const proc = spawnSync(process.execPath, [cliPath], { stdio: "inherit" });
    fetchExit = proc.status ?? 3;
  }

  const dataDir = resolvePersistentDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  const report: DailyRefreshReport = {
    generated_at: now.toISOString(),
    auto_published: 0,
    data_dir: dataDir,
    terms_snapshot: {
      appended: snapRes.appended,
      unchanged: snapRes.unchanged,
      total_snapshots: hStats.total_snapshots,
      tracked_offers: hStats.tracked_offers,
      version_cursor: changes.cursor,
    },
    coverage: {
      active_offers: cov.offers_tracked.total,
      overall_nationwide_200_plus_pct: cov.estimated_coverage_pct.overall_nationwide_200_plus,
      issuer_confirmed_count: cov.verification_health.issuer_confirmed_count,
      stale_over_30d_count: cov.verification_health.stale_over_30d_count,
      verification_tasks_total: diff.summary.total_verification_tasks,
      missing_offers_count: diff.summary.missing_offers_count,
      term_mismatches_count: diff.summary.term_mismatches_count,
    },
    universal_candidates: {
      total_queued: cand.total_queued,
      pending_verification_count: cand.pending_verification_count,
    },
    live_freshness_fetch: {
      executed: Boolean(opts.fetchLive),
      exit_code: fetchExit,
    },
  };

  const outPath = path.join(dataDir, "daily-refresh-report.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  return report;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const fetchLive = process.argv.includes("--fetch");
  try {
    const report = runDailyRefresh({ fetchLive });
    console.log(JSON.stringify(report, null, 2));
    // Exit 3 only if live fetch itself was completely broken (all blocked/unreachable)
    if (report.live_freshness_fetch.executed && report.live_freshness_fetch.exit_code === 3) {
      process.exit(3);
    }
    process.exit(0);
  } catch (err) {
    console.error("DAILY REFRESH FAILED:", err);
    process.exit(3);
  }
}
