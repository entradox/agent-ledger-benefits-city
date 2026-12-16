import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeBonus, setupDb } from "./helpers.js";
import {
  closeHistoryStore,
  getMaterialChangesSince,
  getOfferAsOf,
  getOfferHistory,
  recordTermsSnapshot,
} from "../history.js";
import { serviceQualityJson } from "../service-quality.js";
import { runBenchmark } from "../benchmark.js";

test("immutable terms history deduplicates unchanged hashes and appends on material change", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-hist-"));
  process.env.HISTORY_DB_PATH = path.join(dir, "history.sqlite");
  closeHistoryStore();

  try {
    const v1 = makeBonus({
      id: "bmo-checking-600",
      bank_or_issuer: "BMO",
      product_name: "BMO Smart Advantage Checking",
      bonus_amount_usd: 400,
      expiry_date: "2026-12-31",
      last_verified_date: "2026-10-01",
    });

    const r1 = recordTermsSnapshot([v1], new Date("2026-10-01T12:00:00Z"));
    assert.equal(r1.appended, 1);
    assert.equal(r1.unchanged, 0);

    // Re-recording identical terms must not duplicate
    const r2 = recordTermsSnapshot([v1], new Date("2026-10-05T12:00:00Z"));
    assert.equal(r2.appended, 0);
    assert.equal(r2.unchanged, 1);

    // Material change: bonus increased + expiry extended
    const v2 = makeBonus({
      ...v1,
      bonus_amount_usd: 600,
      expiry_date: "2027-03-02",
      last_verified_date: "2026-12-16",
    });
    const r3 = recordTermsSnapshot([v2], new Date("2026-12-16T12:00:00Z"));
    assert.equal(r3.appended, 1);

    const hist = getOfferHistory("bmo-checking-600");
    assert.equal(hist.length, 2);
    assert.equal(hist[0].bonus_amount_usd, 400);
    assert.equal(hist[1].bonus_amount_usd, 600);

    // Point-in-time lookup (as_of) returns the exact historical terms
    const oct = getOfferAsOf("bmo-checking-600", "2026-11-15");
    assert.ok(oct);
    assert.equal(oct.bonus_amount_usd, 400);
    assert.equal(oct.expiry_date, "2026-12-31");

    const dec = getOfferAsOf("bmo-checking-600", "2026-12-16");
    assert.ok(dec);
    assert.equal(dec.bonus_amount_usd, 600);
    assert.equal(dec.expiry_date, "2027-03-02");

    // Material changes monitor with cursor
    const allChanges = getMaterialChangesSince();
    assert.equal(allChanges.has_material_changes, true);
    assert.equal(allChanges.change_count, 2);
    assert.equal(allChanges.changes[0].change_type, "new_offer");
    assert.equal(allChanges.changes[1].change_type, "bonus_increased");
    assert.equal(allChanges.changes[1].previous_bonus_usd, 400);
    assert.equal(allChanges.changes[1].current_bonus_usd, 600);

    // Polling after current cursor returns zero material changes (never charge for empty polls)
    const emptyPoll = getMaterialChangesSince({ afterSnapshotId: allChanges.cursor });
    assert.equal(emptyPoll.has_material_changes, false);
    assert.equal(emptyPoll.change_count, 0);
  } finally {
    closeHistoryStore();
    delete process.env.HISTORY_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("serviceQualityJson exposes live measured fields and independent ranking guarantee", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-sq-"));
  process.env.HISTORY_DB_PATH = path.join(dir, "history.sqlite");
  closeHistoryStore();
  try {
    const offers = [
      makeBonus({
        id: "pnc-400",
        bank_or_issuer: "PNC",
        product_name: "Virtual Wallet",
        bonus_amount_usd: 400,
        last_verified_date: "2026-12-16",
        verification: { method: "issuer_page", verified_at: "2026-12-16", sources: ["https://www.pnc.com/"] },
      }),
    ];
    await setupDb(offers);
    recordTermsSnapshot(offers);

    const sq = serviceQualityJson("https://aiagentscity.com/benefits");
    assert.equal(sq.independent_ranking_guaranteed, true);
    assert.equal(sq.sponsored_placements_enabled, false);
    assert.equal(sq.guarantees.deterministic, true);
    assert.equal(sq.guarantees.immutable_terms_history, true);
    assert.equal(sq.freshness_metrics.total_active_offers, 1);
    assert.equal(sq.freshness_metrics.issuer_confirmed_count, 1);
    assert.equal(sq.freshness_metrics.issuer_confirmed_share_pct, 100);
    assert.equal(sq.historical_intelligence.total_snapshots, 1);
  } finally {
    closeHistoryStore();
    delete process.env.HISTORY_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("100-case Autonomous Financial Intelligence Benchmark achieves 0 material false positives and 100% issuer evidence", async () => {
  // Run against the real shipped seed catalog in a fresh temp DB
  const { syncSeed } = await import("../seed.js");
  const { getDb } = await import("../db.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-bench-"));
  const prevDb = process.env.DB_PATH;
  const prevHist = process.env.HISTORY_DB_PATH;
  process.env.DB_PATH = path.join(dir, "bonuses.sqlite");
  process.env.HISTORY_DB_PATH = path.join(dir, "history.sqlite");
  getDb(process.env.DB_PATH);
  closeHistoryStore();

  try {
    syncSeed(path.resolve(process.cwd(), "seed-data"));
    const report = runBenchmark();
    assert.equal(report.total_cases, 100);
    assert.equal(report.benefits_city_engine.cases_passed, 100);
    assert.equal(report.benefits_city_engine.material_false_positives, 0);
    assert.equal(report.benefits_city_engine.issuer_evidence_backed_pct, 100);
    assert.ok(
      report.legacy_naive_baseline.material_false_positives_on_zero_spend > 0 ||
        report.legacy_naive_baseline.unverified_or_secondary_recommendations > 0,
      "naive baseline should exhibit material false positives or unverified recommendations that Benefits City eliminates",
    );
  } finally {
    closeHistoryStore();
    if (prevDb === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = prevDb;
    if (prevHist === undefined) delete process.env.HISTORY_DB_PATH;
    else process.env.HISTORY_DB_PATH = prevHist;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
