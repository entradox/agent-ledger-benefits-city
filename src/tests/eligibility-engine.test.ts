import test from "node:test";
import assert from "node:assert/strict";
import { makeBonus } from "./helpers.js";
import {
  ELIGIBILITY_CONTRACT_VERSION,
  EligibilityValidationError,
  evaluateEligibility,
  runSampleEligibilityCheck,
  validateEligibilityInput,
} from "../eligibility.js";
import type { Bonus } from "../types.js";

const CLOCK = new Date("2026-12-15T18:00:00Z"); // 2026-12-15 13:00 ET
const U = "https://aiagentscity.com/benefits";

function issuerOffer(overrides: Partial<Bonus> = {}): Bonus {
  return makeBonus({
    bonus_type: "bank_account",
    last_verified_date: "2026-12-14",
    verification: {
      method: "issuer_page",
      verified_at: "2026-12-14",
      sources: [`${U}/bonuses/sample`],
    },
    source_url: `${U}/bonuses/sample`,
    application_url: `${U}/bonuses/sample`,
    expiry_date: "2027-01-31",
    states_available: "nationwide",
    ...overrides,
  });
}

test("explicit 0 and false are hard constraints; zero spend excludes positive-spend cards", () => {
  const card = issuerOffer({
    id: "card-spend-12k",
    bank_or_issuer: "BigCard",
    product_name: "BigCard Platinum",
    bonus_type: "credit_card",
    bonus_amount_usd: 2000,
    annual_fee_usd: 695,
    requirements: ["Spend $12,000 in 6 months"],
  });
  const res = evaluateEligibility(
    {
      scope: "all",
      state: "GA",
      available_cash_usd: 1000,
      monthly_spend_usd: 0,
      has_direct_deposit: false,
      has_business: false,
    },
    { offers: [card], now: CLOCK },
  );
  assert.equal(res.selected_count, 0);
  assert.equal(res.does_not_fit.length, 1);
  assert.ok(res.does_not_fit[0].reason_codes.includes("INSUFFICIENT_CARD_SPEND"));
});

test("omitted inputs return needs_information and missing_input_questions instead of assuming unlimited", () => {
  const bank = issuerOffer({
    id: "regional-dd-bank",
    bank_or_issuer: "Regional Bank",
    product_name: "Regional Checking",
    bonus_amount_usd: 400,
    min_deposit_usd: 1500,
    direct_deposit_required: true,
    states_available: ["GA", "FL"],
    requirements: ["Open checking, deposit $1,500, and receive $2,000 direct deposit within 90 days"],
  });
  const res = evaluateEligibility({}, { offers: [bank], now: CLOCK });
  assert.equal(res.selected_count, 0);
  assert.equal(res.fits_stated_constraints.length, 0);
  assert.equal(res.needs_information.length, 1);
  assert.ok(res.missing_input_questions.length >= 2);
});

test("explicit has_direct_deposit=false excludes DD-required offers", () => {
  const ddOffer = issuerOffer({
    id: "dd-only",
    bank_or_issuer: "DD Bank",
    product_name: "DD Checking",
    bonus_amount_usd: 350,
    direct_deposit_required: true,
    requirements: ["Receive $1,000 qualifying direct deposit within 90 days"],
  });
  const res = evaluateEligibility(
    { state: "GA", available_cash_usd: 5000, has_direct_deposit: false, has_business: false },
    { offers: [ddOffer], now: CLOCK },
  );
  assert.equal(res.selected_count, 0);
  assert.equal(res.does_not_fit.length, 1);
  assert.ok(res.does_not_fit[0].reason_codes.includes("DIRECT_DEPOSIT_REQUIRED"));
});

test("insufficient qualifying payroll is distinct from cash on hand", () => {
  const highPayroll = issuerOffer({
    id: "high-payroll",
    bank_or_issuer: "Payroll Bank",
    product_name: "Executive Checking",
    bonus_amount_usd: 500,
    min_deposit_usd: 100,
    direct_deposit_required: true,
    requirements: ["Receive $5,000 in qualifying direct deposits within 60 days"],
  });
  const res = evaluateEligibility(
    {
      state: "GA",
      available_cash_usd: 50000,
      has_direct_deposit: true,
      monthly_direct_deposit_usd: 1000,
      has_business: false,
    },
    { offers: [highPayroll], now: CLOCK },
  );
  assert.equal(res.selected_count, 0);
  assert.equal(res.does_not_fit.length, 1);
  assert.ok(res.does_not_fit[0].reason_codes.includes("INSUFFICIENT_PAYROLL_FLOW"));
});

test("secondary-source, unverified, and stale offers go to needs_review, never fits_stated_constraints", () => {
  const secondary = issuerOffer({
    id: "secondary-offer",
    verification: { method: "aggregator_consensus", verified_at: "2026-12-14", sources: [`${U}/bonuses/secondary`] },
  });
  const unverified = issuerOffer({ id: "unverified-offer", verification: null });
  const stale = issuerOffer({
    id: "stale-offer",
    last_verified_date: "2026-09-20",
    verification: { method: "issuer_page", verified_at: "2026-09-20", sources: [`${U}/bonuses/stale`] },
  });
  const res = evaluateEligibility(
    { state: "GA", available_cash_usd: 10000, has_direct_deposit: true, monthly_direct_deposit_usd: 5000, has_business: false },
    { offers: [secondary, unverified, stale], now: CLOCK, freshnessMaxAgeDays: 30 },
  );
  assert.equal(res.fits_stated_constraints.length, 0);
  assert.equal(res.selected_count, 0);
  assert.equal(res.needs_review.length, 3);
  const byId = new Map(res.needs_review.map((o) => [o.id, o]));
  assert.equal(byId.get("secondary-offer")?.evidence.verification_tier, "secondary_source");
  assert.equal(byId.get("unverified-offer")?.evidence.verification_tier, "unverified");
  assert.ok(byId.get("stale-offer")?.reason_codes.includes("STALE_VERIFICATION"));
});

test("personal vs business, state mismatch, and issuer/prior-customer conflicts", () => {
  const biz = issuerOffer({ id: "biz-chk", product_name: "Premier Business Checking", bonus_amount_usd: 750 });
  const wrongState = issuerOffer({ id: "tx-only", states_available: ["TX"], bonus_amount_usd: 400 });
  const existingBank = issuerOffer({
    id: "chase-chk",
    bank_or_issuer: "Chase",
    product_name: "Total Checking",
    bonus_amount_usd: 300,
    eligibility: { new_to_bank: true, once_per_lifetime: false, cooldown_months: null, issuer_rules: [] },
  });
  const res = evaluateEligibility(
    {
      scope: "all",
      state: "GA",
      available_cash_usd: 10000,
      has_direct_deposit: true,
      monthly_direct_deposit_usd: 3000,
      has_business: false,
      existing_banks: ["Chase"],
    },
    { offers: [biz, wrongState, existingBank], now: CLOCK },
  );
  assert.equal(res.selected_count, 0);
  const byId = new Map(res.does_not_fit.map((o) => [o.id, o]));
  assert.ok(byId.get("biz-chk")?.reason_codes.includes("BUSINESS_ELIGIBILITY_REQUIRED"));
  assert.ok(byId.get("tx-only")?.reason_codes.includes("STATE_MISMATCH"));
  assert.ok(byId.get("chase-chk")?.reason_codes.includes("PRIOR_CUSTOMER_CONFLICT"));
});

test("overlapping cash holds are never double-allocated; sequential reuse allowed after release date", () => {
  const bank1 = issuerOffer({
    id: "hold-bank-1",
    bank_or_issuer: "Bank One",
    product_name: "Savings One",
    bonus_type: "savings",
    bonus_amount_usd: 500,
    min_deposit_usd: 10000,
    direct_deposit_required: false,
    expiry_date: "2027-06-30",
    requirements: ["Deposit $10,000 new money and hold for 90 days"],
  });
  const bank2 = issuerOffer({
    id: "hold-bank-2",
    bank_or_issuer: "Bank Two",
    product_name: "Savings Two",
    bonus_type: "savings",
    bonus_amount_usd: 400,
    min_deposit_usd: 10000,
    direct_deposit_required: false,
    expiry_date: "2026-12-31",
    requirements: ["Deposit $10,000 new money and hold for 90 days"],
  });
  const bank3 = issuerOffer({
    id: "hold-bank-3",
    bank_or_issuer: "Bank Three",
    product_name: "Savings Three",
    bonus_type: "savings",
    bonus_amount_usd: 350,
    min_deposit_usd: 10000,
    direct_deposit_required: false,
    expiry_date: "2027-06-30",
    requirements: ["Deposit $10,000 new money and hold for 90 days"],
  });

  const res = evaluateEligibility(
    {
      state: "GA",
      available_cash_usd: 10000,
      has_direct_deposit: false,
      has_business: false,
      allow_sequential_reuse: true,
      horizon_days: 180,
      max_offers: 5,
    },
    { offers: [bank1, bank2, bank3], now: CLOCK },
  );
  assert.ok(res.summary.total_cash_allocated_peak_usd <= 10000);
  const selectedIds = res.selected_plan.map((o) => o.id);
  assert.ok(selectedIds.includes("hold-bank-1"));
  assert.ok(!selectedIds.includes("hold-bank-2"));
  assert.ok(selectedIds.includes("hold-bank-3"), "expected sequential reuse after bank1 release date");
  const o1 = res.selected_plan.find((o) => o.id === "hold-bank-1")!;
  const o3 = res.selected_plan.find((o) => o.id === "hold-bank-3")!;
  assert.ok(o1.deadlines.estimated_release_date && o3.deadlines.scheduled_start_date);
  assert.ok(o3.deadlines.scheduled_start_date! >= o1.deadlines.estimated_release_date!);
});

test("fee waivers, tiered payouts, and US Eastern date boundaries", () => {
  const tiered = issuerOffer({
    id: "tiered-savings",
    bank_or_issuer: "Tier Bank",
    product_name: "Tiered Checking",
    bonus_amount_usd: 200,
    bonus_max_usd: 600,
    min_deposit_usd: 1000,
    direct_deposit_required: false,
    expiry_date: "2026-12-15",
    requirements: [
      "Deposit $1,000 for $200 bonus or $25,000 for $600 bonus and hold 60 days",
      "$15 monthly fee waived with $1,500 daily balance",
    ],
  });

  const beforeMidnightET = new Date("2026-12-16T04:30:00Z");
  const activeRes = evaluateEligibility(
    { state: "GA", available_cash_usd: 2000, has_direct_deposit: false, has_business: false },
    { offers: [tiered], now: beforeMidnightET },
  );
  assert.equal(activeRes.as_of_date_et, "2026-12-15");
  assert.equal(activeRes.fits_stated_constraints.length, 1);
  assert.equal(activeRes.fits_stated_constraints[0].financials.achievable_bonus_usd, 200);
  assert.ok(activeRes.fits_stated_constraints[0].financials.conditional_or_unknown_costs.length > 0);
  assert.ok(activeRes.ranking_method.toLowerCase().includes("greedy"));

  const afterMidnightET = new Date("2026-12-16T05:05:00Z");
  const expiredRes = evaluateEligibility(
    { state: "GA", available_cash_usd: 2000, has_direct_deposit: false, has_business: false },
    { offers: [tiered], now: afterMidnightET },
  );
  assert.equal(expiredRes.as_of_date_et, "2026-12-16");
  assert.equal(expiredRes.selected_count, 0);
  assert.equal(expiredRes.summary.expired_excluded_count, 1);
});

test("typed validation errors reject negative, malformed, and unsupported inputs", () => {
  assert.throws(() => validateEligibilityInput({ available_cash_usd: -1 }), EligibilityValidationError);
  assert.throws(() => validateEligibilityInput({ monthly_spend_usd: -50 }), EligibilityValidationError);
  assert.throws(() => validateEligibilityInput({ state: "ZZ" }), EligibilityValidationError);
  assert.throws(() => validateEligibilityInput({ scope: "crypto_margin" as any }), EligibilityValidationError);
  assert.throws(() => validateEligibilityInput({ has_direct_deposit: "yes" as any }), EligibilityValidationError);
});

test("runSampleEligibilityCheck returns fitting and non-fitting issuer-cited offers", () => {
  const sample = runSampleEligibilityCheck();
  assert.equal(sample.sample, true);
  assert.equal(sample.contract_version, ELIGIBILITY_CONTRACT_VERSION);
  assert.ok(sample.fitting_example, "expected a fitting example in sample check");
  assert.ok(sample.non_fitting_example, "expected a non-fitting example in sample check");
  assert.ok(sample.fitting_example!.evidence.source_url);
  assert.ok(sample.non_fitting_example!.reason_codes.length > 0);
});
