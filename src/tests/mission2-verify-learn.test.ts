import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import { makeBonus, setupDb } from "./helpers.js";
import { closeHistoryStore, recordTermsSnapshot } from "../history.js";
import { VerifyValidationError, verifyRequirements } from "../verify.js";
import {
  OutcomeValidationError,
  closeOutcomesStore,
  getOfferOutcomeStats,
  getOpportunityGraphSummary,
  reportOutcome,
} from "../outcomes.js";
import { createAppServer } from "../web-server.js";

test("Layer 5 VERIFY: evaluates against exact historical as_of snapshot and distinguishes inferred vs issuer-confirmed payout", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-verify-"));
  process.env.HISTORY_DB_PATH = path.join(dir, "history.sqlite");
  closeHistoryStore();

  try {
    const v1 = makeBonus({
      id: "bmo-checking-600",
      bank_or_issuer: "BMO",
      product_name: "BMO Smart Advantage Checking",
      bonus_amount_usd: 400,
      min_deposit_usd: 25,
      direct_deposit_required: true,
      requirements: [
        "Open account with promo code BMO400",
        "Receive qualifying direct deposits totaling at least $4,000 within 90 days of account opening",
        "Keep account open and in good standing until payout (within 135 days from account opening)",
      ],
      last_verified_date: "2026-09-01",
    });
    const v2 = makeBonus({
      ...v1,
      bonus_amount_usd: 600,
      requirements: [
        "Open account with promo code BMO600",
        "Receive qualifying direct deposits totaling at least $7,500 within 90 days of account opening",
      ],
      last_verified_date: "2026-12-16",
    });

    await setupDb([v2]);
    recordTermsSnapshot([v1], new Date("2026-09-01T12:00:00Z"));
    recordTermsSnapshot([v2], new Date("2026-12-16T12:00:00Z"));

    // 1. Account opened on 2026-09-15 must be verified against v1 ($4,000 DD, $400 bonus), NOT v2 ($7,500 DD)
    const inferred = verifyRequirements(
      {
        offer_id: "bmo-checking-600",
        opened_date: "2026-09-15",
        as_of_date: "2026-11-20",
        qualifying_direct_deposits_usd: 4200,
        cumulative_deposits_usd: 100,
        promo_code_applied: true,
        account_open_in_good_standing: true,
      },
      { now: new Date("2026-11-20T12:00:00Z") },
    );
    assert.equal(inferred.terms_source.kind, "historical_snapshot");
    assert.equal(inferred.bonus_amount_usd, 400);
    assert.equal(inferred.qualification_status, "inferred_qualified");
    assert.equal(inferred.payout_status, "pending_window");
    assert.equal(inferred.deadlines.payout_overdue, false);

    // 2. Past expected payout date (135 days from 2026-09-15 = 2027-01-28) without issuer confirmation => overdue
    const overdue = verifyRequirements({
      offer_id: "bmo-checking-600",
      opened_date: "2026-09-15",
      as_of_date: "2027-02-10",
      qualifying_direct_deposits_usd: 4200,
      cumulative_deposits_usd: 100,
      promo_code_applied: true,
      issuer_payout_confirmed: false,
    });
    assert.equal(overdue.qualification_status, "inferred_qualified");
    assert.equal(overdue.payout_status, "overdue");
    assert.equal(overdue.deadlines.payout_overdue, true);

    // 3. Explicit issuer payout confirmation => issuer_confirmed_payout
    const paid = verifyRequirements({
      offer_id: "bmo-checking-600",
      opened_date: "2026-09-15",
      as_of_date: "2027-01-15",
      qualifying_direct_deposits_usd: 4200,
      cumulative_deposits_usd: 100,
      promo_code_applied: true,
      issuer_payout_confirmed: true,
      payout_received_date: "2027-01-14",
    });
    assert.equal(paid.qualification_status, "issuer_confirmed_payout");
    assert.equal(paid.payout_status, "confirmed_paid");

    // 4. Missing evidence reports exact missing fields instead of guessing
    const missing = verifyRequirements({
      offer_id: "bmo-checking-600",
      opened_date: "2026-12-16",
      as_of_date: "2026-12-20",
    });
    assert.equal(missing.terms_source.kind, "historical_snapshot");
    assert.equal(missing.bonus_amount_usd, 600);
    assert.equal(missing.qualification_status, "in_progress");
    assert.ok(missing.missing_evidence.length >= 2);

    // 5. Validation rejects malformed / inverted dates
    assert.throws(
      () => verifyRequirements({ offer_id: "bmo-checking-600", opened_date: "2026-12-16", as_of_date: "2026-12-01" }),
      VerifyValidationError,
    );
  } finally {
    closeHistoryStore();
    delete process.env.HISTORY_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Layer 6 LEARN: PII rejection, anti-spam dedupe, credit awards, and Financial Opportunity Graph aggregation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-outcomes-"));
  process.env.OUTCOMES_DB_PATH = path.join(dir, "outcomes.sqlite");
  process.env.HISTORY_DB_PATH = path.join(dir, "history.sqlite");
  closeOutcomesStore();
  closeHistoryStore();

  try {
    const offer = makeBonus({
      id: "sofi-checking-savings-400",
      bank_or_issuer: "SoFi",
      product_name: "SoFi Checking and Savings",
      bonus_amount_usd: 400,
      last_verified_date: "2026-12-16",
    });
    await setupDb([offer]);
    recordTermsSnapshot([offer]);

    // 1. PII in notes is strictly rejected
    for (const piiNote of [
      "My SSN is 123-45-6789 and bonus posted",
      "Email me at alice@example.com for details",
      "Account number 123456789012 received bonus",
      "Call 404-555-0199",
    ]) {
      assert.throws(
        () =>
          reportOutcome({
            offer_id: "sofi-checking-savings-400",
            outcome_type: "bonus_received",
            notes: piiNote,
          }),
        (err: unknown) => err instanceof OutcomeValidationError && err.code === "pii_rejected",
      );
    }

    // 2. First valid report records and awards credit units
    const r1 = reportOutcome(
      {
        offer_id: "sofi-checking-savings-400",
        outcome_type: "bonus_received",
        days_to_payout: 32,
        actual_bonus_usd: 400,
        evidence_tier: "timestamped_fact",
        notes: "Direct deposit posted on day 25, bonus posted 7 days later.",
      },
      { reporterKey: "agent-a", now: new Date("2026-12-16T10:00:00Z") },
    );
    assert.equal(r1.status, "recorded");
    assert.equal(r1.credit_awarded_units, 3);

    // 3. Duplicate submission same reporter/offer/type/day is deduped with 0 extra credits
    const dup = reportOutcome(
      {
        offer_id: "sofi-checking-savings-400",
        outcome_type: "bonus_received",
        days_to_payout: 32,
        evidence_tier: "timestamped_fact",
      },
      { reporterKey: "agent-a", now: new Date("2026-12-16T11:00:00Z") },
    );
    assert.equal(dup.status, "duplicate_ignored");
    assert.equal(dup.credit_awarded_units, 0);

    // 4. Distinct reporters enrich aggregate stats
    reportOutcome(
      {
        offer_id: "sofi-checking-savings-400",
        outcome_type: "bonus_received",
        days_to_payout: 40,
        actual_bonus_usd: 400,
        evidence_tier: "issuer_notice_excerpt",
      },
      { reporterKey: "agent-b", now: new Date("2026-12-16T12:00:00Z") },
    );
    reportOutcome(
      {
        offer_id: "sofi-checking-savings-400",
        outcome_type: "bonus_denied",
        denial_reason_code: "dd_not_qualifying",
        evidence_tier: "self_reported",
      },
      { reporterKey: "agent-c", now: new Date("2026-12-16T13:00:00Z") },
    );

    const stats = getOfferOutcomeStats("sofi-checking-savings-400");
    assert.equal(stats.total_observations, 3);
    assert.equal(stats.sample_confidence, "insufficient_sample");
    assert.equal(stats.bonus_received_count, 2);
    assert.equal(stats.bonus_denied_count, 1);
    assert.equal(stats.observed_payout_rate_pct, 66.7);
    assert.equal(stats.median_days_to_payout, 36);
    assert.equal(stats.denial_reason_breakdown.dd_not_qualifying, 1);

    const graph = getOpportunityGraphSummary();
    assert.equal(graph.nodes.observed_outcomes_total, 3);
    assert.equal(graph.nodes.offers_with_observed_outcomes, 1);
    assert.equal(graph.observed_intelligence.total_api_credit_units_awarded, 9);
    assert.equal(graph.privacy_guarantees.pii_rejected_at_ingest, true);
  } finally {
    closeOutcomesStore();
    closeHistoryStore();
    delete process.env.OUTCOMES_DB_PATH;
    delete process.env.HISTORY_DB_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP Layer 5 & 6 routes: validate-before-charge 400 on /api/x402/verify, POST /api/outcomes, GET /api/outcomes/:id, GET /api/graph/summary", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-m2-http-"));
  process.env.OUTCOMES_DB_PATH = path.join(dir, "outcomes.sqlite");
  process.env.HISTORY_DB_PATH = path.join(dir, "history.sqlite");
  process.env.X402_PAY_TO = "0x363c520492EDbA89057bCe696B74263B3295a72A";
  closeOutcomesStore();
  closeHistoryStore();

  const offer = makeBonus({
    id: "pnc-checking-400",
    bank_or_issuer: "PNC",
    product_name: "Virtual Wallet",
    bonus_amount_usd: 400,
    direct_deposit_required: true,
    requirements: ["Receive qualifying direct deposits of $5,000 within 60 days of account opening"],
  });
  await setupDb([offer]);
  recordTermsSnapshot([offer]);

  const server: http.Server = createAppServer();
  await new Promise<void>((resolve) => server.listen(0, "localhost", () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://localhost:${addr.port}`;

  try {
    // 1. Malformed input on /api/x402/verify returns 400 BEFORE 402 payment challenge
    const badVerify = await fetch(`${base}/api/x402/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ offer_id: "pnc-checking-400", opened_date: "not-a-date" }),
    });
    assert.equal(badVerify.status, 400);

    // 2. Valid unpaid request on /api/x402/verify returns 402 with canonical PAYMENT-REQUIRED header
    const challenge = await fetch(`${base}/api/x402/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ offer_id: "pnc-checking-400", opened_date: "2026-12-01" }),
    });
    assert.equal(challenge.status, 402);
    assert.ok(challenge.headers.get("payment-required"));

    // 3. POST /api/outcomes records observation, GET /api/outcomes/:id & GET /api/graph/summary return live stats
    const postRes = await fetch(`${base}/api/outcomes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        offer_id: "pnc-checking-400",
        outcome_type: "bonus_received",
        days_to_payout: 48,
        actual_bonus_usd: 400,
        evidence_tier: "timestamped_fact",
      }),
    });
    assert.equal(postRes.status, 201);
    const postJson = (await postRes.json()) as { status: string; credit_awarded_units: number };
    assert.equal(postJson.status, "recorded");
    assert.equal(postJson.credit_awarded_units, 3);

    const getRes = await fetch(`${base}/api/outcomes/pnc-checking-400`);
    assert.equal(getRes.status, 200);
    const statsJson = (await getRes.json()) as { total_observations: number; median_days_to_payout: number };
    assert.equal(statsJson.total_observations, 1);
    assert.equal(statsJson.median_days_to_payout, 48);

    const graphRes = await fetch(`${base}/api/graph/summary`);
    assert.equal(graphRes.status, 200);
    const graphJson = (await graphRes.json()) as { nodes: { observed_outcomes_total: number } };
    assert.equal(graphJson.nodes.observed_outcomes_total, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeOutcomesStore();
    closeHistoryStore();
    delete process.env.OUTCOMES_DB_PATH;
    delete process.env.HISTORY_DB_PATH;
    delete process.env.X402_PAY_TO;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
