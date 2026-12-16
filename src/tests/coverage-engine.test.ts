import test from "node:test";
import assert from "node:assert/strict";
import { coverageScore, runCoverageDiffDryRun, COVERAGE_SOURCES } from "../coverage-engine.js";

test("coverageScore computes live metrics and respects COVERAGE_STATE_CU_TAIL flag", () => {
  delete process.env.COVERAGE_STATE_CU_TAIL;
  const score = coverageScore(new Date("2026-12-15T18:00:00Z"));
  assert.equal(score.declared_scope, "nationwide >= $200");
  assert.equal(score.state_cu_tail_enabled, false);
  assert.ok(score.offers_tracked.total >= 100);
  assert.equal(score.offers_tracked.crypto, 0);
  assert.ok(score.estimated_coverage_pct.overall_nationwide_200_plus > 0);
  assert.ok(score.verification_health.issuer_confirmed_count > 0);

  process.env.COVERAGE_STATE_CU_TAIL = "1";
  const tailScore = coverageScore(new Date("2026-12-15T18:00:00Z"));
  assert.equal(tailScore.declared_scope, "all_us_including_state_cu_tail");
  assert.equal(tailScore.state_cu_tail_enabled, true);
  delete process.env.COVERAGE_STATE_CU_TAIL;
});

test("runCoverageDiffDryRun flags audit mismatches, missing offers, and stale records with zero auto-publish", () => {
  const diff = runCoverageDiffDryRun(new Date("2026-12-15T18:00:00Z"));
  assert.equal(diff.dry_run, true);
  assert.equal(diff.auto_published, 0);
  assert.ok(COVERAGE_SOURCES.length >= 5);
  assert.ok(diff.summary.missing_offers_count >= 10);
  assert.ok(diff.summary.term_mismatches_count >= 5);
  assert.ok(diff.summary.stale_verifications_count >= 10);
  for (const task of diff.verification_tasks) {
    assert.equal(task.auto_publish_allowed, false);
    assert.equal(task.required_confirmation, "issuer_page_or_two_trackers");
  }
});
