/**
 * Benefits City — Deterministic Eligibility Engine (v2026-12-eligibility-v1).
 *
 * Shared across the free preview (MCP optimize_bonus_stack, GET /api/eligibility/sample)
 * and the paid x402 endpoint (POST /api/x402/optimize).
 *
 * Design invariants:
 *   1. Explicit 0 and false are hard constraints. Omitted / null / undefined NEVER become
 *      unlimited or eligible — they produce `needs_information` with explicit questions.
 *   2. Negative, non-finite, malformed, or unsupported inputs throw EligibilityValidationError.
 *   3. Payroll/direct-deposit flow (`monthly_direct_deposit_usd`) is distinct from cash on hand
 *      (`available_cash_usd`). Overlapping cash hold windows cannot double-allocate dollars;
 *      cash is only reusable after its modeled release date when `allow_sequential_reuse` is true.
 *   4. In legacy card mode, qualifying card spend is checked over the actual issuer window and
 *      never reused across two offers.
 *   5. Actionable recommendations (`fits_stated_constraints`) require current, issuer-confirmed,
 *      sufficiently structured terms. Stale, secondary-source, unverified, conflicting, or
 *      incomplete offers go to `needs_review` (or `informational`), never `fits_stated_constraints`.
 *   6. All date boundaries use US Eastern (`America/New_York`) with an injectable clock for tests.
 *   7. Ranking is greedy (by bonus minus unavoidable fees, tie-break by id) and explicitly labeled
 *      as "ranked", never "globally optimal". Commission/sponsor status is never an input.
 */
import { isUsStateCode } from "./contract.js";
import { listAll } from "./db.js";
import { recordDecisionHook } from "./decision-sink.js";
import { toPublic } from "./links.js";
import type { Bonus, BonusType } from "./types.js";

export const ELIGIBILITY_CONTRACT_VERSION = "2026-12-eligibility-v1";
export const DEFAULT_FRESHNESS_MAX_AGE_DAYS = 30;
export const DEFAULT_HORIZON_DAYS = 180;
export const DEFAULT_OPPORTUNITY_COST_APY_PCT = 4.0;

export type EligibilityScope = "personal_bank_savings" | "all";
export type VerificationTier = "issuer_confirmed" | "secondary_source" | "unverified";
export type FreshnessStatus = "current" | "stale" | "unknown";
export type EvaluationStatus =
  | "fits_stated_constraints"
  | "needs_information"
  | "does_not_fit"
  | "needs_review"
  | "informational";

export class EligibilityValidationError extends Error {
  readonly type = "invalid_param";
  readonly param?: string;
  readonly code: string;

  constructor(message: string, param?: string, code = "invalid_eligibility_input") {
    super(message);
    this.name = "EligibilityValidationError";
    this.param = param;
    this.code = code;
  }
}

export interface EligibilityInputRaw {
  scope?: unknown;
  state?: unknown;
  available_cash_usd?: unknown;
  has_direct_deposit?: unknown;
  monthly_direct_deposit_usd?: unknown;
  monthly_spend_usd?: unknown;
  has_business?: unknown;
  include_credit_cards?: unknown;
  existing_banks?: unknown;
  prior_bonus_banks?: unknown;
  allow_sequential_reuse?: unknown;
  horizon_days?: unknown;
  opportunity_cost_apy_pct?: unknown;
  max_offers?: unknown;
}

export interface NormalizedEligibilityInput {
  scope: EligibilityScope;
  state: string | null;
  available_cash_usd: number | null;
  has_direct_deposit: boolean | null;
  monthly_direct_deposit_usd: number | null;
  monthly_spend_usd: number | null;
  has_business: boolean | null;
  include_credit_cards: boolean;
  existing_banks: string[];
  prior_bonus_banks: string[];
  allow_sequential_reuse: boolean;
  horizon_days: number;
  opportunity_cost_apy_pct: number;
  max_offers: number;
}

export interface EligibilityOptions {
  /** Injectable clock for deterministic tests. */
  now?: Date;
  /** Override max age in days before an offer's verification is considered stale. */
  freshnessMaxAgeDays?: number;
  /** Optional explicit catalog (defaults to live DB listAll()). */
  offers?: Bonus[];
  /** Default scope when caller omits `scope`. */
  defaultScope?: EligibilityScope;
  /** When false (e.g. Cloudflare Workers using D1), skip synchronous SQLite decision persistence. */
  persistDecision?: boolean;
}

export interface PayoutTier {
  min_deposit_usd: number;
  bonus_usd: number;
}

export interface ExtractedTerms {
  is_business: boolean;
  min_opening_deposit_usd: number | null;
  new_money_required: boolean;
  funding_window_days: number | null;
  hold_days: number | null;
  qualifying_dd_required: boolean;
  qualifying_dd_total_usd: number | null;
  qualifying_dd_any_amount: boolean;
  qualifying_dd_window_days: number | null;
  qualifying_transactions: string[];
  monthly_fee_usd: number | null;
  fee_waiver_summary: string | null;
  tiers: PayoutTier[];
  card_spend_usd: number | null;
  card_spend_window_months: number | null;
  special_membership_required: string | null;
  issuer_conflict_reasons: string[];
  structured_enough: boolean;
  incomplete_reasons: string[];
}

export interface EvaluatedOffer {
  id: string;
  bank_or_issuer: string;
  product_name: string;
  bonus_type: BonusType;
  status: EvaluationStatus;
  reason_codes: string[];
  missing_input_questions: string[];
  selected_in_plan: boolean;
  checklist: string[];
  deadlines: {
    as_of_date_et: string;
    offer_expiry_date: string | null;
    days_until_expiry: number | null;
    funding_window_days: number | null;
    hold_days: number | null;
    scheduled_start_date: string | null;
    estimated_release_date: string | null;
  };
  financials: {
    headline_bonus_usd: number;
    achievable_bonus_usd: number;
    unavoidable_fees_usd: number;
    bonus_minus_unavoidable_fees_usd: number;
    hold_days_modeled: number;
    opportunity_cost_usd: number;
    net_economic_value_usd: number;
    annualized_effective_apy_pct: number | null;
    required_cash_usd: number;
    required_monthly_payroll_usd: number | null;
    conditional_or_unknown_costs: string[];
    excluded_costs_note: string;
  };
  assumptions: string[];
  evidence: {
    source_url: string | null;
    application_url: string | null;
    apply_url: string | null;
    verification_method: string | null;
    verification_tier: VerificationTier;
    last_verified_date: string | null;
    days_since_verified: number | null;
    freshness_status: FreshnessStatus;
  };
}

export interface LegacyOfferSummary {
  id: string;
  bank_or_issuer: string;
  product_name: string;
  bonus_type: BonusType;
  bonus_amount_usd: number;
  net_first_year_value_usd: number;
  required_cash_usd: number;
  return_on_deposit_pct: number | null;
  expiry_date: string | null;
  apply_url: string | null;
  source_url: string | null;
  status: EvaluationStatus;
  rationale: string;
}

export interface EligibilityEvaluationResult {
  contract_version: string;
  decision_id: string;
  terms_cursor: number;
  generated_at: string;
  as_of_date_et: string;
  freshness_policy: {
    max_age_days: number;
    require_issuer_confirmed_for_actionable: true;
    timezone: "America/New_York";
  };
  inputs: NormalizedEligibilityInput;
  summary: {
    horizon_days: number;
    opportunity_cost_apy_pct: number;
    ranked_selected_count: number;
    fits_count: number;
    needs_information_count: number;
    does_not_fit_count: number;
    needs_review_count: number;
    informational_count: number;
    expired_excluded_count: number;
    total_headline_bonus_usd: number;
    total_unavoidable_fees_usd: number;
    total_bonus_minus_unavoidable_fees_usd: number;
    total_opportunity_cost_usd: number;
    total_net_economic_value_usd: number;
    portfolio_effective_apy_pct: number | null;
    total_cash_allocated_peak_usd: number;
    remaining_cash_usd: number | null;
    excluded_costs_note: string;
  };
  missing_input_questions: string[];
  selected_plan: EvaluatedOffer[];
  fits_stated_constraints: EvaluatedOffer[];
  needs_information: EvaluatedOffer[];
  does_not_fit: EvaluatedOffer[];
  needs_review: EvaluatedOffer[];
  informational: EvaluatedOffer[];
  /** Legacy compatibility fields so existing callers never crash. */
  total_estimated_usd: number;
  total_cash_allocated_usd: number;
  remaining_cash_usd: number;
  selected_count: number;
  offers: LegacyOfferSummary[];
  ranking_method: string;
  methodology: string;
  disclaimer: string;
}

/* ----------------------------------------------------- US Eastern clock */

const ET_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function todayUsEastern(now: Date = new Date()): string {
  return ET_FORMATTER.format(now);
}

export function daysBetweenIso(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export function addDaysIso(baseIso: string, days: number): string {
  const ms = Date.parse(`${baseIso}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function configuredFreshnessMaxAgeDays(): number {
  const raw = Number.parseInt(process.env.ELIGIBILITY_MAX_AGE_DAYS ?? "", 10);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 365) return raw;
  return DEFAULT_FRESHNESS_MAX_AGE_DAYS;
}

/* ----------------------------------------------------- strict input validation */

function parseOptionalNonNegNumber(val: unknown, param: string): number | null {
  if (val === undefined || val === null) return null;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new EligibilityValidationError(`${param} must be a finite non-negative number`, param);
  }
  if (val < 0) {
    throw new EligibilityValidationError(`${param} cannot be negative`, param);
  }
  return val;
}

function parseOptionalBoolean(val: unknown, param: string): boolean | null {
  if (val === undefined || val === null) return null;
  if (typeof val !== "boolean") {
    throw new EligibilityValidationError(`${param} must be a boolean`, param);
  }
  return val;
}

function parseOptionalStringArray(val: unknown, param: string): string[] {
  if (val === undefined || val === null) return [];
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
    throw new EligibilityValidationError(`${param} must be an array of strings`, param);
  }
  return val.map((s) => s.trim()).filter(Boolean);
}

export function validateEligibilityInput(
  raw: EligibilityInputRaw,
  defaultScope: EligibilityScope = "personal_bank_savings",
): NormalizedEligibilityInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new EligibilityValidationError("Request body must be a JSON object");
  }

  let scope: EligibilityScope = defaultScope;
  if (raw.scope !== undefined && raw.scope !== null) {
    if (raw.scope !== "personal_bank_savings" && raw.scope !== "all") {
      throw new EligibilityValidationError(
        `Unsupported scope '${String(raw.scope)}'. Allowed: "personal_bank_savings" or "all".`,
        "scope",
      );
    }
    scope = raw.scope;
  }

  let state: string | null = null;
  if (raw.state !== undefined && raw.state !== null && raw.state !== "") {
    if (typeof raw.state !== "string" || !isUsStateCode(raw.state.trim())) {
      throw new EligibilityValidationError("state must be a valid 2-letter US state code (e.g. GA, TX)", "state");
    }
    state = raw.state.trim().toUpperCase();
  }

  const available_cash_usd = parseOptionalNonNegNumber(raw.available_cash_usd, "available_cash_usd");
  const has_direct_deposit = parseOptionalBoolean(raw.has_direct_deposit, "has_direct_deposit");
  const monthly_direct_deposit_usd = parseOptionalNonNegNumber(
    raw.monthly_direct_deposit_usd,
    "monthly_direct_deposit_usd",
  );
  const monthly_spend_usd = parseOptionalNonNegNumber(raw.monthly_spend_usd, "monthly_spend_usd");
  const has_business = parseOptionalBoolean(raw.has_business, "has_business");

  if (has_direct_deposit === false && monthly_direct_deposit_usd !== null && monthly_direct_deposit_usd > 0) {
    throw new EligibilityValidationError(
      "monthly_direct_deposit_usd cannot be positive when has_direct_deposit is false",
      "monthly_direct_deposit_usd",
    );
  }

  const includeCardsRaw = parseOptionalBoolean(raw.include_credit_cards, "include_credit_cards");
  const include_credit_cards = includeCardsRaw ?? (scope === "all");
  if (scope === "personal_bank_savings" && includeCardsRaw === true) {
    throw new EligibilityValidationError(
      'include_credit_cards cannot be true when scope is "personal_bank_savings". Use scope: "all" for legacy card evaluation.',
      "include_credit_cards",
    );
  }

  const existing_banks = parseOptionalStringArray(raw.existing_banks, "existing_banks");
  const prior_bonus_banks = parseOptionalStringArray(raw.prior_bonus_banks, "prior_bonus_banks");
  const allow_sequential_reuse = parseOptionalBoolean(raw.allow_sequential_reuse, "allow_sequential_reuse") ?? false;

  let horizon_days = DEFAULT_HORIZON_DAYS;
  if (raw.horizon_days !== undefined && raw.horizon_days !== null) {
    if (typeof raw.horizon_days !== "number" || !Number.isInteger(raw.horizon_days) || raw.horizon_days < 30 || raw.horizon_days > 365) {
      throw new EligibilityValidationError("horizon_days must be an integer between 30 and 365", "horizon_days");
    }
    horizon_days = raw.horizon_days;
  }

  let opportunity_cost_apy_pct = DEFAULT_OPPORTUNITY_COST_APY_PCT;
  if (raw.opportunity_cost_apy_pct !== undefined && raw.opportunity_cost_apy_pct !== null) {
    if (typeof raw.opportunity_cost_apy_pct !== "number" || !Number.isFinite(raw.opportunity_cost_apy_pct) || raw.opportunity_cost_apy_pct < 0 || raw.opportunity_cost_apy_pct > 25) {
      throw new EligibilityValidationError("opportunity_cost_apy_pct must be a number between 0 and 25", "opportunity_cost_apy_pct");
    }
    opportunity_cost_apy_pct = Math.round(raw.opportunity_cost_apy_pct * 100) / 100;
  }

  let max_offers = 5;
  if (raw.max_offers !== undefined && raw.max_offers !== null) {
    if (typeof raw.max_offers !== "number" || !Number.isInteger(raw.max_offers) || raw.max_offers < 1 || raw.max_offers > 10) {
      throw new EligibilityValidationError("max_offers must be an integer between 1 and 10", "max_offers");
    }
    max_offers = raw.max_offers;
  }

  return {
    scope,
    state,
    available_cash_usd,
    has_direct_deposit,
    monthly_direct_deposit_usd,
    monthly_spend_usd,
    has_business,
    include_credit_cards,
    existing_banks,
    prior_bonus_banks,
    allow_sequential_reuse,
    horizon_days,
    opportunity_cost_apy_pct,
    max_offers,
  };
}

/* ----------------------------------------------------- deterministic term extraction */

function parseDollarToken(raw: string): number {
  const clean = raw.replace(/[$,\s+]/g, "").toLowerCase();
  if (clean.endsWith("k")) return Math.round(Number(clean.slice(0, -1)) * 1000);
  if (clean.endsWith("m")) return Math.round(Number(clean.slice(0, -1)) * 1_000_000);
  return Math.round(Number(clean));
}

function parseTiers(text: string): PayoutTier[] {
  const tiers: PayoutTier[] = [];
  // Pattern 1: "$25k ($350), $50k ($650), $100k ($1,000), or $200k+ ($1,750)"
  const parenRe = /\$([\d,]+(?:\.\d+)?[kKmM]?)\+?\s*\(\s*\$([\d,]+)\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = parenRe.exec(text)) !== null) {
    const dep = parseDollarToken(m[1]);
    const bonus = parseDollarToken(m[2]);
    if (dep > 0 && bonus > 0 && dep >= bonus) tiers.push({ min_deposit_usd: dep, bonus_usd: bonus });
  }
  // Pattern 2: "$15,000 for $200" / "$50,000 -> $500"
  if (tiers.length === 0) {
    const arrowRe = /\$([\d,]+(?:\.\d+)?[kKmM]?)\+?\s*(?:->|→|for|earns)\s*\$([\d,]+)/gi;
    while ((m = arrowRe.exec(text)) !== null) {
      const dep = parseDollarToken(m[1]);
      const bonus = parseDollarToken(m[2]);
      if (dep > 0 && bonus > 0 && dep >= bonus) tiers.push({ min_deposit_usd: dep, bonus_usd: bonus });
    }
  }
  const dedup = new Map<number, number>();
  for (const t of tiers) dedup.set(t.min_deposit_usd, Math.max(dedup.get(t.min_deposit_usd) ?? 0, t.bonus_usd));
  return [...dedup.entries()]
    .map(([min_deposit_usd, bonus_usd]) => ({ min_deposit_usd, bonus_usd }))
    .sort((a, b) => a.min_deposit_usd - b.min_deposit_usd);
}

export function extractOfferTerms(b: Bonus): ExtractedTerms {
  const reqs = b.requirements ?? [];
  const rules = b.eligibility?.issuer_rules ?? [];
  const joinedReq = reqs.join(" | ");
  const joinedAll = [...reqs, ...rules].join(" | ");
  const is_business = /\bbusiness\b/i.test(b.product_name);

  const tiers = parseTiers(joinedReq);

  // Opening / qualifying deposit
  let min_opening_deposit_usd = b.min_deposit_usd ?? null;
  if (min_opening_deposit_usd === null && b.bonus_type !== "credit_card") {
    const depMatch = joinedReq.match(/(?:deposit|fund(?:\s+with)?|transfer|maintain(?:\s+a\s+balance\s+of)?)\s+(?:at\s+least\s+)?\$([\d,]+(?:\.\d+)?[kKmM]?)/i);
    if (depMatch) {
      const val = parseDollarToken(depMatch[1]);
      if (Number.isFinite(val) && val > 0) min_opening_deposit_usd = val;
    } else if (tiers.length > 0) {
      min_opening_deposit_usd = tiers[0].min_deposit_usd;
    }
  }

  const new_money_required = /\b(new money|external institutions?|external funds|new-to-bank funds|new funds)\b/i.test(joinedAll);

  // Funding window
  let funding_window_days: number | null = null;
  const fundMatch = joinedReq.match(/(?:fund|deposit|transfer)[^|.;]{0,70}?within\s+(\d+)\s+days/i);
  if (fundMatch) funding_window_days = Number(fundMatch[1]);

  // Hold days
  let hold_days: number | null = null;
  const holdDaysMatch = joinedReq.match(/(?:maintain|keep|hold|leave|remain\s+open)[^|.;]{0,60}?(\d+)\s+(?:consecutive\s+)?days/i);
  if (holdDaysMatch) {
    hold_days = Number(holdDaysMatch[1]);
  } else {
    const holdMonthsMatch = joinedReq.match(/(?:maintain|keep|hold|remain\s+open)[^|.;]{0,50}?(\d+)\s+months?/i);
    if (holdMonthsMatch) hold_days = Number(holdMonthsMatch[1]) * 30;
  }

  // Qualifying direct deposit
  const qualifying_dd_required = Boolean(b.direct_deposit_required);
  let qualifying_dd_total_usd: number | null = null;
  let qualifying_dd_any_amount = false;
  let qualifying_dd_window_days: number | null = null;

  if (qualifying_dd_required) {
    const ddSentence = reqs.find((r) => /direct\s+deposit/i.test(r)) ?? joinedReq;
    const ddWinDays = ddSentence.match(/within\s+(\d+)\s+days/i);
    if (ddWinDays) qualifying_dd_window_days = Number(ddWinDays[1]);
    else {
      const ddWinMonths = ddSentence.match(/(?:within|for|over)\s+(\d+)\s+(?:consecutive\s+)?months?/i);
      if (ddWinMonths) qualifying_dd_window_days = Number(ddWinMonths[1]) * 30;
      else qualifying_dd_window_days = 90;
    }

    if (/any\s+amount|any\s+qualifying\s+direct\s+deposit|at\s+least\s+1\s+qualifying\s+direct\s+deposit/i.test(ddSentence)) {
      qualifying_dd_any_amount = true;
      qualifying_dd_total_usd = 0;
    } else {
      const perMonthMatch = ddSentence.match(/\$([\d,]+)\+?\s*(?:\/|\s*per\s+|\s*each\s+)month/i);
      if (perMonthMatch) {
        const monthlyAmt = parseDollarToken(perMonthMatch[1]);
        const months = Math.max(1, Math.round((qualifying_dd_window_days ?? 90) / 30));
        qualifying_dd_total_usd = monthlyAmt * months;
      } else {
        const ddAmtMatch = ddSentence.match(/\$([\d,]+(?:\.\d+)?[kKmM]?)\+?\s*(?:in\s+)?(?:total\s+|cumulative\s+|qualifying\s+)?(?:electronic\s+)?direct\s+deposit/i)
          ?? ddSentence.match(/direct\s+deposits?\s+(?:of|totaling|totalling|at\s+least)\s+\$([\d,]+(?:\.\d+)?[kKmM]?)/i)
          ?? ddSentence.match(/\$([\d,]+(?:\.\d+)?[kKmM]?)\+?/i);
        if (ddAmtMatch) {
          const v = parseDollarToken(ddAmtMatch[1]);
          if (Number.isFinite(v) && v > 0) qualifying_dd_total_usd = v;
        }
      }
    }
  }

  // Qualifying transactions (debit purchases, bill pays, etc.)
  const qualifying_transactions: string[] = [];
  for (const r of reqs) {
    if (/\b(debit\s+card|purchases?|bill\s+pay|transactions?|zelle|mobile\s+check)\b/i.test(r) && !/credit\s+card/i.test(r)) {
      qualifying_transactions.push(r);
    }
  }

  // Monthly fees & waivers
  let monthly_fee_usd: number | null = null;
  let fee_waiver_summary: string | null = null;
  if (/no\s+monthly\s+(?:maintenance\s+|service\s+)?fee|\$0\s+monthly/i.test(joinedAll)) {
    monthly_fee_usd = 0;
    fee_waiver_summary = "No monthly maintenance fee stated";
  } else {
    const feeMatch = joinedAll.match(/\$([\d.]+)\s*(?:\/|\s*per\s*)?(?:mo(?:nth)?|monthly)\s*(?:maintenance\s+|service\s+)?fee/i);
    if (feeMatch) {
      monthly_fee_usd = Number(feeMatch[1]);
      if (/waiv/i.test(joinedAll)) {
        const w = [...reqs, ...rules].find((s) => /waiv/i.test(s));
        fee_waiver_summary = w ?? "Fee waiver available per issuer terms";
      }
    }
  }

  // Credit card spend extraction (strict — handles all phrasings, never silently 0)
  let card_spend_usd: number | null = null;
  let card_spend_window_months: number | null = null;
  if (b.bonus_type === "credit_card") {
    const spendMatch =
      joinedReq.match(/(?:spend|purchases?\s+of|make)\s+\$([\d,]+)/i) ??
      joinedReq.match(/\$([\d,]+)\s+(?:in\s+)?(?:eligible\s+)?(?:purchases?|spend)/i) ??
      joinedReq.match(/\$([\d,]+)\s+within\s+(?:the\s+first\s+)?\d+\s+(?:months?|days?)/i);
    if (spendMatch) {
      card_spend_usd = parseDollarToken(spendMatch[1]);
    } else if (/first\s+purchase|make\s+(?:1|one|a)\s+purchase/i.test(joinedReq)) {
      card_spend_usd = 1;
    }

    const monthsMatch = joinedReq.match(/(?:within|in)\s+(?:the\s+first\s+)?(\d+)\s+months?/i);
    if (monthsMatch) {
      card_spend_window_months = Number(monthsMatch[1]);
    } else {
      const daysMatch = joinedReq.match(/(?:within|in)\s+(?:the\s+first\s+)?(\d+)\s+days?/i);
      if (daysMatch) card_spend_window_months = Math.max(1, Math.round(Number(daysMatch[1]) / 30));
    }
  }

  // Special membership gate (AARP, military, credit union)
  let special_membership_required: string | null = null;
  if (/\bAARP\s+membership\b/i.test(joinedAll)) {
    special_membership_required = "Active AARP membership required";
  } else if (/\b(?:military|veteran|armed\s+forces)\s+(?:membership|eligibility|affiliation)\b/i.test(joinedAll)) {
    special_membership_required = "Military / veteran affiliation required";
  } else if (/\bcredit\s+union\s+membership\b/i.test(joinedAll)) {
    special_membership_required = "Credit union membership required";
  }

  // Issuer conflict detection
  const issuer_conflict_reasons: string[] = [];
  if (!qualifying_dd_required && /\brequires?\s+(?:a\s+)?(?:qualifying\s+)?direct\s+deposit\b/i.test(joinedReq)) {
    issuer_conflict_reasons.push("Metadata says direct_deposit_required=false, but requirement text mandates a direct deposit.");
  }
  if (b.expiry_date && b.last_verified_date && b.expiry_date < b.last_verified_date) {
    issuer_conflict_reasons.push("Offer expiry_date predates last_verified_date.");
  }

  // Completeness / structured check
  const incomplete_reasons: string[] = [];
  if (reqs.length === 0) {
    incomplete_reasons.push("No structured qualifying requirements on record.");
  }
  if (b.bonus_type === "credit_card" && b.bonus_amount_usd > 0 && (card_spend_usd === null || card_spend_window_months === null)) {
    incomplete_reasons.push("Card spend threshold or time window is not structured enough to evaluate deterministically.");
  }
  if (b.bonus_type !== "credit_card" && !qualifying_dd_required && min_opening_deposit_usd === null && qualifying_transactions.length === 0) {
    incomplete_reasons.push("Neither direct deposit nor minimum deposit amount is structured on record.");
  }

  return {
    is_business,
    min_opening_deposit_usd,
    new_money_required,
    funding_window_days,
    hold_days,
    qualifying_dd_required,
    qualifying_dd_total_usd,
    qualifying_dd_any_amount,
    qualifying_dd_window_days,
    qualifying_transactions,
    monthly_fee_usd,
    fee_waiver_summary,
    tiers,
    card_spend_usd,
    card_spend_window_months,
    special_membership_required,
    issuer_conflict_reasons,
    structured_enough: incomplete_reasons.length === 0 && issuer_conflict_reasons.length === 0,
    incomplete_reasons,
  };
}

/* ----------------------------------------------------- core evaluation */

function verificationTierOf(b: Bonus): VerificationTier {
  if (b.verification?.method === "issuer_page") return "issuer_confirmed";
  if (b.verification?.method === "aggregator_consensus") return "secondary_source";
  return "unverified";
}

function bankNameMatches(bankA: string, list: string[]): boolean {
  const norm = bankA.toLowerCase().trim();
  return list.some((entry) => {
    const e = entry.toLowerCase().trim();
    return e.length >= 2 && (norm.includes(e) || e.includes(norm));
  });
}

function achievableBonusForCash(b: Bonus, terms: ExtractedTerms, cash: number | null): { bonus: number; reqCash: number } {
  if (b.bonus_type === "credit_card") {
    return { bonus: b.bonus_amount_usd, reqCash: 0 };
  }
  if (terms.tiers.length > 0 && cash !== null) {
    const fittingTiers = terms.tiers.filter((t) => t.min_deposit_usd <= cash);
    if (fittingTiers.length > 0) {
      const best = fittingTiers[fittingTiers.length - 1];
      return { bonus: best.bonus_usd, reqCash: best.min_deposit_usd };
    }
    return { bonus: terms.tiers[0].bonus_usd, reqCash: terms.tiers[0].min_deposit_usd };
  }
  return { bonus: b.bonus_amount_usd, reqCash: terms.min_opening_deposit_usd ?? 0 };
}

export function evaluateEligibility(
  rawInput: EligibilityInputRaw,
  options: EligibilityOptions = {},
): EligibilityEvaluationResult {
  const defaultScope = options.defaultScope ?? "personal_bank_savings";
  const inputs = validateEligibilityInput(rawInput, defaultScope);
  const now = options.now ?? new Date();
  const todayET = todayUsEastern(now);
  const maxAgeDays = options.freshnessMaxAgeDays ?? configuredFreshnessMaxAgeDays();
  const allOffers = options.offers ?? listAll();

  const fitsList: EvaluatedOffer[] = [];
  const needsInfoList: EvaluatedOffer[] = [];
  const doesNotFitList: EvaluatedOffer[] = [];
  const needsReviewList: EvaluatedOffer[] = [];
  const informationalList: EvaluatedOffer[] = [];
  let expiredExcludedCount = 0;

  const excludedCostsBase =
    "Excludes potential US federal/state income taxes (bank bonuses are typically reported on Form 1099-INT), foregone interest/yield opportunity cost during hold windows, and conditional or early-closure fees.";

  for (const b of allOffers) {
    // Exclude expired offers from actionable results (without deleting history)
    const daysLeft = b.expiry_date ? daysBetweenIso(todayET, b.expiry_date) : null;
    if (b.status === "expired" || (daysLeft !== null && daysLeft < 0)) {
      expiredExcludedCount++;
      continue;
    }
    // Balance-transfer 0-bonus cards aren't signup bonuses
    if (b.bonus_amount_usd <= 0) continue;

    const terms = extractOfferTerms(b);
    const pub = toPublic(b);
    const verTier = verificationTierOf(b);
    const daysSinceVerified = b.last_verified_date ? daysBetweenIso(b.last_verified_date, todayET) : null;
    const freshness: FreshnessStatus =
      daysSinceVerified === null ? "unknown" : daysSinceVerified <= maxAgeDays ? "current" : "stale";

    const { bonus: achievableBonus, reqCash } = achievableBonusForCash(b, terms, inputs.available_cash_usd);
    const unavoidableFees = b.bonus_type === "credit_card" ? (b.annual_fee_usd ?? 0) : 0;
    const conditionalCosts: string[] = [];
    if (terms.monthly_fee_usd !== null && terms.monthly_fee_usd > 0) {
      conditionalCosts.push(
        terms.fee_waiver_summary
          ? `$${terms.monthly_fee_usd}/mo maintenance fee (${terms.fee_waiver_summary})`
          : `$${terms.monthly_fee_usd}/mo maintenance fee (waiver terms not verified)`,
      );
    } else if (terms.monthly_fee_usd === null && b.bonus_type !== "credit_card") {
      conditionalCosts.push("Monthly maintenance fee and early-closure fee terms not structured — verify on issuer page.");
    }

    const reqMonthlyPayroll =
      terms.qualifying_dd_required && terms.qualifying_dd_total_usd !== null && terms.qualifying_dd_total_usd > 0
        ? Math.ceil(terms.qualifying_dd_total_usd / Math.max(1, (terms.qualifying_dd_window_days ?? 90) / 30))
        : null;

    const bonusMinusFees = Math.max(0, achievableBonus - unavoidableFees);
    const holdDaysModeled = reqCash > 0 ? Math.max(1, terms.hold_days ?? 90) : 0;
    const oppCostUsd =
      reqCash > 0
        ? Math.round(reqCash * (inputs.opportunity_cost_apy_pct / 100) * (holdDaysModeled / 365) * 100) / 100
        : 0;
    const netEconUsd = Math.round((bonusMinusFees - oppCostUsd) * 100) / 100;
    const effApyPct =
      reqCash > 0 && holdDaysModeled > 0
        ? Math.round((bonusMinusFees / reqCash) * (365 / holdDaysModeled) * 10000) / 100
        : null;

    const baseEval: EvaluatedOffer = {
      id: b.id,
      bank_or_issuer: b.bank_or_issuer,
      product_name: b.product_name,
      bonus_type: b.bonus_type,
      status: "does_not_fit",
      reason_codes: [],
      missing_input_questions: [],
      selected_in_plan: false,
      checklist: [...(b.requirements ?? [])],
      deadlines: {
        as_of_date_et: todayET,
        offer_expiry_date: b.expiry_date,
        days_until_expiry: daysLeft,
        funding_window_days: terms.funding_window_days,
        hold_days: terms.hold_days,
        scheduled_start_date: null,
        estimated_release_date: null,
      },
      financials: {
        headline_bonus_usd: b.bonus_amount_usd,
        achievable_bonus_usd: achievableBonus,
        unavoidable_fees_usd: unavoidableFees,
        bonus_minus_unavoidable_fees_usd: bonusMinusFees,
        hold_days_modeled: holdDaysModeled,
        opportunity_cost_usd: oppCostUsd,
        net_economic_value_usd: netEconUsd,
        annualized_effective_apy_pct: effApyPct,
        required_cash_usd: reqCash,
        required_monthly_payroll_usd: reqMonthlyPayroll,
        conditional_or_unknown_costs: conditionalCosts,
        excluded_costs_note: excludedCostsBase,
      },
      assumptions: [
        "Eligibility check evaluates stated constraints only and does not imply issuer approval (ChexSystems, Early Warning Services, credit underwriting, and issuer-specific rules govern).",
      ],
      evidence: {
        source_url: b.source_url,
        application_url: b.application_url,
        apply_url: pub.apply_url ?? null,
        verification_method: b.verification?.method ?? null,
        verification_tier: verTier,
        last_verified_date: b.last_verified_date,
        days_since_verified: daysSinceVerified,
        freshness_status: freshness,
      },
    };

    // Scope gate: personal checking & savings pilot excludes brokerage, credit cards, and business accounts from actionable recommendations
    if (inputs.scope === "personal_bank_savings") {
      if (b.bonus_type === "brokerage" || b.bonus_type === "credit_card") {
        baseEval.status = "informational";
        baseEval.reason_codes.push("OUT_OF_PILOT_SCOPE");
        informationalList.push(baseEval);
        continue;
      }
      if (terms.is_business) {
        baseEval.status = "does_not_fit";
        baseEval.reason_codes.push("PERSONAL_ONLY_SCOPE");
        doesNotFitList.push(baseEval);
        continue;
      }
    } else {
      if (!inputs.include_credit_cards && b.bonus_type === "credit_card") {
        baseEval.status = "informational";
        baseEval.reason_codes.push("CREDIT_CARDS_EXCLUDED");
        informationalList.push(baseEval);
        continue;
      }
    }

    // Hard user-constraint disqualifications first (checked even if source is stale, so user knows clearly why it doesn't fit)
    const hardReasons: string[] = [];
    const missingReasons: string[] = [];
    const questions: string[] = [];

    // 1. Business restriction
    if (terms.is_business) {
      if (inputs.has_business === false) {
        hardReasons.push("BUSINESS_ELIGIBILITY_REQUIRED");
      } else if (inputs.has_business === null) {
        missingReasons.push("MISSING_BUSINESS_ELIGIBILITY");
        questions.push("Do you have an eligible US business (sole proprietorship, LLC, or corporation)?");
      }
    }

    // 2. State availability
    if (b.states_available !== "nationwide" && Array.isArray(b.states_available)) {
      if (inputs.state === null) {
        missingReasons.push("MISSING_STATE");
        questions.push(`What US state do you live in? (${b.bank_or_issuer} ${b.product_name} is restricted to ${b.states_available.length} states.)`);
      } else if (!b.states_available.includes(inputs.state)) {
        hardReasons.push("STATE_MISMATCH");
      }
    }

    // 3. Prior customer / existing bank conflict
    if (b.eligibility?.new_to_bank && bankNameMatches(b.bank_or_issuer, inputs.existing_banks)) {
      hardReasons.push("PRIOR_CUSTOMER_CONFLICT");
    }
    if ((b.eligibility?.once_per_lifetime || b.eligibility?.cooldown_months) && bankNameMatches(b.bank_or_issuer, inputs.prior_bonus_banks)) {
      hardReasons.push("PRIOR_BONUS_COOLDOWN_CONFLICT");
    }

    // 4. Direct deposit / payroll flow
    if (terms.qualifying_dd_required) {
      if (inputs.has_direct_deposit === false) {
        hardReasons.push("DIRECT_DEPOSIT_REQUIRED");
      } else if (inputs.has_direct_deposit === null) {
        missingReasons.push("MISSING_DIRECT_DEPOSIT_FLAG");
        questions.push("Can you route a qualifying payroll or government direct deposit to a new bank account?");
      } else if (terms.qualifying_dd_total_usd !== null && terms.qualifying_dd_total_usd > 0) {
        if (inputs.monthly_direct_deposit_usd === null) {
          missingReasons.push("MISSING_MONTHLY_PAYROLL");
          questions.push(
            `What is your monthly qualifying direct deposit (payroll) amount in USD? (${b.bank_or_issuer} requires $${terms.qualifying_dd_total_usd.toLocaleString("en-US")} within ${terms.qualifying_dd_window_days ?? 90} days.)`,
          );
        } else {
          const windowMonths = Math.max(1, (terms.qualifying_dd_window_days ?? 90) / 30);
          const projectedPayroll = inputs.monthly_direct_deposit_usd * windowMonths;
          if (projectedPayroll < terms.qualifying_dd_total_usd) {
            hardReasons.push("INSUFFICIENT_PAYROLL_FLOW");
          }
        }
      }
    }

    // 5. Cash on hand / minimum deposit
    if (b.bonus_type !== "credit_card" && reqCash > 0) {
      if (inputs.available_cash_usd === null) {
        missingReasons.push("MISSING_AVAILABLE_CASH");
        questions.push(`How much cash on hand (USD) can you deposit and hold? (${b.bank_or_issuer} requires $${reqCash.toLocaleString("en-US")}.)`);
      } else if (inputs.available_cash_usd < reqCash) {
        hardReasons.push("INSUFFICIENT_CASH");
      }
    }

    // 6. Legacy credit card spend over actual time window
    if (b.bonus_type === "credit_card") {
      if (terms.card_spend_usd !== null && terms.card_spend_window_months !== null) {
        if (inputs.monthly_spend_usd === null) {
          missingReasons.push("MISSING_MONTHLY_SPEND");
          questions.push(
            `What is your monthly card spend in USD? (${b.bank_or_issuer} ${b.product_name} requires $${terms.card_spend_usd.toLocaleString("en-US")} within ${terms.card_spend_window_months} months.)`,
          );
        } else {
          const capacity = inputs.monthly_spend_usd * terms.card_spend_window_months;
          if (capacity < terms.card_spend_usd) {
            hardReasons.push("INSUFFICIENT_CARD_SPEND");
          }
        }
      }
    }

    // 7. Special membership requirement
    if (terms.special_membership_required) {
      missingReasons.push("SPECIAL_MEMBERSHIP_REQUIRED");
      questions.push(`Do you meet the membership prerequisite: ${terms.special_membership_required}?`);
    }

    // If hard user-constraint mismatch, mark does_not_fit immediately
    if (hardReasons.length > 0) {
      baseEval.status = "does_not_fit";
      baseEval.reason_codes.push(...hardReasons);
      doesNotFitList.push(baseEval);
      continue;
    }

    // Data quality / freshness / issuer-verification gate (never allow unverified, secondary-only, stale, or incomplete offers into `fits_stated_constraints`)
    const reviewReasons: string[] = [];
    if (b.status === "needs_review") reviewReasons.push("RECORD_FLAGGED_NEEDS_REVIEW");
    if (verTier === "secondary_source") reviewReasons.push("SECONDARY_SOURCE_ONLY");
    if (verTier === "unverified") reviewReasons.push("UNVERIFIED_SOURCE");
    if (freshness === "stale") reviewReasons.push("STALE_VERIFICATION");
    if (freshness === "unknown") reviewReasons.push("MISSING_VERIFICATION_DATE");
    if (terms.issuer_conflict_reasons.length > 0) reviewReasons.push("ISSUER_CONFLICT");
    if (!terms.structured_enough) reviewReasons.push("INCOMPLETE_TERMS");

    if (reviewReasons.length > 0) {
      baseEval.status = "needs_review";
      baseEval.reason_codes.push(...reviewReasons);
      if (terms.issuer_conflict_reasons.length > 0) baseEval.assumptions.push(...terms.issuer_conflict_reasons);
      if (terms.incomplete_reasons.length > 0) baseEval.assumptions.push(...terms.incomplete_reasons);
      needsReviewList.push(baseEval);
      continue;
    }

    // Missing input questions → needs_information
    if (missingReasons.length > 0) {
      baseEval.status = "needs_information";
      baseEval.reason_codes.push(...missingReasons);
      baseEval.missing_input_questions.push(...questions);
      needsInfoList.push(baseEval);
      continue;
    }

    // Passed all gates → candidate fits stated constraints!
    baseEval.status = "fits_stated_constraints";
    baseEval.reason_codes.push("FITS_STATED_CONSTRAINTS");
    if (terms.new_money_required) {
      baseEval.assumptions.push("Assumes deposit funds are new money transferred from an external institution.");
    }
    if (b.eligibility?.new_to_bank) {
      baseEval.assumptions.push(`Assumes you are a new ${b.bank_or_issuer} customer for this account type.`);
    }
    fitsList.push(baseEval);
  }

  // Greedy ranked allocation respecting overlapping cash holds, payroll flow, and non-reusable card spend
  fitsList.sort(
    (a, b) =>
      b.financials.bonus_minus_unavoidable_fees_usd - a.financials.bonus_minus_unavoidable_fees_usd ||
      a.id.localeCompare(b.id),
  );

  const selectedPlan: EvaluatedOffer[] = [];
  const usedIssuerFamily = new Set<string>();
  const cashHolds: { offerId: string; amount: number; startDay: number; releaseDay: number }[] = [];
  let remainingMonthlyPayroll = inputs.monthly_direct_deposit_usd ?? Infinity;
  let remainingCardSpend3m = (inputs.monthly_spend_usd ?? 0) * 3;
  const totalCash = inputs.available_cash_usd ?? 0;

  function maxCashCommittedInWindow(startDay: number, endDay: number): number {
    let peak = 0;
    const points = new Set<number>([startDay]);
    for (const h of cashHolds) {
      if (h.startDay >= startDay && h.startDay < endDay) points.add(h.startDay);
    }
    for (const d of points) {
      let sum = 0;
      for (const h of cashHolds) {
        if (h.startDay <= d && d < h.releaseDay) sum += h.amount;
      }
      if (sum > peak) peak = sum;
    }
    return peak;
  }

  const finalFits: EvaluatedOffer[] = [];
  for (const item of fitsList) {
    if (selectedPlan.length >= inputs.max_offers) {
      finalFits.push(item);
      continue;
    }

    const isBiz = /\bbusiness\b/i.test(item.product_name);
    const familyKey = `${item.bank_or_issuer.toLowerCase()}::${item.bonus_type}::${isBiz ? "biz" : "pers"}`;
    if (usedIssuerFamily.has(familyKey)) {
      item.status = "does_not_fit";
      item.reason_codes = ["SAME_ISSUER_FAMILY_CONFLICT"];
      doesNotFitList.push(item);
      continue;
    }

    // Check payroll concurrency
    const reqPayroll = item.financials.required_monthly_payroll_usd ?? 0;
    if (reqPayroll > 0 && reqPayroll > remainingMonthlyPayroll) {
      item.status = "does_not_fit";
      item.reason_codes = ["PAYROLL_ALLOCATED_TO_HIGHER_RANKED_OFFER"];
      doesNotFitList.push(item);
      continue;
    }

    // Check card spend non-reuse (legacy mode)
    if (item.bonus_type === "credit_card") {
      const offerObj = allOffers.find((o) => o.id === item.id)!;
      const t = extractOfferTerms(offerObj);
      const reqSpend = t.card_spend_usd ?? 0;
      const winMonths = t.card_spend_window_months ?? 3;
      const scaledCap = (inputs.monthly_spend_usd ?? 0) * winMonths;
      const alreadyUsed = Math.max(0, (inputs.monthly_spend_usd ?? 0) * 3 - remainingCardSpend3m);
      if (reqSpend > Math.max(0, scaledCap - alreadyUsed)) {
        item.status = "does_not_fit";
        item.reason_codes = ["CARD_SPEND_ALLOCATED_TO_HIGHER_RANKED_OFFER"];
        doesNotFitList.push(item);
        continue;
      }
      remainingCardSpend3m = Math.max(0, remainingCardSpend3m - reqSpend);
    }

    // Check cash hold overlap
    const reqCash = item.financials.required_cash_usd;
    let startDay = 0;
    const holdDuration = (item.deadlines.funding_window_days ?? 0) + (item.deadlines.hold_days ?? (reqCash > 0 ? 90 : 0));

    if (reqCash > 0) {
      const committedAt0 = maxCashCommittedInWindow(0, Math.max(1, holdDuration));
      if (committedAt0 + reqCash <= totalCash) {
        startDay = 0;
      } else if (inputs.allow_sequential_reuse) {
        // Try earliest release day where enough cash is free before offer expiry and within horizon
        const candidateDays = [...new Set(cashHolds.map((h) => h.releaseDay))].sort((a, b) => a - b);
        let foundDay: number | null = null;
        for (const d of candidateDays) {
          if (d > inputs.horizon_days) break;
          const startDateIso = addDaysIso(todayET, d);
          if (item.deadlines.offer_expiry_date && startDateIso > item.deadlines.offer_expiry_date) break;
          if (maxCashCommittedInWindow(d, d + Math.max(1, holdDuration)) + reqCash <= totalCash) {
            foundDay = d;
            break;
          }
        }
        if (foundDay === null) {
          item.status = "does_not_fit";
          item.reason_codes = ["CASH_LOCKED_IN_OVERLAPPING_HOLD"];
          doesNotFitList.push(item);
          continue;
        }
        startDay = foundDay;
      } else {
        item.status = "does_not_fit";
        item.reason_codes = ["CASH_LOCKED_IN_OVERLAPPING_HOLD"];
        doesNotFitList.push(item);
        continue;
      }

      cashHolds.push({
        offerId: item.id,
        amount: reqCash,
        startDay,
        releaseDay: startDay + Math.max(1, holdDuration),
      });
    }

    if (reqPayroll > 0 && Number.isFinite(remainingMonthlyPayroll)) {
      remainingMonthlyPayroll -= reqPayroll;
    }

    usedIssuerFamily.add(familyKey);
    item.selected_in_plan = true;
    item.deadlines.scheduled_start_date = addDaysIso(todayET, startDay);
    item.deadlines.estimated_release_date = holdDuration > 0 ? addDaysIso(todayET, startDay + holdDuration) : null;
    selectedPlan.push(item);
    finalFits.push(item);
  }

  // Peak concurrent cash allocated
  const peakCash = maxCashCommittedInWindow(0, inputs.horizon_days + 365);
  const remainingCash = inputs.available_cash_usd !== null ? Math.max(0, inputs.available_cash_usd - peakCash) : null;

  // Deduplicated top-level missing input questions
  const allQuestions = [...new Set(needsInfoList.flatMap((o) => o.missing_input_questions))];

  const totalHeadline = selectedPlan.reduce((s, o) => s + o.financials.achievable_bonus_usd, 0);
  const totalUnavoidableFees = selectedPlan.reduce((s, o) => s + o.financials.unavoidable_fees_usd, 0);
  const totalBonusMinusFees = selectedPlan.reduce((s, o) => s + o.financials.bonus_minus_unavoidable_fees_usd, 0);
  const totalOppCost = Math.round(selectedPlan.reduce((s, o) => s + o.financials.opportunity_cost_usd, 0) * 100) / 100;
  const totalNetEcon = Math.round((totalBonusMinusFees - totalOppCost) * 100) / 100;
  const portfolioEffApy =
    peakCash > 0 && inputs.horizon_days > 0
      ? Math.round((totalBonusMinusFees / peakCash) * (365 / inputs.horizon_days) * 10000) / 100
      : null;

  const savedDecision =
    options.persistDecision === false
      ? { decision_id: `dec_${now.getTime().toString(36)}${Math.random().toString(16).slice(2, 10)}`, terms_cursor: 0 }
      : recordDecisionHook({
          offer_ids: selectedPlan.map((o) => o.id),
          horizon_days: inputs.horizon_days,
          opportunity_cost_apy_pct: inputs.opportunity_cost_apy_pct,
          now,
        });

  // Legacy offers[] summary for backward-compatible callers
  const legacyOffers: LegacyOfferSummary[] = selectedPlan.map((o) => {
    const rod =
      o.financials.required_cash_usd > 0
        ? Math.round((o.financials.bonus_minus_unavoidable_fees_usd / o.financials.required_cash_usd) * 10000) / 100
        : null;
    const parts = [`$${o.financials.bonus_minus_unavoidable_fees_usd.toLocaleString("en-US")} bonus minus unavoidable fees`];
    if (o.financials.required_cash_usd > 0) {
      parts.push(`holds $${o.financials.required_cash_usd.toLocaleString("en-US")} until ${o.deadlines.estimated_release_date ?? "hold end"}`);
    } else if (o.financials.required_monthly_payroll_usd) {
      parts.push(`requires ~$${o.financials.required_monthly_payroll_usd.toLocaleString("en-US")}/mo qualifying direct deposit`);
    }
    if (o.deadlines.offer_expiry_date) parts.push(`expires ${o.deadlines.offer_expiry_date}`);
    return {
      id: o.id,
      bank_or_issuer: o.bank_or_issuer,
      product_name: o.product_name,
      bonus_type: o.bonus_type,
      bonus_amount_usd: o.financials.achievable_bonus_usd,
      net_first_year_value_usd: o.financials.bonus_minus_unavoidable_fees_usd,
      required_cash_usd: o.financials.required_cash_usd,
      return_on_deposit_pct: rod,
      expiry_date: o.deadlines.offer_expiry_date,
      apply_url: o.evidence.apply_url,
      source_url: o.evidence.source_url,
      status: o.status,
      rationale: parts.join(" · "),
    };
  });

  return {
    contract_version: ELIGIBILITY_CONTRACT_VERSION,
    decision_id: savedDecision.decision_id,
    terms_cursor: savedDecision.terms_cursor,
    generated_at: now.toISOString(),
    as_of_date_et: todayET,
    freshness_policy: {
      max_age_days: maxAgeDays,
      require_issuer_confirmed_for_actionable: true,
      timezone: "America/New_York",
    },
    inputs,
    summary: {
      horizon_days: inputs.horizon_days,
      opportunity_cost_apy_pct: inputs.opportunity_cost_apy_pct,
      ranked_selected_count: selectedPlan.length,
      fits_count: finalFits.length,
      needs_information_count: needsInfoList.length,
      does_not_fit_count: doesNotFitList.length,
      needs_review_count: needsReviewList.length,
      informational_count: informationalList.length,
      expired_excluded_count: expiredExcludedCount,
      total_headline_bonus_usd: totalHeadline,
      total_unavoidable_fees_usd: totalUnavoidableFees,
      total_bonus_minus_unavoidable_fees_usd: totalBonusMinusFees,
      total_opportunity_cost_usd: totalOppCost,
      total_net_economic_value_usd: totalNetEcon,
      portfolio_effective_apy_pct: portfolioEffApy,
      total_cash_allocated_peak_usd: peakCash,
      remaining_cash_usd: remainingCash,
      excluded_costs_note: excludedCostsBase,
    },
    missing_input_questions: allQuestions,
    selected_plan: selectedPlan,
    fits_stated_constraints: finalFits,
    needs_information: needsInfoList,
    does_not_fit: doesNotFitList,
    needs_review: needsReviewList,
    informational: informationalList,
    total_estimated_usd: totalBonusMinusFees,
    total_cash_allocated_usd: peakCash,
    remaining_cash_usd: remainingCash ?? 0,
    selected_count: selectedPlan.length,
    offers: legacyOffers,
    ranking_method:
      "Greedy ranked selection by bonus minus unavoidable fees (deterministic id tie-break), deduplicated by issuer + account family, respecting overlapping cash hold windows and non-reusable payroll/spend. Not globally optimal; commission and sponsor status are never inputs.",
    methodology:
      "Deterministic constraint-checked eligibility engine (v2026-12-eligibility-v1). Only current, issuer-confirmed, structured offers qualify for fits_stated_constraints. Stale, secondary-source, unverified, or incomplete records are routed to needs_review.",
    disclaimer:
      "Information only, not financial, legal, or tax advice. Matching stated constraints does not imply issuer approval; banks apply their own underwriting (ChexSystems, Early Warning Services, prior-account history) and may change terms without notice.",
  };
}

/** Deterministic synthetic sample for /benefits/agents#monetization (no wallet, no login, no real PII). */
export function runSampleEligibilityCheck(options: EligibilityOptions = {}) {
  const sampleInput = {
    scope: "personal_bank_savings" as const,
    state: "GA",
    available_cash_usd: 5000,
    has_direct_deposit: true,
    monthly_direct_deposit_usd: 2500,
    has_business: false,
    existing_banks: [] as string[],
    max_offers: 3,
  };
  const full = evaluateEligibility(sampleInput, { ...options, defaultScope: "personal_bank_savings" });
  const fittingExample = full.selected_plan[0] ?? full.fits_stated_constraints[0] ?? null;
  const nonFittingExample =
    full.does_not_fit.find(
      (o) =>
        o.evidence.verification_tier === "issuer_confirmed" &&
        (o.reason_codes.includes("INSUFFICIENT_CASH") || o.reason_codes.includes("STATE_MISMATCH")),
    ) ??
    full.does_not_fit[0] ??
    null;

  return {
    sample: true,
    synthetic_profile: {
      label: "Synthetic US personal banking example (no real user data)",
      ...sampleInput,
    },
    contract_version: full.contract_version,
    as_of_date_et: full.as_of_date_et,
    fitting_example: fittingExample,
    non_fitting_example: nonFittingExample,
    summary: full.summary,
    disclaimer: full.disclaimer,
  };
}
