/**
 * Benefits City — Coverage Score & Daily Diff Pipeline (Dry-Run).
 *
 * Publishes live coverage score on the agent contract (/api/coverage) and runs a
 * deterministic diff against the Dec 15, 2026 competitor audit benchmark.
 *
 * Non-negotiable pipeline rule:
 *   Competitor diffs create verification tasks; NEVER auto-publish unverified scraped data.
 *   Every published record must carry issuer-page or two-tracker consensus confirmation.
 */
import { listAll } from "./db.js";
import type { Bonus } from "./types.js";

export interface CoverageSource {
  id: string;
  name: string;
  cadence: "daily" | "weekly";
  scope: string;
  url: string;
}

export const COVERAGE_SOURCES: CoverageSource[] = [
  {
    id: "doctor-of-credit",
    name: "Doctor of Credit (Deal Calendar, Best Bank & Card Lists)",
    cadence: "daily",
    scope: "bank_account, savings, credit_card, regional",
    url: "https://www.doctorofcredit.com/best-bank-account-bonuses/",
  },
  {
    id: "hustler-money-blog",
    name: "Hustler Money Blog (Best Bank Promotions & Brokerage Archive)",
    cadence: "daily",
    scope: "bank_account, savings, brokerage, state_cu_tail",
    url: "https://www.hustlermoneyblog.com/best-bank-promotions/",
  },
  {
    id: "bonusfolio",
    name: "Bonusfolio (Monthly Bank & Best Brokerage Guides)",
    cadence: "daily",
    scope: "bank_account, savings, brokerage",
    url: "https://bonusfolio.com/guides/bank-bonuses-december-2026",
  },
  {
    id: "yieldfinder",
    name: "YieldFinder (Bank Bonuses Net-Value Table)",
    cadence: "daily",
    scope: "bank_account, savings",
    url: "https://yieldfinder.app/bank_bonuses",
  },
  {
    id: "top-30-issuers",
    name: "Top 30 US Issuer Pages (Chase, Amex, Citi, Capital One, Wells Fargo, BofA, U.S. Bank, SoFi, Barclays, HSBC, Huntington, PNC, Truist, TD, Citizens, Robinhood, Kraken, Coinbase, Gemini, E*TRADE, Schwab, Webull, Moomoo, TradeStation, Public, Acorns, Chime, Navy Federal, Discover, Synchrony, Marcus)",
    cadence: "daily",
    scope: "issuer_page primary verification",
    url: "https://aiagentscity.com/benefits/banks",
  },
  {
    id: "nerdwallet-tpg",
    name: "NerdWallet & The Points Guy (Weekly Backstop)",
    cadence: "weekly",
    scope: "bank_account, credit_card",
    url: "https://www.nerdwallet.com/best/banking/best-bank-bonuses-and-promotions",
  },
];

export const COMPETITOR_UNION_NATIONWIDE_200_PLUS = {
  bank_savings: 45,
  credit_cards: 70,
  brokerage: 30,
  crypto: 5,
  total: 150,
} as const;

export function stateCuTailEnabled(): boolean {
  return (process.env.COVERAGE_STATE_CU_TAIL ?? "0").trim() === "1";
}

function ageDays(isoDate: string | null, now: Date): number | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const ms = now.getTime() - Date.parse(`${isoDate}T00:00:00Z`);
  return Math.max(0, Math.floor(ms / 86_400_000));
}

function median(nums: number[]): number | null {
  if (!nums.length) return null;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
}

export interface CoverageScoreReport {
  generated_at: string;
  declared_scope: "nationwide >= $200" | "all_us_including_state_cu_tail";
  state_cu_tail_enabled: boolean;
  offers_tracked: {
    total: number;
    bank_account: number;
    savings: number;
    credit_card: number;
    brokerage: number;
    crypto: number;
    nationwide_200_plus: number;
  };
  competitor_union_estimate: {
    bank_savings: number;
    credit_cards: number;
    brokerage: number;
    crypto: number;
    total: number;
    basis: string;
  };
  estimated_coverage_pct: {
    overall_nationwide_200_plus: number;
    bank_savings: number;
    credit_cards: number;
    brokerage: number;
    crypto: number;
  };
  verification_health: {
    issuer_confirmed_count: number;
    secondary_source_count: number;
    unverified_count: number;
    median_verification_age_days: number | null;
    stale_over_30d_count: number;
    last_sweep_date: string | null;
  };
}

export function coverageScore(now: Date = new Date(), offersInput?: Bonus[]): CoverageScoreReport {
  const offers = (offersInput ?? listAll()).filter((b) => b.status !== "expired");
  const tailOn = stateCuTailEnabled();

  const bank = offers.filter((b) => b.bonus_type === "bank_account").length;
  const savings = offers.filter((b) => b.bonus_type === "savings").length;
  const cards = offers.filter((b) => b.bonus_type === "credit_card").length;
  const brokerage = offers.filter((b) => b.bonus_type === "brokerage").length;
  const crypto = 0;

  const isNationwide200 = (b: Bonus) =>
    b.bonus_amount_usd >= 200 &&
    (b.states_available === "nationwide" ||
      (Array.isArray(b.states_available) && b.states_available.length >= 25));

  const nwBankSavings = offers.filter(
    (b) => (b.bonus_type === "bank_account" || b.bonus_type === "savings") && isNationwide200(b),
  ).length;
  const nwCards = offers.filter((b) => b.bonus_type === "credit_card" && isNationwide200(b)).length;
  const nwBrokerage = offers.filter((b) => b.bonus_type === "brokerage" && isNationwide200(b)).length;
  const nwTotal = nwBankSavings + nwCards + nwBrokerage + crypto;

  const pct = (num: number, den: number) => Math.min(100, Math.round((num / Math.max(1, den)) * 1000) / 10);

  let issuerConfirmed = 0;
  let secondarySource = 0;
  let unverified = 0;
  const ages: number[] = [];
  let staleOver30d = 0;
  let lastSweep: string | null = null;

  for (const b of offers) {
    if (b.verification?.method === "issuer_page") issuerConfirmed++;
    else if (b.verification?.method === "aggregator_consensus") secondarySource++;
    else unverified++;

    if (b.last_verified_date) {
      if (!lastSweep || b.last_verified_date > lastSweep) lastSweep = b.last_verified_date;
      const a = ageDays(b.last_verified_date, now);
      if (a != null) {
        ages.push(a);
        if (a > 30) staleOver30d++;
      }
    } else {
      staleOver30d++;
    }
  }

  return {
    generated_at: now.toISOString(),
    declared_scope: tailOn ? "all_us_including_state_cu_tail" : "nationwide >= $200",
    state_cu_tail_enabled: tailOn,
    offers_tracked: {
      total: offers.length,
      bank_account: bank,
      savings,
      credit_card: cards,
      brokerage,
      crypto,
      nationwide_200_plus: nwTotal,
    },
    competitor_union_estimate: {
      ...COMPETITOR_UNION_NATIONWIDE_200_PLUS,
      basis: "Dec 15, 2026 audit union across Doctor of Credit, Hustler Money Blog, Bonusfolio, YieldFinder, and crypto trackers",
    },
    estimated_coverage_pct: {
      overall_nationwide_200_plus: pct(nwTotal, COMPETITOR_UNION_NATIONWIDE_200_PLUS.total),
      bank_savings: pct(nwBankSavings, COMPETITOR_UNION_NATIONWIDE_200_PLUS.bank_savings),
      credit_cards: pct(nwCards, COMPETITOR_UNION_NATIONWIDE_200_PLUS.credit_cards),
      brokerage: pct(nwBrokerage, COMPETITOR_UNION_NATIONWIDE_200_PLUS.brokerage),
      crypto: pct(crypto, COMPETITOR_UNION_NATIONWIDE_200_PLUS.crypto),
    },
    verification_health: {
      issuer_confirmed_count: issuerConfirmed,
      secondary_source_count: secondarySource,
      unverified_count: unverified,
      median_verification_age_days: median(ages),
      stale_over_30d_count: staleOver30d,
      last_sweep_date: lastSweep,
    },
  };
}

export interface VerificationTask {
  task_id: string;
  kind: "missing_offer" | "term_mismatch" | "stale_verification";
  priority: "P0" | "P1";
  offer_id: string | null;
  issuer: string;
  product: string;
  category: string;
  competitor_source: string;
  detail: string;
  required_confirmation: "issuer_page_or_two_trackers";
  auto_publish_allowed: false;
}

interface AuditMissingSpec {
  id: string;
  issuer: string;
  product: string;
  category: string;
  bonus: string;
  source: string;
  matchRegex: RegExp;
  minAmount?: number;
}

const AUDIT_MISSING_OFFERS: AuditMissingSpec[] = [
  { id: "citi-regular-checking-wealth-4000", issuer: "Citi", product: "Regular Checking Wealth Tiers ($500–$4,000)", category: "bank_account", bonus: "up to $4,000", source: "bonusfolio", matchRegex: /citi.*(wealth|4000|citigold)/i },
  { id: "wells-fargo-premier-2500", issuer: "Wells Fargo", product: "Premier Checking ($2,500 variant)", category: "bank_account", bonus: "$2,500", source: "bonusfolio", matchRegex: /wells fargo.*premier/i, minAmount: 2500 },
  { id: "commerce-bank-free-checking-1000", issuer: "Commerce Bank", product: "Free Checking (MO/KS/IL/OK/CO)", category: "bank_account", bonus: "$1,000", source: "yieldfinder", matchRegex: /commerce bank/i },
  { id: "navy-federal-new-member-400", issuer: "Navy Federal CU", product: "New Member Checking", category: "bank_account", bonus: "$400", source: "bonusfolio, doctorofcredit", matchRegex: /navy federal/i },
  { id: "chime-checking-350", issuer: "Chime", product: "Checking", category: "bank_account", bonus: "$350", source: "yieldfinder", matchRegex: /\bchime\b/i },
  { id: "amex-personal-checking-300", issuer: "American Express", product: "Personal Checking (DD)", category: "bank_account", bonus: "$300", source: "yieldfinder", matchRegex: /american express.*checking/i },
  { id: "chase-sapphire-reserve-business-200k", issuer: "Chase", product: "Sapphire Reserve for Business (200k pts)", category: "credit_card", bonus: "200,000 pts", source: "doctorofcredit", matchRegex: /sapphire reserve.*business/i },
  { id: "amex-marriott-bonvoy-brilliant-150k-nll", issuer: "American Express", product: "Marriott Bonvoy Brilliant (150k NLL)", category: "credit_card", bonus: "150,000 pts + $250", source: "doctorofcredit", matchRegex: /marriott.*brilliant/i, minAmount: 1500 },
  { id: "barclays-wyndham-earner-premier-120k", issuer: "Barclays", product: "Wyndham Earner Premier (up to 120k)", category: "credit_card", bonus: "up to 120,000 pts", source: "doctorofcredit", matchRegex: /wyndham.*premier/i },
  { id: "capital-one-spark-cash-select-750", issuer: "Capital One", product: "Spark Cash Select (Business)", category: "credit_card", bonus: "$750", source: "doctorofcredit", matchRegex: /spark cash select/i },
  { id: "citi-personal-wealth-5000", issuer: "Citi", product: "Personal Wealth Management", category: "brokerage", bonus: "up to $5,000", source: "bonusfolio", matchRegex: /citi.*wealth/i },
  { id: "citi-self-invest-1000", issuer: "Citi", product: "Self Invest", category: "brokerage", bonus: "up to $1,000", source: "hustlermoneyblog", matchRegex: /citi.*self invest/i },
  { id: "coinbase-new-user-btc", issuer: "Coinbase", product: "New-User BTC Reward", category: "crypto", bonus: "$20 fixed / up to $2,000", source: "getbonusboard, investsignup", matchRegex: /\bcoinbase\b/i },
  { id: "kraken-referral-btc", issuer: "Kraken", product: "Partner/Referral BTC", category: "crypto", bonus: "up to $100–$300", source: "getbonusboard, investsignup", matchRegex: /\bkraken\b/i },
  { id: "gemini-referral-crypto", issuer: "Gemini", product: "Referral Crypto ($50 after $100 trades)", category: "crypto", bonus: "$50", source: "investsignup", matchRegex: /\bgemini\b.*crypto/i },
  { id: "river-btc-referral", issuer: "River", product: "BTC Referral", category: "crypto", bonus: "up to $100", source: "bestreferrallinks", matchRegex: /\briver\b.*btc/i },
];

interface AuditMismatchSpec {
  id: string;
  issuer: string;
  productMatch: RegExp;
  source: string;
  check: (b: Bonus) => string | null;
}

const AUDIT_MISMATCHES: AuditMismatchSpec[] = [
  {
    id: "mismatch-usbank-smartly-expiry",
    issuer: "U.S. Bank",
    productMatch: /smartly.*checking/i,
    source: "bonusfolio, yieldfinder, doctorofcredit",
    check: (b) =>
      b.expiry_date && b.expiry_date > "2026-12-30"
        ? `DB expiry ${b.expiry_date} differs from competitor consensus 2026-12-30`
        : null,
  },
  {
    id: "mismatch-bmo-smart-advantage-expiry",
    issuer: "BMO",
    productMatch: /smart advantage/i,
    source: "yieldfinder, bonusfolio",
    check: (b) =>
      b.expiry_date === "2026-12-15"
        ? `DB expiry 2026-12-15 differs from YieldFinder 2027-03-02 (confirm issuer page)`
        : null,
  },
  {
    id: "mismatch-chase-secure-banking-expiry",
    issuer: "Chase",
    productMatch: /secure banking/i,
    source: "hustlermoneyblog",
    check: (b) =>
      b.expiry_date === "2027-01-27"
        ? `DB expiry 2027-01-27 differs from Hustler 2027-04-14 (confirm issuer page)`
        : null,
  },
  {
    id: "mismatch-pnc-virtual-wallet-states",
    issuer: "PNC",
    productMatch: /virtual wallet/i,
    source: "bonusfolio",
    check: (b) =>
      Array.isArray(b.states_available) && b.states_available.length < 20
        ? `DB lists ${b.states_available.length} states vs Bonusfolio nationwide claim`
        : null,
  },
  {
    id: "mismatch-capone-savor-amount",
    issuer: "Capital One",
    productMatch: /\bsavor\b/i,
    source: "doctorofcredit",
    check: (b) =>
      b.bonus_amount_usd === 200 ? `DB lists $200 vs Doctor of Credit $250` : null,
  },
  {
    id: "mismatch-wf-active-cash-amount",
    issuer: "Wells Fargo",
    productMatch: /active cash/i,
    source: "doctorofcredit",
    check: (b) =>
      b.bonus_amount_usd === 100 ? `DB lists $100 vs Doctor of Credit $200` : null,
  },
  {
    id: "mismatch-chase-freedom-flex-amount",
    issuer: "Chase",
    productMatch: /freedom flex/i,
    source: "doctorofcredit",
    check: (b) =>
      b.bonus_amount_usd === 250 ? `DB lists $250 vs Doctor of Credit public $200` : null,
  },
  {
    id: "mismatch-chase-ink-amount",
    issuer: "Chase",
    productMatch: /ink business (cash|unlimited)/i,
    source: "doctorofcredit",
    check: (b) =>
      b.bonus_points === 75000 ? `DB lists 75,000 pts vs Doctor of Credit 100,000 pts / $8k` : null,
  },
  {
    id: "mismatch-amex-biz-plat-amount",
    issuer: "American Express",
    productMatch: /business platinum/i,
    source: "doctorofcredit",
    check: (b) =>
      b.bonus_points === 300000
        ? `DB lists 300,000 pts vs Doctor of Credit public 200,000 pts (250k–300k targeted)`
        : null,
  },
];

export interface CoverageDiffReport {
  generated_at: string;
  dry_run: true;
  auto_published: 0;
  declared_scope: string;
  state_cu_tail_enabled: boolean;
  sources: CoverageSource[];
  summary: {
    total_verification_tasks: number;
    missing_offers_count: number;
    term_mismatches_count: number;
    stale_verifications_count: number;
  };
  verification_tasks: VerificationTask[];
}

/**
 * Dry-run coverage diff comparing the live database against the competitor audit benchmark
 * and 30-day freshness threshold. Produces a verification task queue and NEVER auto-publishes.
 */
export function runCoverageDiffDryRun(now: Date = new Date(), offersInput?: Bonus[]): CoverageDiffReport {
  const offers = (offersInput ?? listAll()).filter((b) => b.status !== "expired");
  const tasks: VerificationTask[] = [];

  // 1. Missing nationwide offers from audit
  for (const spec of AUDIT_MISSING_OFFERS) {
    const found = offers.find(
      (b) =>
        spec.matchRegex.test(`${b.bank_or_issuer} ${b.product_name}`) &&
        (spec.minAmount == null || Math.max(b.bonus_amount_usd, b.bonus_max_usd ?? 0) >= spec.minAmount),
    );
    if (!found) {
      tasks.push({
        task_id: `missing:${spec.id}`,
        kind: "missing_offer",
        priority: "P1",
        offer_id: null,
        issuer: spec.issuer,
        product: spec.product,
        category: spec.category,
        competitor_source: spec.source,
        detail: `Competitor lists ${spec.bonus}; not present in Benefits City DB. Verify on issuer page (and check referral public-posting rules for crypto) before publishing.`,
        required_confirmation: "issuer_page_or_two_trackers",
        auto_publish_allowed: false,
      });
    }
  }

  // 2. Term mismatches on shared offers
  for (const m of AUDIT_MISMATCHES) {
    const matches = offers.filter((b) => m.productMatch.test(`${b.bank_or_issuer} ${b.product_name}`));
    for (const b of matches) {
      const diff = m.check(b);
      if (diff) {
        tasks.push({
          task_id: `${m.id}:${b.id}`,
          kind: "term_mismatch",
          priority: "P0",
          offer_id: b.id,
          issuer: b.bank_or_issuer,
          product: b.product_name,
          category: b.bonus_type,
          competitor_source: m.source,
          detail: diff,
          required_confirmation: "issuer_page_or_two_trackers",
          auto_publish_allowed: false,
        });
      }
    }
  }

  // 3. Stale verifications (> 30 days old)
  for (const b of offers) {
    const a = ageDays(b.last_verified_date, now);
    if (a == null || a > 30) {
      tasks.push({
        task_id: `stale:${b.id}`,
        kind: "stale_verification",
        priority: "P0",
        offer_id: b.id,
        issuer: b.bank_or_issuer,
        product: b.product_name,
        category: b.bonus_type,
        competitor_source: b.source_url ?? "issuer_page",
        detail: b.last_verified_date
          ? `Last verified ${b.last_verified_date} (${a} days old > 30-day freshness threshold).`
          : `Missing last_verified_date.`,
        required_confirmation: "issuer_page_or_two_trackers",
        auto_publish_allowed: false,
      });
    }
  }

  const tailOn = stateCuTailEnabled();
  return {
    generated_at: now.toISOString(),
    dry_run: true,
    auto_published: 0,
    declared_scope: tailOn ? "all_us_including_state_cu_tail" : "nationwide >= $200",
    state_cu_tail_enabled: tailOn,
    sources: COVERAGE_SOURCES,
    summary: {
      total_verification_tasks: tasks.length,
      missing_offers_count: tasks.filter((t) => t.kind === "missing_offer").length,
      term_mismatches_count: tasks.filter((t) => t.kind === "term_mismatch").length,
      stale_verifications_count: tasks.filter((t) => t.kind === "stale_verification").length,
    },
    verification_tasks: tasks,
  };
}
