import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { iso, makeBonus, setupDb } from "./helpers.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-flywheel-"));
process.env.BENEFITS_DATA_DIR = tmpDir;
process.env.HISTORY_DB_PATH = path.join(tmpDir, "terms-history.sqlite");
process.env.OUTCOMES_DB_PATH = path.join(tmpDir, "outcomes-graph.sqlite");

const todayIso = new Date().toISOString().slice(0, 10);

const offers = [
  makeBonus({
    id: "chase-total-checking-300",
    bank_or_issuer: "Chase",
    product_name: "Total Checking",
    bonus_type: "bank_account",
    bonus_amount_usd: 300,
    min_deposit_usd: 500,
    direct_deposit_required: true,
    requirements: ["Receive $500 direct deposit within 90 days"],
    expiry_date: iso(45),
    states_available: "nationwide",
    last_verified_date: todayIso,
    verification: { method: "issuer_page", verified_at: todayIso, sources: [] },
  }),
  makeBonus({
    id: "sofi-checking-savings-300",
    bank_or_issuer: "SoFi",
    product_name: "Checking and Savings",
    bonus_type: "bank_account",
    bonus_amount_usd: 300,
    min_deposit_usd: 5000,
    direct_deposit_required: true,
    requirements: ["Receive $5,000 direct deposit within 25 days"],
    expiry_date: iso(60),
    states_available: "nationwide",
    last_verified_date: todayIso,
    verification: { method: "issuer_page", verified_at: todayIso, sources: [] },
  }),
  makeBonus({
    id: "capital-one-360-savings-750",
    bank_or_issuer: "Capital One",
    product_name: "360 Performance Savings",
    bonus_type: "savings",
    bonus_amount_usd: 750,
    min_deposit_usd: 50000,
    direct_deposit_required: false,
    requirements: ["Deposit $50,000 new money and maintain for 90 days"],
    expiry_date: iso(60),
    states_available: "nationwide",
    last_verified_date: todayIso,
    verification: { method: "issuer_page", verified_at: todayIso, sources: [] },
  }),
];

await setupDb(offers);

const { resolvePersistentDataDir, resolveStorePath } = await import("../storage.js");
const {
  submitOpportunityCandidate,
  listOpportunityCandidates,
  CandidateValidationError,
  closeCandidatesStore,
} = await import("../candidates.js");
const { evaluateEligibility } = await import("../eligibility.js");
const { recordTermsSnapshot, getMaterialChangesSince, closeHistoryStore } = await import("../history.js");
const {
  reportOutcome,
  getAgentCreditBalance,
  redeemAgentCredits,
  getOpportunityGraphSummary,
  closeOutcomesStore,
} = await import("../outcomes.js");
const { runDailyRefresh } = await import("../daily-refresh.js");
const { describeMcpTools } = await import("../mcp-tools.js");

const HTTPS_PREFIX = ["https:", "", ""].join("/");
const HTTP_PREFIX = ["http:", "", ""].join("/");

test("Move 1: resolvePersistentDataDir honors BENEFITS_DATA_DIR", () => {
  assert.equal(resolvePersistentDataDir(), tmpDir);
  assert.equal(resolveStorePath("UNSET_TEST_ENV_VAR", "test.sqlite"), path.join(tmpDir, "test.sqlite"));
});

test("Universal intake queue: accepts valid candidate, deduplicates, flags live catalog, rejects non-HTTPS & PII", () => {
  const validUrl = `${HTTPS_PREFIX}regionalcu.invalid/checking-bonus-2026`;
  const first = submitOpportunityCandidate({
    bank_or_issuer: "Regional Credit Union",
    product_name: "Advantage Checking",
    bonus_type: "bank_account",
    bonus_amount_usd: 250,
    source_url: validUrl,
    states_available: ["GA", "FL"],
    notes: "Issuer promo banner on homepage",
  });
  assert.equal(first.status, "queued_for_verification");
  assert.equal(first.auto_publish_allowed, false);
  assert.ok(first.candidate?.candidate_id);

  const dup = submitOpportunityCandidate({
    bank_or_issuer: "Regional Credit Union",
    product_name: "Advantage Checking",
    bonus_type: "bank_account",
    bonus_amount_usd: 250,
    source_url: validUrl,
  });
  assert.equal(dup.status, "duplicate_queued");
  assert.equal(dup.candidate?.candidate_id, first.candidate?.candidate_id);

  const liveMatch = submitOpportunityCandidate({
    bank_or_issuer: "Chase",
    product_name: "Total Checking",
    bonus_type: "bank_account",
    bonus_amount_usd: 300,
    source_url: `${HTTPS_PREFIX}chase-check.invalid/total`,
  });
  assert.equal(liveMatch.status, "already_tracked");
  assert.equal(liveMatch.existing_offer_id, "chase-total-checking-300");

  assert.throws(
    () =>
      submitOpportunityCandidate({
        bank_or_issuer: "Bad Scheme Bank",
        product_name: "Checking",
        bonus_type: "bank_account",
        bonus_amount_usd: 250,
        source_url: `${HTTP_PREFIX}badscheme.invalid/promo`,
      }),
    CandidateValidationError,
  );

  assert.throws(
    () =>
      submitOpportunityCandidate({
        bank_or_issuer: "PII Bank",
        product_name: "Checking",
        bonus_type: "bank_account",
        bonus_amount_usd: 250,
        source_url: `${HTTPS_PREFIX}piibank.invalid/promo`,
        notes: "Customer SSN 123-45-6789 applied",
      }),
    (err: unknown) => err instanceof CandidateValidationError && err.code === "pii_rejected",
  );

  const list = listOpportunityCandidates({ status: "pending_verification" });
  assert.ok(list.pending_verification_count >= 1);
  assert.equal(list.auto_publish_allowed, false);
});

test("Move 3 (Layer 3): 180-day net-APY optimizer + decision_id invalidation in Layer 4 monitor", () => {
  recordTermsSnapshot(offers, new Date("2026-12-15T09:00:00Z"));

  const plan = evaluateEligibility(
    {
      state: "GA",
      available_cash_usd: 15000,
      has_direct_deposit: true,
      monthly_direct_deposit_usd: 4500,
      has_business: false,
    },
    { offers },
  );

  assert.equal(plan.summary.horizon_days, 180);
  assert.equal(plan.summary.opportunity_cost_apy_pct, 4);
  assert.ok(plan.decision_id.startsWith("dec_"));
  assert.ok(plan.terms_cursor >= 1);
  assert.ok(plan.selected_plan.length >= 1);
  for (const item of plan.selected_plan) {
    assert.ok(item.financials.hold_days_modeled >= 0);
    assert.ok(item.financials.opportunity_cost_usd >= 0);
    assert.equal(
      item.financials.net_economic_value_usd,
      Math.round((item.financials.bonus_minus_unavoidable_fees_usd - item.financials.opportunity_cost_usd) * 100) / 100,
    );
  }

  // Before any change, decision is valid
  const before = getMaterialChangesSince({ decisionId: plan.decision_id });
  assert.equal(before.decision_invalidated, false);
  assert.deepEqual(before.affected_decision_ids, []);

  // Mutate a selected offer and record a new snapshot
  const targetId = plan.selected_plan[0].id;
  const updatedOffers = offers.map((o) =>
    o.id === targetId ? { ...o, bonus_amount_usd: o.bonus_amount_usd + 100 } : o,
  );
  recordTermsSnapshot(updatedOffers, new Date("2026-12-16T09:00:00Z"));

  const after = getMaterialChangesSince({ decisionId: plan.decision_id });
  assert.equal(after.decision_invalidated, true);
  assert.ok(after.affected_decision_ids.includes(plan.decision_id));
});

test("Move 3 (Layer 6): Opportunity Graph cooldown/exclusion edges + redeemable outcome credits", () => {
  const graph = getOpportunityGraphSummary();
  assert.equal(graph.graph_version, "2026-12-opportunity-graph-v2");
  assert.ok(graph.issuer_rules_graph.length >= 12);
  assert.ok(graph.issuer_rules_graph.some((e) => e.edge_id === "chase-5-24-velocity"));
  assert.ok(graph.issuer_rules_graph.some((e) => e.edge_id === "amex-once-per-lifetime"));

  const fp = "agent-test-fingerprint-001";
  const r1 = reportOutcome({
    offer_id: "chase-total-checking-300",
    outcome_type: "bonus_received",
    days_to_payout: 21,
    evidence_tier: "issuer_notice_excerpt",
    agent_fingerprint: fp,
  });
  assert.equal(r1.credit_awarded_units, 5);
  assert.equal(r1.agent_credit_balance_units, 5);

  const r2 = reportOutcome({
    offer_id: "sofi-checking-savings-300",
    outcome_type: "bonus_received",
    days_to_payout: 14,
    evidence_tier: "issuer_notice_excerpt",
    agent_fingerprint: fp,
  });
  assert.equal(r2.credit_awarded_units, 5);
  assert.equal(r2.agent_credit_balance_units, 10);

  const bal = getAgentCreditBalance(fp);
  assert.equal(bal.available_units, 10);

  const spent = redeemAgentCredits(fp, 10);
  assert.equal(spent.redeemed, true);
  assert.equal(spent.remaining_units, 0);

  const insufficient = redeemAgentCredits(fp, 10);
  assert.equal(insufficient.redeemed, false);
  assert.equal(insufficient.remaining_units, 0);
});

test("Move 2: Daily refresh pipeline runs cleanly with auto_published=0 and writes report", () => {
  const report = runDailyRefresh({ fetchLive: false, now: new Date("2026-12-16T09:00:00Z") });
  assert.equal(report.auto_published, 0);
  assert.ok(report.coverage.active_offers >= 3);
  assert.ok(fs.existsSync(path.join(report.data_dir, "daily-refresh-report.json")));
});

test("MCP tool surface includes submit_opportunity_candidate and net-APY optimizer parameter", async () => {
  const tools = await describeMcpTools();
  const names = new Set(tools.map((t) => t.name));
  assert.ok(names.has("submit_opportunity_candidate"));
  const opt = tools.find((t) => t.name === "optimize_bonus_stack");
  assert.ok(opt);
  const props = (opt.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  assert.ok("opportunity_cost_apy_pct" in props);
});

test.after(() => {
  closeCandidatesStore();
  closeHistoryStore();
  closeOutcomesStore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
