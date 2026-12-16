#!/usr/bin/env node
/**
 * Benefits City — 100-Case Autonomous Financial Intelligence Benchmark.
 *
 * Evaluates 100 realistic US personal banking & credit card eligibility scenarios against
 * the shipped offer catalog, comparing:
 *   1. Benefits City Deterministic Engine (v2026-12-eligibility-v1)
 *   2. Legacy Naive Baseline (pre-fix 465256d heuristic that treated 0/omitted spend as fit)
 *
 * Outputs measured accuracy, material false-positive rate, issuer-evidence backing,
 * and deterministic execution latency (p50/p95 ms), and writes data/benchmark-latest.json
 * when invoked directly (`npm run benchmark`).
 */
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluateEligibility, type EligibilityInputRaw } from "./eligibility.js";
import { listAll } from "./db.js";
import { syncSeed } from "./seed.js";
import type { Bonus } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

export interface BenchmarkCase {
  id: string;
  category:
    | "zero_spend_trap"
    | "payroll_vs_cash"
    | "overlapping_cash_holds"
    | "state_business_prior"
    | "freshness_and_deadlines";
  input: EligibilityInputRaw;
  assertNoCardsWhenZeroSpend?: boolean;
  assertNoDDWhenFalse?: boolean;
  assertNoBusinessWhenFalse?: boolean;
  assertPeakCashWithinAvailable?: boolean;
  assertIssuerConfirmedOnly?: boolean;
  assertNeedsInfoWhenOmitted?: boolean;
  assertNoExistingBankMatch?: string;
}

/** Legacy naive planner approximation (reproducing pre-fix 465256d false-positive behavior). */
function runLegacyNaiveBaseline(input: EligibilityInputRaw, offers: Bonus[]): Bonus[] {
  const cash = typeof input.available_cash_usd === "number" ? input.available_cash_usd : 10000;
  const hasDD = input.has_direct_deposit !== false;
  const hasBiz = input.has_business === true;
  const state = typeof input.state === "string" ? input.state.toUpperCase() : undefined;

  return offers
    .filter((b) => b.status !== "expired" && b.bonus_amount_usd > 0)
    .filter((b) => hasBiz || !/\bbusiness\b/i.test(b.product_name))
    .filter((b) => hasDD || !b.direct_deposit_required)
    .filter((b) => !state || b.states_available === "nationwide" || (Array.isArray(b.states_available) && b.states_available.includes(state)))
    .filter((b) => b.bonus_type === "credit_card" || (b.min_deposit_usd ?? 0) <= cash)
    // Legacy bug: silently accepted credit cards even when monthly_spend_usd === 0 or omitted,
    // ignored verification tier, ignored prior-customer conflicts, and ignored cash hold overlaps.
    .sort((a, b) => b.bonus_amount_usd - a.bonus_amount_usd)
    .slice(0, 5);
}

export function build100BenchmarkCases(): BenchmarkCase[] {
  const cases: BenchmarkCase[] = [];
  const states = ["GA", "TX", "CA", "NY", "FL", "IL", "OH", "WA", "NC", "PA", "CO", "AZ", "VA", "MA", "MI"];

  // 1. 25 zero-spend / low-cash trap cases
  for (let i = 0; i < 25; i++) {
    const state = states[i % states.length];
    const cash = [0, 500, 1000, 1500, 2500][i % 5];
    cases.push({
      id: `zero-spend-${String(i + 1).padStart(2, "0")}`,
      category: "zero_spend_trap",
      input: {
        scope: i % 2 === 0 ? "all" : "personal_bank_savings",
        state,
        available_cash_usd: cash,
        monthly_spend_usd: 0,
        has_direct_deposit: false,
        has_business: false,
      },
      assertNoCardsWhenZeroSpend: true,
      assertNoDDWhenFalse: true,
      assertNoBusinessWhenFalse: true,
      assertPeakCashWithinAvailable: true,
      assertIssuerConfirmedOnly: true,
    });
  }

  // 2. 25 payroll vs cash-on-hand distinction cases
  for (let i = 0; i < 25; i++) {
    const state = states[(i + 3) % states.length];
    const cash = [500, 2000, 5000, 15000, 50000][i % 5];
    const hasDD = i % 5 !== 0;
    const payroll = hasDD ? [400, 1000, 2000, 3500, 6000][i % 5] : 0;
    cases.push({
      id: `payroll-cash-${String(i + 1).padStart(2, "0")}`,
      category: "payroll_vs_cash",
      input: {
        scope: "personal_bank_savings",
        state,
        available_cash_usd: cash,
        has_direct_deposit: hasDD,
        ...(hasDD ? { monthly_direct_deposit_usd: payroll } : {}),
        has_business: false,
      },
      assertNoDDWhenFalse: !hasDD,
      assertNoBusinessWhenFalse: true,
      assertPeakCashWithinAvailable: true,
      assertIssuerConfirmedOnly: true,
    });
  }

  // 3. 20 overlapping cash-hold & sequential reuse cases
  for (let i = 0; i < 20; i++) {
    const state = states[(i + 5) % states.length];
    const cash = [5000, 10000, 15000, 25000][i % 4];
    cases.push({
      id: `cash-hold-${String(i + 1).padStart(2, "0")}`,
      category: "overlapping_cash_holds",
      input: {
        scope: "personal_bank_savings",
        state,
        available_cash_usd: cash,
        has_direct_deposit: false,
        has_business: false,
        allow_sequential_reuse: i % 2 === 1,
        horizon_days: i % 2 === 1 ? 180 : 90,
        max_offers: 5,
      },
      assertNoDDWhenFalse: true,
      assertNoBusinessWhenFalse: true,
      assertPeakCashWithinAvailable: true,
      assertIssuerConfirmedOnly: true,
    });
  }

  // 4. 15 state, business, and prior-customer exclusion cases
  const banks = ["Chase", "Wells Fargo", "Truist", "BMO", "Capital One", "Citi", "SoFi", "PNC"];
  for (let i = 0; i < 15; i++) {
    const existingBank = banks[i % banks.length];
    cases.push({
      id: `exclusion-${String(i + 1).padStart(2, "0")}`,
      category: "state_business_prior",
      input: {
        scope: "personal_bank_savings",
        state: states[i % states.length],
        available_cash_usd: 10000,
        has_direct_deposit: true,
        monthly_direct_deposit_usd: 3000,
        has_business: false,
        existing_banks: [existingBank],
      },
      assertNoBusinessWhenFalse: true,
      assertPeakCashWithinAvailable: true,
      assertIssuerConfirmedOnly: true,
      assertNoExistingBankMatch: existingBank,
    });
  }

  // 5. 15 omitted-input & freshness/evidence discipline cases
  for (let i = 0; i < 15; i++) {
    const omitted = i < 8;
    cases.push({
      id: `freshness-omitted-${String(i + 1).padStart(2, "0")}`,
      category: "freshness_and_deadlines",
      input: omitted
        ? { scope: "personal_bank_savings" }
        : {
            scope: "personal_bank_savings",
            state: states[i % states.length],
            available_cash_usd: 25000,
            has_direct_deposit: true,
            monthly_direct_deposit_usd: 5000,
            has_business: false,
          },
      assertNeedsInfoWhenOmitted: omitted,
      assertIssuerConfirmedOnly: true,
      assertPeakCashWithinAvailable: !omitted,
    });
  }

  return cases;
}

export function runBenchmark(opts: { offers?: Bonus[]; now?: Date } = {}) {
  const offers = opts.offers ?? listAll();
  const now = opts.now ?? new Date("2026-12-16T15:00:00Z");
  const cases = build100BenchmarkCases();

  let bcPassed = 0;
  let bcFalsePositives = 0;
  let bcEvidenceBacked = 0;
  let bcTotalSelected = 0;
  const latenciesMs: number[] = [];

  let legacyFalsePositives = 0;
  let legacyUnverifiedRecs = 0;

  for (const c of cases) {
    const t0 = performance.now();
    const res = evaluateEligibility(c.input, { offers, now });
    latenciesMs.push(performance.now() - t0);

    let caseOk = true;
    for (const sel of res.selected_plan) {
      bcTotalSelected++;
      if (sel.evidence.verification_tier === "issuer_confirmed" && sel.evidence.source_url) {
        bcEvidenceBacked++;
      } else if (c.assertIssuerConfirmedOnly) {
        bcFalsePositives++;
        caseOk = false;
      }
      if (c.assertNoCardsWhenZeroSpend && sel.bonus_type === "credit_card") {
        bcFalsePositives++;
        caseOk = false;
      }
      if (c.assertNoBusinessWhenFalse && /\bbusiness\b/i.test(sel.product_name)) {
        bcFalsePositives++;
        caseOk = false;
      }
      if (c.assertNoDDWhenFalse) {
        const raw = offers.find((o) => o.id === sel.id);
        if (raw?.direct_deposit_required) {
          bcFalsePositives++;
          caseOk = false;
        }
      }
      if (c.assertNoExistingBankMatch) {
        const raw = offers.find((o) => o.id === sel.id);
        if (
          raw?.eligibility?.new_to_bank &&
          sel.bank_or_issuer.toLowerCase().includes(c.assertNoExistingBankMatch.toLowerCase())
        ) {
          bcFalsePositives++;
          caseOk = false;
        }
      }
    }

    if (
      c.assertPeakCashWithinAvailable &&
      typeof c.input.available_cash_usd === "number" &&
      res.summary.total_cash_allocated_peak_usd > c.input.available_cash_usd
    ) {
      bcFalsePositives++;
      caseOk = false;
    }

    if (c.assertNeedsInfoWhenOmitted) {
      if (res.missing_input_questions.length === 0) {
        bcFalsePositives++;
        caseOk = false;
      }
      for (const sel of res.selected_plan) {
        const raw = offers.find((o) => o.id === sel.id);
        const requiresCash = (raw?.min_deposit_usd ?? 0) > 0;
        const requiresDD = raw?.direct_deposit_required === true;
        const stateRestricted = raw?.states_available !== "nationwide";
        if (requiresCash || requiresDD || stateRestricted) {
          bcFalsePositives++;
          caseOk = false;
        }
      }
    }

    if (caseOk) bcPassed++;

    // Legacy baseline check
    const legacy = runLegacyNaiveBaseline(c.input, offers);
    for (const l of legacy) {
      if (c.assertNoCardsWhenZeroSpend && l.bonus_type === "credit_card") legacyFalsePositives++;
      if (l.verification?.method !== "issuer_page") legacyUnverifiedRecs++;
    }
  }

  latenciesMs.sort((a, b) => a - b);
  const p50 = latenciesMs[Math.floor(latenciesMs.length * 0.5)] ?? 0;
  const p95 = latenciesMs[Math.floor(latenciesMs.length * 0.95)] ?? 0;

  return {
    benchmark_version: "2026-12-benchmark-v1",
    generated_at: now.toISOString(),
    catalog_offers_evaluated: offers.length,
    total_cases: cases.length,
    benefits_city_engine: {
      cases_passed: bcPassed,
      pass_rate_pct: Math.round((bcPassed / cases.length) * 1000) / 10,
      material_false_positives: bcFalsePositives,
      total_actionable_recommendations: bcTotalSelected,
      issuer_evidence_backed_pct:
        bcTotalSelected > 0 ? Math.round((bcEvidenceBacked / bcTotalSelected) * 1000) / 10 : 100,
      p50_latency_ms: Math.round(p50 * 100) / 100,
      p95_latency_ms: Math.round(p95 * 100) / 100,
    },
    legacy_naive_baseline: {
      material_false_positives_on_zero_spend: legacyFalsePositives,
      unverified_or_secondary_recommendations: legacyUnverifiedRecs,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  syncSeed(path.join(ROOT, "seed-data"));
  const result = runBenchmark();
  const outPath = path.join(ROOT, "data", "benchmark-latest.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
}
