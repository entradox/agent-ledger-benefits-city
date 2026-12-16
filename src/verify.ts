/**
 * Benefits City — Layer 5: VERIFY (Requirements Verification Against Versioned Terms).
 *
 * Evaluates agent-supplied, privacy-minimized transaction facts against the exact versioned
 * terms in effect when the account was opened (`getOfferAsOf(offer_id, opened_date)` when
 * available, falling back to the current catalog record with explicit `terms_source`).
 *
 * Design principles:
 *   - Privacy-minimized inputs only: NO account numbers, NO SSNs, NO credentials, NO PII.
 *   - Explicitly distinguishes `inferred_qualified` (facts appear to satisfy stated terms)
 *     from `issuer_confirmed_payout` (issuer actually posted the bonus).
 *   - Deterministic, typed validation errors (`VerifyValidationError`) so paid routes
 *     return 400 BEFORE charging.
 */
import { getBonusById } from "./db.js";
import { getOfferAsOf, type TermSnapshot } from "./history.js";
import type { Bonus } from "./types.js";

export const VERIFY_CONTRACT_VERSION = "2026-12-verify-v1";
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class VerifyValidationError extends Error {
  readonly code: string;
  readonly param?: string;
  constructor(message: string, param?: string, code = "invalid_param") {
    super(message);
    this.name = "VerifyValidationError";
    this.param = param;
    this.code = code;
  }
}

export interface VerifyRequirementsInputRaw {
  offer_id?: unknown;
  opened_date?: unknown;
  as_of_date?: unknown;
  qualifying_direct_deposits_usd?: unknown;
  direct_deposit_count?: unknown;
  cumulative_deposits_usd?: unknown;
  min_daily_balance_usd?: unknown;
  balance_maintained_days?: unknown;
  debit_or_qualifying_transactions_count?: unknown;
  card_spend_usd?: unknown;
  promo_code_applied?: unknown;
  account_open_in_good_standing?: unknown;
  issuer_payout_confirmed?: unknown;
  payout_received_date?: unknown;
}

export interface VerifyRequirementsInput {
  offer_id: string;
  opened_date: string;
  as_of_date: string;
  qualifying_direct_deposits_usd?: number;
  direct_deposit_count?: number;
  cumulative_deposits_usd?: number;
  min_daily_balance_usd?: number;
  balance_maintained_days?: number;
  debit_or_qualifying_transactions_count?: number;
  card_spend_usd?: number;
  promo_code_applied?: boolean;
  account_open_in_good_standing: boolean;
  issuer_payout_confirmed: boolean;
  payout_received_date?: string;
}

export interface RequirementCheckItem {
  requirement_key:
    | "account_good_standing"
    | "direct_deposit_amount"
    | "direct_deposit_count"
    | "opening_or_new_money_deposit"
    | "balance_hold_duration"
    | "qualifying_transactions"
    | "card_spend_threshold"
    | "promo_code"
    | "qualifying_window";
  status: "satisfied" | "pending" | "failed" | "missing_evidence";
  detail: string;
  target_value?: number | string | boolean;
  observed_value?: number | string | boolean | null;
}

export interface VerifyRequirementsResult {
  verification_contract_version: string;
  generated_at: string;
  offer_id: string;
  bank_or_issuer: string;
  product_name: string;
  bonus_amount_usd: number;
  terms_source: {
    kind: "historical_snapshot" | "current_catalog";
    snapshot_id: number | null;
    content_hash: string | null;
    effective_date: string | null;
  };
  qualification_status:
    | "issuer_confirmed_payout"
    | "inferred_qualified"
    | "in_progress"
    | "at_risk"
    | "not_qualified";
  payout_status: "confirmed_paid" | "overdue" | "pending_window" | "not_applicable";
  requirements_checked: RequirementCheckItem[];
  outstanding_conditions: string[];
  missing_evidence: string[];
  deadlines: {
    opened_date: string;
    as_of_date: string;
    days_since_open: number;
    qualifying_window_days: number;
    qualifying_window_end_date: string;
    days_remaining_in_window: number;
    expected_payout_days_from_open: number;
    expected_payout_by_date: string;
    payout_overdue: boolean;
  };
  evidence: {
    source_url: string | null;
    last_verified_date: string | null;
    verification_tier: "issuer_confirmed" | "secondary_source" | "unverified";
  };
  disclaimer: string;
}

function parseNonNegNumber(v: unknown, param: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new VerifyValidationError(`${param} must be a non-negative number`, param);
  }
  return v;
}

function parseNonNegInt(v: unknown, param: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new VerifyValidationError(`${param} must be a non-negative integer`, param);
  }
  return v;
}

function parseOptionalBool(v: unknown, param: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") {
    throw new VerifyValidationError(`${param} must be a boolean`, param);
  }
  return v;
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function diffDaysIso(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export function validateVerifyInput(raw: VerifyRequirementsInputRaw, now: Date = new Date()): VerifyRequirementsInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new VerifyValidationError("Request body must be a JSON object");
  }
  if (typeof raw.offer_id !== "string" || !/^[A-Za-z0-9_-]{2,120}$/.test(raw.offer_id.trim())) {
    throw new VerifyValidationError("offer_id is required and must be a valid offer slug", "offer_id");
  }
  if (typeof raw.opened_date !== "string" || !ISO_DATE.test(raw.opened_date)) {
    throw new VerifyValidationError("opened_date is required in YYYY-MM-DD format", "opened_date");
  }
  const asOf =
    raw.as_of_date === undefined || raw.as_of_date === null || raw.as_of_date === ""
      ? now.toISOString().slice(0, 10)
      : raw.as_of_date;
  if (typeof asOf !== "string" || !ISO_DATE.test(asOf)) {
    throw new VerifyValidationError("as_of_date must be in YYYY-MM-DD format", "as_of_date");
  }
  if (asOf < raw.opened_date) {
    throw new VerifyValidationError("as_of_date cannot be earlier than opened_date", "as_of_date");
  }
  let payoutDate: string | undefined;
  if (raw.payout_received_date !== undefined && raw.payout_received_date !== null && raw.payout_received_date !== "") {
    if (typeof raw.payout_received_date !== "string" || !ISO_DATE.test(raw.payout_received_date)) {
      throw new VerifyValidationError("payout_received_date must be in YYYY-MM-DD format", "payout_received_date");
    }
    payoutDate = raw.payout_received_date;
  }

  return {
    offer_id: raw.offer_id.trim(),
    opened_date: raw.opened_date,
    as_of_date: asOf,
    qualifying_direct_deposits_usd: parseNonNegNumber(
      raw.qualifying_direct_deposits_usd,
      "qualifying_direct_deposits_usd",
    ),
    direct_deposit_count: parseNonNegInt(raw.direct_deposit_count, "direct_deposit_count"),
    cumulative_deposits_usd: parseNonNegNumber(raw.cumulative_deposits_usd, "cumulative_deposits_usd"),
    min_daily_balance_usd: parseNonNegNumber(raw.min_daily_balance_usd, "min_daily_balance_usd"),
    balance_maintained_days: parseNonNegInt(raw.balance_maintained_days, "balance_maintained_days"),
    debit_or_qualifying_transactions_count: parseNonNegInt(
      raw.debit_or_qualifying_transactions_count,
      "debit_or_qualifying_transactions_count",
    ),
    card_spend_usd: parseNonNegNumber(raw.card_spend_usd, "card_spend_usd"),
    promo_code_applied: parseOptionalBool(raw.promo_code_applied, "promo_code_applied"),
    account_open_in_good_standing: parseOptionalBool(
      raw.account_open_in_good_standing,
      "account_open_in_good_standing",
    ) ?? true,
    issuer_payout_confirmed: parseOptionalBool(raw.issuer_payout_confirmed, "issuer_payout_confirmed") ?? false,
    payout_received_date: payoutDate,
  };
}

interface ParsedRuleTargets {
  ddMinUsd: number | null;
  ddMinCount: number | null;
  depositMinUsd: number | null;
  holdDays: number | null;
  txMinCount: number | null;
  cardSpendUsd: number | null;
  promoCode: string | null;
  qualifyingWindowDays: number;
  expectedPayoutDaysFromOpen: number;
}

function parseRuleTargets(
  requirements: string[],
  bonusType: string,
  directDepositRequired: boolean,
  minDepositUsd: number | null,
): ParsedRuleTargets {
  const joined = requirements.join(" ");

  let ddMinUsd: number | null = null;
  if (directDepositRequired) {
    const ddMatch = joined.match(
      /(?:direct deposits?(?:\s+totaling|\s+of)?(?:\s+at least)?\s*\$|receive\s+\$)([\d,]+(?:\.\d+)?)/i,
    );
    if (ddMatch) ddMinUsd = Number(ddMatch[1].replace(/,/g, ""));
  }

  let ddMinCount: number | null = null;
  const ddCountMatch = joined.match(/\b(\d+)\s+(?:qualifying\s+)?direct deposits?/i);
  if (ddCountMatch) ddMinCount = Number(ddCountMatch[1]);

  let holdDays: number | null = null;
  const holdMatch = joined.match(/(?:maintain|hold|keep)[^.]{0,60}?\bfor\s+(?:at least\s+)?(\d+)\s+days/i);
  if (holdMatch) holdDays = Number(holdMatch[1]);

  let txMinCount: number | null = null;
  const txMatch = joined.match(/\b(?:at least\s+)?(\d+)\s+(?:qualifying\s+)?(?:in-person or online\s+)?(?:debit(?:\s+card)?\s+)?(?:purchases|transactions)/i);
  if (txMatch) txMinCount = Number(txMatch[1]);

  let cardSpendUsd: number | null = null;
  if (bonusType === "credit_card") {
    const spMatch = joined.match(/spend\s+\$([\d,]+)/i);
    if (spMatch) cardSpendUsd = Number(spMatch[1].replace(/,/g, ""));
  }

  let promoCode: string | null = null;
  const promoMatch = joined.match(/promo\s+code\s+([A-Z0-9_-]{3,24})/);
  if (promoMatch) promoCode = promoMatch[1];

  let qualifyingWindowDays = 90;
  const winMatch = joined.match(/within\s+(\d+)\s+days\s+of\s+(?:account\s+)?(?:opening|enrollment)/i);
  if (winMatch) {
    const n = Number(winMatch[1]);
    if (n >= 15 && n <= 365) qualifyingWindowDays = n;
  } else {
    const monthWin = joined.match(/within\s+(\d+)\s+months\s+of\s+account\s+opening/i);
    if (monthWin) qualifyingWindowDays = Number(monthWin[1]) * 30;
  }

  let expectedPayoutDaysFromOpen = qualifyingWindowDays + 45;
  const payMatch = joined.match(/payout\s*\(?within\s+(\d+)\s+days\s+from\s+account\s+opening/i);
  if (payMatch) expectedPayoutDaysFromOpen = Number(payMatch[1]);

  return {
    ddMinUsd,
    ddMinCount,
    depositMinUsd: minDepositUsd && minDepositUsd > 0 ? minDepositUsd : null,
    holdDays,
    txMinCount,
    cardSpendUsd,
    promoCode,
    qualifyingWindowDays,
    expectedPayoutDaysFromOpen,
  };
}

export function verifyRequirements(
  raw: VerifyRequirementsInputRaw,
  opts: { now?: Date } = {},
): VerifyRequirementsResult {
  const now = opts.now ?? new Date();
  const input = validateVerifyInput(raw, now);

  // Resolve exact versioned terms in effect on opened_date, falling back to live catalog
  const snap: TermSnapshot | null = getOfferAsOf(input.offer_id, input.opened_date);
  const live: Bonus | undefined = getBonusById(input.offer_id);

  if (!snap && !live) {
    throw new VerifyValidationError(`Unknown offer_id: ${input.offer_id}`, "offer_id", "not_found");
  }

  const bankOrIssuer = snap ? snap.bank_or_issuer : live!.bank_or_issuer;
  const productName = snap ? snap.product_name : live!.product_name;
  const bonusAmountUsd = snap ? snap.bonus_amount_usd : live!.bonus_amount_usd;
  const bonusType = snap ? snap.bonus_type : live!.bonus_type;
  const directDepositRequired = snap ? snap.direct_deposit_required : live!.direct_deposit_required;
  const minDepositUsd = snap ? snap.min_deposit_usd : live!.min_deposit_usd;
  const requirements = snap ? snap.requirements : live!.requirements;
  const sourceUrl = snap ? snap.source_url : live!.source_url;
  const lastVerifiedDate = snap ? snap.last_verified_date : live!.last_verified_date;
  const verMethod = snap ? snap.verification_method : live!.verification?.method ?? null;
  const verificationTier: "issuer_confirmed" | "secondary_source" | "unverified" =
    verMethod === "issuer_page"
      ? "issuer_confirmed"
      : verMethod === "aggregator_consensus"
        ? "secondary_source"
        : "unverified";

  const rules = parseRuleTargets(requirements, bonusType, directDepositRequired, minDepositUsd);
  const daysSinceOpen = diffDaysIso(input.opened_date, input.as_of_date);
  const windowEnd = addDaysIso(input.opened_date, rules.qualifyingWindowDays);
  const daysRemaining = diffDaysIso(input.as_of_date, windowEnd);
  const windowClosed = daysRemaining < 0;
  const expectedPayoutBy = addDaysIso(input.opened_date, rules.expectedPayoutDaysFromOpen);

  const checks: RequirementCheckItem[] = [];
  const outstanding: string[] = [];
  const missingEvidence: string[] = [];

  // 1. Account standing
  if (!input.account_open_in_good_standing) {
    checks.push({
      requirement_key: "account_good_standing",
      status: "failed",
      detail: "Account is not reported as open and in good standing.",
      target_value: true,
      observed_value: false,
    });
    outstanding.push("Account must remain open and in good standing until payout.");
  } else {
    checks.push({
      requirement_key: "account_good_standing",
      status: "satisfied",
      detail: "Account reported open and in good standing.",
      target_value: true,
      observed_value: true,
    });
  }

  // 2. Promo code (if terms require one)
  if (rules.promoCode) {
    if (input.promo_code_applied === true) {
      checks.push({
        requirement_key: "promo_code",
        status: "satisfied",
        detail: `Promo code ${rules.promoCode} confirmed applied.`,
        target_value: rules.promoCode,
        observed_value: true,
      });
    } else if (input.promo_code_applied === false) {
      checks.push({
        requirement_key: "promo_code",
        status: "failed",
        detail: `Required promo code ${rules.promoCode} was not applied.`,
        target_value: rules.promoCode,
        observed_value: false,
      });
      outstanding.push(`Promo code ${rules.promoCode} required at enrollment.`);
    } else {
      checks.push({
        requirement_key: "promo_code",
        status: "missing_evidence",
        detail: `Terms require promo code ${rules.promoCode}; confirm whether it was applied.`,
        target_value: rules.promoCode,
        observed_value: null,
      });
      missingEvidence.push(`Confirm promo_code_applied for ${rules.promoCode}.`);
    }
  }

  // 3. Direct deposit amount & count
  if (directDepositRequired) {
    if (rules.ddMinUsd != null) {
      if (input.qualifying_direct_deposits_usd === undefined) {
        checks.push({
          requirement_key: "direct_deposit_amount",
          status: "missing_evidence",
          detail: `Supply qualifying_direct_deposits_usd to verify $${rules.ddMinUsd} direct deposit requirement.`,
          target_value: rules.ddMinUsd,
          observed_value: null,
        });
        missingEvidence.push(`Provide qualifying_direct_deposits_usd (target $${rules.ddMinUsd}).`);
      } else if (input.qualifying_direct_deposits_usd >= rules.ddMinUsd) {
        checks.push({
          requirement_key: "direct_deposit_amount",
          status: "satisfied",
          detail: `Observed $${input.qualifying_direct_deposits_usd} meets $${rules.ddMinUsd} direct deposit threshold.`,
          target_value: rules.ddMinUsd,
          observed_value: input.qualifying_direct_deposits_usd,
        });
      } else {
        const shortfall = rules.ddMinUsd - input.qualifying_direct_deposits_usd;
        checks.push({
          requirement_key: "direct_deposit_amount",
          status: windowClosed ? "failed" : "pending",
          detail: `Observed $${input.qualifying_direct_deposits_usd} is $${shortfall} short of $${rules.ddMinUsd} threshold.`,
          target_value: rules.ddMinUsd,
          observed_value: input.qualifying_direct_deposits_usd,
        });
        outstanding.push(`Complete $${shortfall} more in qualifying direct deposits by ${windowEnd}.`);
      }
    } else if (input.direct_deposit_count === undefined && input.qualifying_direct_deposits_usd === undefined) {
      checks.push({
        requirement_key: "direct_deposit_amount",
        status: "missing_evidence",
        detail: "Offer requires a qualifying direct deposit; supply qualifying_direct_deposits_usd or direct_deposit_count.",
        target_value: true,
        observed_value: null,
      });
      missingEvidence.push("Provide qualifying_direct_deposits_usd or direct_deposit_count.");
    } else if ((input.direct_deposit_count ?? 0) > 0 || (input.qualifying_direct_deposits_usd ?? 0) > 0) {
      checks.push({
        requirement_key: "direct_deposit_amount",
        status: "satisfied",
        detail: "Qualifying direct deposit activity reported.",
        target_value: true,
        observed_value: input.qualifying_direct_deposits_usd ?? input.direct_deposit_count ?? 0,
      });
    } else {
      checks.push({
        requirement_key: "direct_deposit_amount",
        status: windowClosed ? "failed" : "pending",
        detail: "No qualifying direct deposits recorded yet.",
        target_value: true,
        observed_value: 0,
      });
      outstanding.push(`Complete qualifying direct deposit by ${windowEnd}.`);
    }

    if (rules.ddMinCount != null) {
      if (input.direct_deposit_count === undefined) {
        checks.push({
          requirement_key: "direct_deposit_count",
          status: "missing_evidence",
          detail: `Supply direct_deposit_count to verify ${rules.ddMinCount} qualifying direct deposits.`,
          target_value: rules.ddMinCount,
          observed_value: null,
        });
        missingEvidence.push(`Provide direct_deposit_count (target ${rules.ddMinCount}).`);
      } else if (input.direct_deposit_count >= rules.ddMinCount) {
        checks.push({
          requirement_key: "direct_deposit_count",
          status: "satisfied",
          detail: `Observed ${input.direct_deposit_count} direct deposits meets ${rules.ddMinCount} requirement.`,
          target_value: rules.ddMinCount,
          observed_value: input.direct_deposit_count,
        });
      } else {
        const left = rules.ddMinCount - input.direct_deposit_count;
        checks.push({
          requirement_key: "direct_deposit_count",
          status: windowClosed ? "failed" : "pending",
          detail: `${left} more qualifying direct deposit(s) needed.`,
          target_value: rules.ddMinCount,
          observed_value: input.direct_deposit_count,
        });
        outstanding.push(`Complete ${left} more qualifying direct deposit(s) by ${windowEnd}.`);
      }
    }
  }

  // 4. Opening / new-money deposit
  if (rules.depositMinUsd != null) {
    const observedDep = input.cumulative_deposits_usd ?? input.min_daily_balance_usd;
    if (observedDep === undefined) {
      checks.push({
        requirement_key: "opening_or_new_money_deposit",
        status: "missing_evidence",
        detail: `Supply cumulative_deposits_usd or min_daily_balance_usd to verify $${rules.depositMinUsd} deposit requirement.`,
        target_value: rules.depositMinUsd,
        observed_value: null,
      });
      missingEvidence.push(`Provide cumulative_deposits_usd (target $${rules.depositMinUsd}).`);
    } else if (observedDep >= rules.depositMinUsd) {
      checks.push({
        requirement_key: "opening_or_new_money_deposit",
        status: "satisfied",
        detail: `Observed $${observedDep} meets $${rules.depositMinUsd} deposit requirement.`,
        target_value: rules.depositMinUsd,
        observed_value: observedDep,
      });
    } else {
      const gap = rules.depositMinUsd - observedDep;
      checks.push({
        requirement_key: "opening_or_new_money_deposit",
        status: windowClosed ? "failed" : "pending",
        detail: `Observed $${observedDep} is $${gap} short of $${rules.depositMinUsd} deposit requirement.`,
        target_value: rules.depositMinUsd,
        observed_value: observedDep,
      });
      outstanding.push(`Deposit $${gap} more in qualifying funds by ${windowEnd}.`);
    }
  }

  // 5. Balance hold duration
  if (rules.holdDays != null) {
    if (input.balance_maintained_days === undefined) {
      checks.push({
        requirement_key: "balance_hold_duration",
        status: "missing_evidence",
        detail: `Supply balance_maintained_days to verify ${rules.holdDays}-day hold period.`,
        target_value: rules.holdDays,
        observed_value: null,
      });
      missingEvidence.push(`Provide balance_maintained_days (target ${rules.holdDays} days).`);
    } else if (input.balance_maintained_days >= rules.holdDays) {
      checks.push({
        requirement_key: "balance_hold_duration",
        status: "satisfied",
        detail: `Maintained required balance for ${input.balance_maintained_days} days (target ${rules.holdDays}).`,
        target_value: rules.holdDays,
        observed_value: input.balance_maintained_days,
      });
    } else {
      const rem = rules.holdDays - input.balance_maintained_days;
      checks.push({
        requirement_key: "balance_hold_duration",
        status: "pending",
        detail: `${rem} more day(s) of balance maintenance remaining.`,
        target_value: rules.holdDays,
        observed_value: input.balance_maintained_days,
      });
      outstanding.push(`Maintain qualifying balance for ${rem} more day(s).`);
    }
  }

  // 6. Qualifying debit / transaction count
  if (rules.txMinCount != null) {
    if (input.debit_or_qualifying_transactions_count === undefined) {
      checks.push({
        requirement_key: "qualifying_transactions",
        status: "missing_evidence",
        detail: `Supply debit_or_qualifying_transactions_count to verify ${rules.txMinCount} qualifying transactions.`,
        target_value: rules.txMinCount,
        observed_value: null,
      });
      missingEvidence.push(`Provide debit_or_qualifying_transactions_count (target ${rules.txMinCount}).`);
    } else if (input.debit_or_qualifying_transactions_count >= rules.txMinCount) {
      checks.push({
        requirement_key: "qualifying_transactions",
        status: "satisfied",
        detail: `Observed ${input.debit_or_qualifying_transactions_count} qualifying transactions meets ${rules.txMinCount} target.`,
        target_value: rules.txMinCount,
        observed_value: input.debit_or_qualifying_transactions_count,
      });
    } else {
      const left = rules.txMinCount - input.debit_or_qualifying_transactions_count;
      checks.push({
        requirement_key: "qualifying_transactions",
        status: windowClosed ? "failed" : "pending",
        detail: `${left} more qualifying transaction(s) needed.`,
        target_value: rules.txMinCount,
        observed_value: input.debit_or_qualifying_transactions_count,
      });
      outstanding.push(`Complete ${left} more qualifying transaction(s) by ${windowEnd}.`);
    }
  }

  // 7. Credit card spend threshold
  if (rules.cardSpendUsd != null) {
    if (input.card_spend_usd === undefined) {
      checks.push({
        requirement_key: "card_spend_threshold",
        status: "missing_evidence",
        detail: `Supply card_spend_usd to verify $${rules.cardSpendUsd} minimum spend requirement.`,
        target_value: rules.cardSpendUsd,
        observed_value: null,
      });
      missingEvidence.push(`Provide card_spend_usd (target $${rules.cardSpendUsd}).`);
    } else if (input.card_spend_usd >= rules.cardSpendUsd) {
      checks.push({
        requirement_key: "card_spend_threshold",
        status: "satisfied",
        detail: `Observed $${input.card_spend_usd} card spend meets $${rules.cardSpendUsd} requirement.`,
        target_value: rules.cardSpendUsd,
        observed_value: input.card_spend_usd,
      });
    } else {
      const gap = rules.cardSpendUsd - input.card_spend_usd;
      checks.push({
        requirement_key: "card_spend_threshold",
        status: windowClosed ? "failed" : "pending",
        detail: `$${gap} more in qualifying card purchases required.`,
        target_value: rules.cardSpendUsd,
        observed_value: input.card_spend_usd,
      });
      outstanding.push(`Spend $${gap} more on qualifying purchases by ${windowEnd}.`);
    }
  }

  // 8. Qualifying window status
  checks.push({
    requirement_key: "qualifying_window",
    status: windowClosed ? (outstanding.length === 0 ? "satisfied" : "failed") : "satisfied",
    detail: windowClosed
      ? `Qualifying window ended on ${windowEnd}.`
      : `${daysRemaining} day(s) remaining in qualifying window (ends ${windowEnd}).`,
    target_value: windowEnd,
    observed_value: input.as_of_date,
  });

  const hasFailed = checks.some((c) => c.status === "failed");
  const hasPending = checks.some((c) => c.status === "pending");
  const hasMissing = checks.some((c) => c.status === "missing_evidence");

  let qualificationStatus: VerifyRequirementsResult["qualification_status"];
  if (input.issuer_payout_confirmed) {
    qualificationStatus = "issuer_confirmed_payout";
  } else if (hasFailed) {
    qualificationStatus = "not_qualified";
  } else if (!hasPending && !hasMissing) {
    qualificationStatus = "inferred_qualified";
  } else if (!windowClosed && daysRemaining <= 14 && (hasPending || hasMissing)) {
    qualificationStatus = "at_risk";
  } else {
    qualificationStatus = "in_progress";
  }

  const payoutOverdue =
    !input.issuer_payout_confirmed &&
    qualificationStatus === "inferred_qualified" &&
    input.as_of_date > expectedPayoutBy;

  let payoutStatus: VerifyRequirementsResult["payout_status"];
  if (input.issuer_payout_confirmed) {
    payoutStatus = "confirmed_paid";
  } else if (qualificationStatus === "not_qualified") {
    payoutStatus = "not_applicable";
  } else if (payoutOverdue) {
    payoutStatus = "overdue";
  } else {
    payoutStatus = "pending_window";
  }

  return {
    verification_contract_version: VERIFY_CONTRACT_VERSION,
    generated_at: now.toISOString(),
    offer_id: input.offer_id,
    bank_or_issuer: bankOrIssuer,
    product_name: productName,
    bonus_amount_usd: bonusAmountUsd,
    terms_source: snap
      ? {
          kind: "historical_snapshot",
          snapshot_id: snap.snapshot_id,
          content_hash: snap.content_hash,
          effective_date: snap.effective_date,
        }
      : {
          kind: "current_catalog",
          snapshot_id: null,
          content_hash: null,
          effective_date: lastVerifiedDate,
        },
    qualification_status: qualificationStatus,
    payout_status: payoutStatus,
    requirements_checked: checks,
    outstanding_conditions: outstanding,
    missing_evidence: missingEvidence,
    deadlines: {
      opened_date: input.opened_date,
      as_of_date: input.as_of_date,
      days_since_open: daysSinceOpen,
      qualifying_window_days: rules.qualifyingWindowDays,
      qualifying_window_end_date: windowEnd,
      days_remaining_in_window: daysRemaining,
      expected_payout_days_from_open: rules.expectedPayoutDaysFromOpen,
      expected_payout_by_date: expectedPayoutBy,
      payout_overdue: payoutOverdue,
    },
    evidence: {
      source_url: sourceUrl,
      last_verified_date: lastVerifiedDate,
      verification_tier: verificationTier,
    },
    disclaimer:
      "Inferred qualification reflects supplied facts checked against tracked offer terms and is NOT an issuer-confirmed payout. Only the financial institution determines final bonus eligibility and payout.",
  };
}
