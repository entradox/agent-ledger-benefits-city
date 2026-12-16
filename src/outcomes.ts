/**
 * Benefits City — Layer 6: LEARN (Privacy-Preserving Observed Outcomes, Agent Credits & Opportunity Graph).
 *
 * Participating agents voluntarily submit privacy-preserving real-world outcome observations
 * (bonus received, bonus denied, days to payout, unexpected fees, terms changed, disputes).
 *
 * Safeguards & Flywheel:
 *   - Strict PII rejection: notes containing SSNs, emails, phone numbers, or 9+ digit
 *     account/routing sequences are rejected with 400 (never stored).
 *   - Anti-spam deduplication: one observation per (reporter_hash, offer_id, outcome_type, day).
 *   - Honest statistical confidence: labels sample sizes clearly (`insufficient_sample`,
 *     `emerging`, `established`) so agents never over-trust n=1 anecdotes.
 *   - Persistent API credit ledger keyed by hashed `agent_fingerprint`: earn 1/3/5 units per
 *     non-duplicate outcome and redeem via `X-Benefits-Agent-Credit` header on `/api/x402/*`
 *     (10 units = $0.05 route, 20 units = $0.10 route).
 *   - Structured issuer family / cooldown / combinability graph edges exposed on `/api/graph/summary`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { getBonusById, listAll } from "./db.js";
import { historyStats } from "./history.js";
import { resolveStorePath } from "./storage.js";

export const OUTCOMES_CONTRACT_VERSION = "2026-12-outcomes-v1";

export const CREDIT_PRICING_UNITS = {
  "0.05": 10,
  "0.10": 20,
} as const;

export const OUTCOME_TYPES = [
  "bonus_received",
  "bonus_denied",
  "terms_changed",
  "unexpected_fee",
  "qualification_dispute",
  "requirement_clarification",
] as const;
export type OutcomeType = (typeof OUTCOME_TYPES)[number];

export const DENIAL_REASON_CODES = [
  "prior_customer",
  "dd_not_qualifying",
  "missed_deadline",
  "balance_dropped",
  "promo_code_missing",
  "state_ineligible",
  "other",
] as const;
export type DenialReasonCode = (typeof DENIAL_REASON_CODES)[number];

export const EVIDENCE_TIERS = [
  "self_reported",
  "timestamped_fact",
  "issuer_notice_excerpt",
] as const;
export type EvidenceTier = (typeof EVIDENCE_TIERS)[number];

export interface IssuerRuleEdge {
  edge_id: string;
  issuer: string;
  family: string;
  relation: "cooldown" | "once_per_lifetime" | "mutually_exclusive_family" | "application_velocity";
  cooldown_months: number | null;
  rule_summary: string;
  applies_to_types: ("bank_account" | "savings" | "credit_card" | "brokerage")[];
}

/** Structured Financial Opportunity Graph edges capturing issuer cooldowns, family exclusions, and velocity limits. */
export const ISSUER_RULES_GRAPH: IssuerRuleEdge[] = [
  {
    edge_id: "chase-checking-cooldown-24m",
    issuer: "Chase",
    family: "chase_personal_checking",
    relation: "cooldown",
    cooldown_months: 24,
    rule_summary: "One Chase personal checking bonus per 24 months; cannot hold an open Chase checking account or have closed one within 90 days.",
    applies_to_types: ["bank_account"],
  },
  {
    edge_id: "chase-sapphire-family-48m",
    issuer: "Chase",
    family: "chase_sapphire",
    relation: "mutually_exclusive_family",
    cooldown_months: 48,
    rule_summary: "Sapphire Preferred and Sapphire Reserve share a 48-month welcome-bonus cooldown and cannot be held simultaneously.",
    applies_to_types: ["credit_card"],
  },
  {
    edge_id: "chase-5-24-velocity",
    issuer: "Chase",
    family: "chase_credit_cards",
    relation: "application_velocity",
    cooldown_months: 24,
    rule_summary: "Chase 5/24 policy typically declines personal card applications if 5+ personal cards across any issuer were opened in the past 24 months.",
    applies_to_types: ["credit_card"],
  },
  {
    edge_id: "amex-once-per-lifetime",
    issuer: "American Express",
    family: "amex_cards",
    relation: "once_per_lifetime",
    cooldown_months: null,
    rule_summary: "Amex welcome offers are generally once per lifetime per card product, with family-ladder restrictions across Green/Gold/Platinum and Blue Cash tiers.",
    applies_to_types: ["credit_card"],
  },
  {
    edge_id: "wells-fargo-checking-12m",
    issuer: "Wells Fargo",
    family: "wells_fargo_personal_checking",
    relation: "cooldown",
    cooldown_months: 12,
    rule_summary: "Wells Fargo personal checking bonuses are limited to one bonus per 12 months and exclude current Wells Fargo checking customers.",
    applies_to_types: ["bank_account"],
  },
  {
    edge_id: "citi-checking-12m",
    issuer: "Citi",
    family: "citi_personal_checking",
    relation: "cooldown",
    cooldown_months: 12,
    rule_summary: "Citi Enhanced Direct Deposit / checking bonuses exclude anyone who owned a Citi checking account within the past 365 days.",
    applies_to_types: ["bank_account"],
  },
  {
    edge_id: "citi-strata-thankyou-48m",
    issuer: "Citi",
    family: "citi_thankyou_cards",
    relation: "cooldown",
    cooldown_months: 48,
    rule_summary: "Citi Strata Premier / ThankYou family cards enforce a 48-month cooldown since receiving a prior bonus on the same product.",
    applies_to_types: ["credit_card"],
  },
  {
    edge_id: "bofa-checking-12m",
    issuer: "Bank of America",
    family: "bofa_personal_checking",
    relation: "cooldown",
    cooldown_months: 12,
    rule_summary: "Bank of America personal checking bonuses exclude anyone who held or co-owned a BofA personal checking account within the prior 12 months.",
    applies_to_types: ["bank_account"],
  },
  {
    edge_id: "usbank-checking-12m",
    issuer: "U.S. Bank",
    family: "usbank_personal_checking",
    relation: "cooldown",
    cooldown_months: 12,
    rule_summary: "U.S. Bank Smartly Checking bonuses exclude current holders and anyone who held a U.S. Bank consumer checking account in the prior 12 months.",
    applies_to_types: ["bank_account"],
  },
  {
    edge_id: "capital-one-venture-48m",
    issuer: "Capital One",
    family: "capital_one_cards",
    relation: "cooldown",
    cooldown_months: 48,
    rule_summary: "Capital One enforces a 48-month cooldown on the same card product bonus and limits approvals to 1 Capital One card per 6 months.",
    applies_to_types: ["credit_card"],
  },
  {
    edge_id: "bmo-checking-12m",
    issuer: "BMO",
    family: "bmo_personal_checking",
    relation: "cooldown",
    cooldown_months: 12,
    rule_summary: "BMO checking bonuses exclude anyone who received a BMO checking bonus or closed a BMO checking account within the past 12 months.",
    applies_to_types: ["bank_account"],
  },
  {
    edge_id: "pnc-virtual-wallet-24m",
    issuer: "PNC",
    family: "pnc_virtual_wallet",
    relation: "cooldown",
    cooldown_months: 24,
    rule_summary: "PNC Virtual Wallet bonuses exclude anyone who received a PNC checking bonus within the past 24 months or closed an account within 90 days.",
    applies_to_types: ["bank_account"],
  },
];

export class OutcomeValidationError extends Error {
  readonly code: string;
  readonly param?: string;
  constructor(message: string, param?: string, code = "invalid_param") {
    super(message);
    this.name = "OutcomeValidationError";
    this.param = param;
    this.code = code;
  }
}

export interface OutcomeSubmissionRaw {
  offer_id?: unknown;
  outcome_type?: unknown;
  days_to_payout?: unknown;
  actual_bonus_usd?: unknown;
  unexpected_fee_usd?: unknown;
  denial_reason_code?: unknown;
  evidence_tier?: unknown;
  notes?: unknown;
  agent_fingerprint?: unknown;
}

export interface OutcomeRecord {
  outcome_id: string;
  offer_id: string;
  outcome_type: OutcomeType;
  days_to_payout: number | null;
  actual_bonus_usd: number | null;
  unexpected_fee_usd: number | null;
  denial_reason_code: DenialReasonCode | null;
  evidence_tier: EvidenceTier;
  notes: string | null;
  credit_awarded_units: number;
  created_at: string;
}

export interface AgentCreditBalance {
  available_units: number;
  earned_units: number;
  redeemed_units: number;
  updated_at: string | null;
}

let _db: Database.Database | null = null;
let _dbPath: string | null = null;

function resolveOutcomesDbPath(): string {
  return resolveStorePath("OUTCOMES_DB_PATH", "outcomes-graph.sqlite");
}

function getOutcomesDb(): Database.Database {
  const target = resolveOutcomesDbPath();
  if (_db && _dbPath === target) return _db;
  if (_db) {
    try {
      _db.close();
    } catch {
      /* ignore */
    }
    _db = null;
  }
  if (target !== ":memory:") {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }
  const db = new Database(target);
  if (target !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS observed_outcomes (
      outcome_id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL,
      outcome_type TEXT NOT NULL,
      days_to_payout INTEGER,
      actual_bonus_usd REAL,
      unexpected_fee_usd REAL,
      denial_reason_code TEXT,
      evidence_tier TEXT NOT NULL,
      notes TEXT,
      reporter_hash TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      credit_awarded_units INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oo_offer ON observed_outcomes(offer_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_oo_type ON observed_outcomes(outcome_type);

    CREATE TABLE IF NOT EXISTS agent_credits (
      agent_hash TEXT PRIMARY KEY,
      earned_units INTEGER NOT NULL DEFAULT 0,
      redeemed_units INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
  _db = db;
  _dbPath = target;
  return db;
}

export function closeOutcomesStore(): void {
  if (_db) {
    try {
      _db.close();
    } catch {
      /* ignore */
    }
    _db = null;
    _dbPath = null;
  }
}

function hashAgentFingerprint(fingerprint: string): string {
  return crypto.createHash("sha256").update(`agent-credit-v1|${fingerprint.trim()}`).digest("hex").slice(0, 32);
}

function validateAgentFingerprint(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !/^[A-Za-z0-9._-]{12,128}$/.test(raw.trim())) {
    throw new OutcomeValidationError(
      "agent_fingerprint must be 12-128 chars using letters, digits, '.', '_', or '-'",
      "agent_fingerprint",
    );
  }
  return raw.trim();
}

export function getAgentCreditBalance(agentFingerprint: string): AgentCreditBalance {
  const clean = agentFingerprint.trim();
  if (!clean || !/^[A-Za-z0-9._-]{12,128}$/.test(clean)) {
    return { available_units: 0, earned_units: 0, redeemed_units: 0, updated_at: null };
  }
  const db = getOutcomesDb();
  const row = db
    .prepare(`SELECT earned_units, redeemed_units, updated_at FROM agent_credits WHERE agent_hash = ? LIMIT 1`)
    .get(hashAgentFingerprint(clean)) as { earned_units: number; redeemed_units: number; updated_at: string } | undefined;
  if (!row) {
    return { available_units: 0, earned_units: 0, redeemed_units: 0, updated_at: null };
  }
  return {
    available_units: Math.max(0, row.earned_units - row.redeemed_units),
    earned_units: row.earned_units,
    redeemed_units: row.redeemed_units,
    updated_at: row.updated_at,
  };
}

/**
 * Atomically deduct `units` from an agent's earned credit balance.
 * Returns `{ redeemed: true, remaining_units }` if sufficient balance existed, otherwise `{ redeemed: false }`.
 */
export function redeemAgentCredits(
  agentFingerprint: string,
  units: number,
  now: Date = new Date(),
): { redeemed: boolean; spent_units: number; remaining_units: number } {
  const clean = agentFingerprint.trim();
  if (!clean || !/^[A-Za-z0-9._-]{12,128}$/.test(clean) || !Number.isInteger(units) || units <= 0) {
    return { redeemed: false, spent_units: 0, remaining_units: 0 };
  }
  const db = getOutcomesDb();
  const agentHash = hashAgentFingerprint(clean);
  const ts = now.toISOString();

  const tx = db.transaction(() => {
    const row = db
      .prepare(`SELECT earned_units, redeemed_units FROM agent_credits WHERE agent_hash = ? LIMIT 1`)
      .get(agentHash) as { earned_units: number; redeemed_units: number } | undefined;
    if (!row) return { redeemed: false, spent_units: 0, remaining_units: 0 };
    const available = row.earned_units - row.redeemed_units;
    if (available < units) {
      return { redeemed: false, spent_units: 0, remaining_units: Math.max(0, available) };
    }
    db.prepare(`UPDATE agent_credits SET redeemed_units = redeemed_units + ?, updated_at = ? WHERE agent_hash = ?`)
      .run(units, ts, agentHash);
    return { redeemed: true, spent_units: units, remaining_units: available - units };
  });

  return tx();
}

const PII_PATTERNS: RegExp[] = [
  /\b\d{3}-\d{2}-\d{4}\b/, // SSN
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // email
  /\b\d{9,18}\b/, // bank account / routing / card number sequences
  /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/, // US phone number
];

function containsPii(text: string): boolean {
  return PII_PATTERNS.some((rx) => rx.test(text));
}

function median(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
}

function creditsForEvidenceTier(tier: EvidenceTier): number {
  if (tier === "issuer_notice_excerpt") return 5;
  if (tier === "timestamped_fact") return 3;
  return 1;
}

export function reportOutcome(
  raw: OutcomeSubmissionRaw,
  opts: { reporterKey?: string; now?: Date } = {},
): {
  status: "recorded" | "duplicate_ignored";
  outcome: OutcomeRecord;
  credit_awarded_units: number;
  agent_credit_balance_units?: number;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new OutcomeValidationError("Request body must be a JSON object");
  }
  if (typeof raw.offer_id !== "string" || !/^[A-Za-z0-9_-]{2,120}$/.test(raw.offer_id.trim())) {
    throw new OutcomeValidationError("offer_id is required and must be a valid offer slug", "offer_id");
  }
  const offerId = raw.offer_id.trim();
  if (!getBonusById(offerId)) {
    throw new OutcomeValidationError(`Unknown offer_id: ${offerId}`, "offer_id", "not_found");
  }

  if (typeof raw.outcome_type !== "string" || !(OUTCOME_TYPES as readonly string[]).includes(raw.outcome_type)) {
    throw new OutcomeValidationError(
      `outcome_type must be one of: ${OUTCOME_TYPES.join(", ")}`,
      "outcome_type",
    );
  }
  const outcomeType = raw.outcome_type as OutcomeType;

  let daysToPayout: number | null = null;
  if (raw.days_to_payout !== undefined && raw.days_to_payout !== null) {
    if (typeof raw.days_to_payout !== "number" || !Number.isInteger(raw.days_to_payout) || raw.days_to_payout < 0 || raw.days_to_payout > 365) {
      throw new OutcomeValidationError("days_to_payout must be an integer between 0 and 365", "days_to_payout");
    }
    daysToPayout = raw.days_to_payout;
  }

  let actualBonusUsd: number | null = null;
  if (raw.actual_bonus_usd !== undefined && raw.actual_bonus_usd !== null) {
    if (typeof raw.actual_bonus_usd !== "number" || !Number.isFinite(raw.actual_bonus_usd) || raw.actual_bonus_usd < 0) {
      throw new OutcomeValidationError("actual_bonus_usd must be a non-negative number", "actual_bonus_usd");
    }
    actualBonusUsd = raw.actual_bonus_usd;
  }

  let unexpectedFeeUsd: number | null = null;
  if (raw.unexpected_fee_usd !== undefined && raw.unexpected_fee_usd !== null) {
    if (typeof raw.unexpected_fee_usd !== "number" || !Number.isFinite(raw.unexpected_fee_usd) || raw.unexpected_fee_usd < 0) {
      throw new OutcomeValidationError("unexpected_fee_usd must be a non-negative number", "unexpected_fee_usd");
    }
    unexpectedFeeUsd = raw.unexpected_fee_usd;
  }

  let denialReasonCode: DenialReasonCode | null = null;
  if (raw.denial_reason_code !== undefined && raw.denial_reason_code !== null && raw.denial_reason_code !== "") {
    if (typeof raw.denial_reason_code !== "string" || !(DENIAL_REASON_CODES as readonly string[]).includes(raw.denial_reason_code)) {
      throw new OutcomeValidationError(
        `denial_reason_code must be one of: ${DENIAL_REASON_CODES.join(", ")}`,
        "denial_reason_code",
      );
    }
    denialReasonCode = raw.denial_reason_code as DenialReasonCode;
  }

  const evidenceTierRaw = raw.evidence_tier ?? "self_reported";
  if (typeof evidenceTierRaw !== "string" || !(EVIDENCE_TIERS as readonly string[]).includes(evidenceTierRaw)) {
    throw new OutcomeValidationError(
      `evidence_tier must be one of: ${EVIDENCE_TIERS.join(", ")}`,
      "evidence_tier",
    );
  }
  const evidenceTier = evidenceTierRaw as EvidenceTier;

  let notes: string | null = null;
  if (raw.notes !== undefined && raw.notes !== null && raw.notes !== "") {
    if (typeof raw.notes !== "string") {
      throw new OutcomeValidationError("notes must be a string", "notes");
    }
    const trimmed = raw.notes.trim();
    if (trimmed.length > 280) {
      throw new OutcomeValidationError("notes must be 280 characters or fewer", "notes");
    }
    if (containsPii(trimmed)) {
      throw new OutcomeValidationError(
        "notes must not contain PII (SSN, email, phone, or 9+ digit account/routing numbers)",
        "notes",
        "pii_rejected",
      );
    }
    notes = trimmed;
  }

  const agentFingerprint = validateAgentFingerprint(raw.agent_fingerprint);

  const now = opts.now ?? new Date();
  const createdAt = now.toISOString();
  const day = createdAt.slice(0, 10);
  const reporterSeed = agentFingerprint ?? opts.reporterKey ?? "anonymous";
  const reporterHash = crypto
    .createHash("sha256")
    .update(`${day}|${reporterSeed}`)
    .digest("hex")
    .slice(0, 24);
  const dedupeKey = crypto
    .createHash("sha256")
    .update(`${reporterHash}|${offerId}|${outcomeType}|${day}`)
    .digest("hex")
    .slice(0, 32);

  const db = getOutcomesDb();
  const existing = db
    .prepare(`SELECT * FROM observed_outcomes WHERE dedupe_key = ? LIMIT 1`)
    .get(dedupeKey) as Record<string, unknown> | undefined;

  if (existing) {
    return {
      status: "duplicate_ignored",
      outcome: {
        outcome_id: String(existing.outcome_id),
        offer_id: String(existing.offer_id),
        outcome_type: String(existing.outcome_type) as OutcomeType,
        days_to_payout: existing.days_to_payout == null ? null : Number(existing.days_to_payout),
        actual_bonus_usd: existing.actual_bonus_usd == null ? null : Number(existing.actual_bonus_usd),
        unexpected_fee_usd: existing.unexpected_fee_usd == null ? null : Number(existing.unexpected_fee_usd),
        denial_reason_code: existing.denial_reason_code == null ? null : (String(existing.denial_reason_code) as DenialReasonCode),
        evidence_tier: String(existing.evidence_tier) as EvidenceTier,
        notes: existing.notes == null ? null : String(existing.notes),
        credit_awarded_units: Number(existing.credit_awarded_units),
        created_at: String(existing.created_at),
      },
      credit_awarded_units: 0,
      ...(agentFingerprint ? { agent_credit_balance_units: getAgentCreditBalance(agentFingerprint).available_units } : {}),
    };
  }

  const outcomeId = `out_${crypto.randomBytes(8).toString("hex")}`;
  const creditUnits = creditsForEvidenceTier(evidenceTier);

  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO observed_outcomes (
        outcome_id, offer_id, outcome_type, days_to_payout, actual_bonus_usd,
        unexpected_fee_usd, denial_reason_code, evidence_tier, notes,
        reporter_hash, dedupe_key, credit_awarded_units, created_at
      ) VALUES (
        @outcome_id, @offer_id, @outcome_type, @days_to_payout, @actual_bonus_usd,
        @unexpected_fee_usd, @denial_reason_code, @evidence_tier, @notes,
        @reporter_hash, @dedupe_key, @credit_awarded_units, @created_at
      )
    `).run({
      outcome_id: outcomeId,
      offer_id: offerId,
      outcome_type: outcomeType,
      days_to_payout: daysToPayout,
      actual_bonus_usd: actualBonusUsd,
      unexpected_fee_usd: unexpectedFeeUsd,
      denial_reason_code: denialReasonCode,
      evidence_tier: evidenceTier,
      notes,
      reporter_hash: reporterHash,
      dedupe_key: dedupeKey,
      credit_awarded_units: creditUnits,
      created_at: createdAt,
    });

    if (agentFingerprint) {
      const agentHash = hashAgentFingerprint(agentFingerprint);
      db.prepare(`
        INSERT INTO agent_credits (agent_hash, earned_units, redeemed_units, updated_at)
        VALUES (?, ?, 0, ?)
        ON CONFLICT(agent_hash) DO UPDATE SET
          earned_units = earned_units + excluded.earned_units,
          updated_at = excluded.updated_at
      `).run(agentHash, creditUnits, createdAt);
    }
  });
  tx();

  return {
    status: "recorded",
    outcome: {
      outcome_id: outcomeId,
      offer_id: offerId,
      outcome_type: outcomeType,
      days_to_payout: daysToPayout,
      actual_bonus_usd: actualBonusUsd,
      unexpected_fee_usd: unexpectedFeeUsd,
      denial_reason_code: denialReasonCode,
      evidence_tier: evidenceTier,
      notes,
      credit_awarded_units: creditUnits,
      created_at: createdAt,
    },
    credit_awarded_units: creditUnits,
    ...(agentFingerprint ? { agent_credit_balance_units: getAgentCreditBalance(agentFingerprint).available_units } : {}),
  };
}

export function getOfferOutcomeStats(offerId: string) {
  const db = getOutcomesDb();
  const rows = db
    .prepare(`SELECT * FROM observed_outcomes WHERE offer_id = ? ORDER BY created_at DESC`)
    .all(offerId) as Record<string, unknown>[];

  const received = rows.filter((r) => r.outcome_type === "bonus_received");
  const denied = rows.filter((r) => r.outcome_type === "bonus_denied");
  const payoutResolved = received.length + denied.length;
  const payoutRatePct =
    payoutResolved > 0 ? Math.round((received.length / payoutResolved) * 1000) / 10 : null;

  const daysList = received
    .map((r) => (r.days_to_payout == null ? null : Number(r.days_to_payout)))
    .filter((n): n is number => n !== null);

  const denialReasons: Record<string, number> = {};
  for (const r of denied) {
    const code = r.denial_reason_code ? String(r.denial_reason_code) : "unspecified";
    denialReasons[code] = (denialReasons[code] ?? 0) + 1;
  }

  const unexpectedFeeReports = rows.filter((r) => r.outcome_type === "unexpected_fee").length;
  const termsChangedReports = rows.filter((r) => r.outcome_type === "terms_changed").length;

  const sampleConfidence: "insufficient_sample" | "emerging" | "established" =
    rows.length >= 20 ? "established" : rows.length >= 5 ? "emerging" : "insufficient_sample";

  return {
    outcomes_contract_version: OUTCOMES_CONTRACT_VERSION,
    offer_id: offerId,
    total_observations: rows.length,
    sample_confidence: sampleConfidence,
    bonus_received_count: received.length,
    bonus_denied_count: denied.length,
    observed_payout_rate_pct: payoutRatePct,
    median_days_to_payout: median(daysList),
    denial_reason_breakdown: denialReasons,
    unexpected_fee_reports: unexpectedFeeReports,
    terms_changed_reports: termsChangedReports,
    last_observed_at: rows.length > 0 ? String(rows[0].created_at) : null,
  };
}

export function getOpportunityGraphSummary() {
  const db = getOutcomesDb();
  const rows = db.prepare(`SELECT * FROM observed_outcomes`).all() as Record<string, unknown>[];
  const creditSummary = db
    .prepare(`SELECT COUNT(*) AS agents, COALESCE(SUM(earned_units), 0) AS earned, COALESCE(SUM(redeemed_units), 0) AS redeemed FROM agent_credits`)
    .get() as { agents: number; earned: number; redeemed: number };
  const hist = historyStats();
  const activeOffers = listAll().filter((b) => b.status !== "expired");

  const byType: Record<string, number> = {};
  const denialReasons: Record<string, number> = {};
  const payoutDays: number[] = [];
  const distinctOffersWithOutcomes = new Set<string>();
  let totalCreditsAwarded = 0;

  for (const r of rows) {
    const t = String(r.outcome_type);
    byType[t] = (byType[t] ?? 0) + 1;
    distinctOffersWithOutcomes.add(String(r.offer_id));
    totalCreditsAwarded += Number(r.credit_awarded_units ?? 0);
    if (t === "bonus_received" && r.days_to_payout != null) {
      payoutDays.push(Number(r.days_to_payout));
    }
    if (t === "bonus_denied" && r.denial_reason_code) {
      const code = String(r.denial_reason_code);
      denialReasons[code] = (denialReasons[code] ?? 0) + 1;
    }
  }

  return {
    graph_version: "2026-12-opportunity-graph-v2",
    generated_at: new Date().toISOString(),
    nodes: {
      active_offers: activeOffers.length,
      immutable_term_snapshots: hist.total_snapshots,
      offers_with_history: hist.tracked_offers,
      saved_decisions: hist.saved_decisions,
      observed_outcomes_total: rows.length,
      offers_with_observed_outcomes: distinctOffersWithOutcomes.size,
      issuer_rule_edges: ISSUER_RULES_GRAPH.length,
    },
    issuer_rules_graph: ISSUER_RULES_GRAPH,
    observed_intelligence: {
      by_outcome_type: byType,
      median_days_to_payout_all_offers: median(payoutDays),
      top_denial_reasons: Object.entries(denialReasons)
        .sort((a, b) => b[1] - a[1])
        .map(([reason_code, count]) => ({ reason_code, count })),
      total_api_credit_units_awarded: totalCreditsAwarded,
      agent_credit_ledger: {
        registered_agents: creditSummary.agents,
        total_earned_units: creditSummary.earned,
        total_redeemed_units: creditSummary.redeemed,
        redemption_rates_units: CREDIT_PRICING_UNITS,
      },
    },
    privacy_guarantees: {
      pii_rejected_at_ingest: true,
      daily_rotating_reporter_hash: true,
      hashed_agent_credit_keys: true,
      anti_spam_dedupe_enabled: true,
    },
  };
}
