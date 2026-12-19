/**
 * Benefits City — Cloudflare D1 Free Tier Async Storage Adapter.
 *
 * Replaces `better-sqlite3` when running on Cloudflare Workers Free tier (V8 isolates).
 * Uses `env.DB` (Cloudflare D1) when bound, and falls back gracefully to in-memory isolate
 * state when `env.DB` is not yet attached (so every endpoint works out of the box even
 * before `wrangler d1 create`).
 */
import { BONUS_TYPES, isUsStateCode } from "./contract.js";
import { getBonusById, listAll } from "./db.js";
import type { BonusType } from "./types.js";

/** Minimal Cloudflare D1 interface so TypeScript compiles cleanly without @cloudflare/workers-types. */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number; last_row_id?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatement;
}

export const WORKER_CREDIT_PRICING_UNITS = { "0.05": 10, "0.10": 20 } as const;

export const WORKER_OUTCOME_TYPES = [
  "bonus_received",
  "bonus_denied",
  "terms_changed",
  "unexpected_fee",
  "qualification_dispute",
  "requirement_clarification",
] as const;

export const WORKER_DENIAL_REASONS = [
  "prior_customer",
  "dd_not_qualifying",
  "missed_deadline",
  "balance_dropped",
  "promo_code_missing",
  "state_ineligible",
  "other",
] as const;

export const WORKER_EVIDENCE_TIERS = [
  "self_reported",
  "timestamped_fact",
  "issuer_notice_excerpt",
] as const;

export const WORKER_CANDIDATE_STATUSES = [
  "pending_verification",
  "verified_promoted",
  "rejected",
] as const;

export const WORKER_ISSUER_RULES_GRAPH = [
  { edge_id: "chase-checking-cooldown-24m", issuer: "Chase", family: "chase_personal_checking", relation: "cooldown", cooldown_months: 24, applies_to_types: ["bank_account"], rule_summary: "One Chase personal checking bonus per 24 months; excludes current holders and accounts closed within 90 days." },
  { edge_id: "chase-sapphire-family-48m", issuer: "Chase", family: "chase_sapphire", relation: "mutually_exclusive_family", cooldown_months: 48, applies_to_types: ["credit_card"], rule_summary: "Sapphire Preferred and Sapphire Reserve share a 48-month welcome-bonus cooldown." },
  { edge_id: "chase-5-24-velocity", issuer: "Chase", family: "chase_credit_cards", relation: "application_velocity", cooldown_months: 24, applies_to_types: ["credit_card"], rule_summary: "Chase 5/24 policy typically declines personal card applications if 5+ personal cards were opened in 24 months." },
  { edge_id: "amex-once-per-lifetime", issuer: "American Express", family: "amex_cards", relation: "once_per_lifetime", cooldown_months: null, applies_to_types: ["credit_card"], rule_summary: "Amex welcome offers are generally once per lifetime per card product with family-ladder rules." },
  { edge_id: "wells-fargo-checking-12m", issuer: "Wells Fargo", family: "wells_fargo_personal_checking", relation: "cooldown", cooldown_months: 12, applies_to_types: ["bank_account"], rule_summary: "Wells Fargo personal checking bonuses are limited to one bonus per 12 months." },
  { edge_id: "citi-checking-12m", issuer: "Citi", family: "citi_personal_checking", relation: "cooldown", cooldown_months: 12, applies_to_types: ["bank_account"], rule_summary: "Citi checking bonuses exclude anyone who owned a Citi checking account within the past 365 days." },
  { edge_id: "citi-strata-thankyou-48m", issuer: "Citi", family: "citi_thankyou_cards", relation: "cooldown", cooldown_months: 48, applies_to_types: ["credit_card"], rule_summary: "Citi Strata / ThankYou cards enforce a 48-month cooldown per product." },
  { edge_id: "bofa-checking-12m", issuer: "Bank of America", family: "bofa_personal_checking", relation: "cooldown", cooldown_months: 12, applies_to_types: ["bank_account"], rule_summary: "Bank of America personal checking bonuses exclude anyone who held a BofA checking account in the prior 12 months." },
  { edge_id: "usbank-checking-12m", issuer: "U.S. Bank", family: "usbank_personal_checking", relation: "cooldown", cooldown_months: 12, applies_to_types: ["bank_account"], rule_summary: "U.S. Bank checking bonuses exclude current holders and prior 12-month consumer checking customers." },
  { edge_id: "capital-one-venture-48m", issuer: "Capital One", family: "capital_one_cards", relation: "cooldown", cooldown_months: 48, applies_to_types: ["credit_card"], rule_summary: "Capital One enforces a 48-month same-product cooldown and 1 card per 6 months cadence." },
  { edge_id: "bmo-checking-12m", issuer: "BMO", family: "bmo_personal_checking", relation: "cooldown", cooldown_months: 12, applies_to_types: ["bank_account"], rule_summary: "BMO checking bonuses exclude anyone who received a BMO checking bonus or closed an account within 12 months." },
  { edge_id: "pnc-virtual-wallet-24m", issuer: "PNC", family: "pnc_virtual_wallet", relation: "cooldown", cooldown_months: 24, applies_to_types: ["bank_account"], rule_summary: "PNC Virtual Wallet bonuses exclude anyone who received a PNC checking bonus within 24 months." },
] as const;

export class WorkerValidationError extends Error {
  readonly code: string;
  readonly param?: string;
  readonly status: number;
  constructor(message: string, param?: string, code = "invalid_param", status = 400) {
    super(message);
    this.name = "WorkerValidationError";
    this.param = param;
    this.code = code;
    this.status = status;
  }
}

const PII_PATTERNS: RegExp[] = [
  /\b\d{3}-\d{2}-\d{4}\b/,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  /\b\d{9,18}\b/,
  /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/,
];

function containsPii(text: string): boolean {
  return PII_PATTERNS.some((rx) => rx.test(text));
}

async function sha256Hex(input: string, len = 32): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, len);
}

function randomHex(bytes = 8): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---- In-memory fallback when env.DB is not yet bound ---- */
const memCandidates = new Map<string, Record<string, unknown>>();
const memOutcomes = new Map<string, Record<string, unknown>>();
const memCredits = new Map<string, { earned: number; redeemed: number; updated_at: string }>();
const memDecisions = new Map<string, { decision_id: string; created_at: string; terms_cursor: number; horizon_days: number; opportunity_cost_apy_pct: number; offer_ids: string[] }>();
const memSnapshots: {
  snapshot_id: number;
  offer_id: string;
  captured_at: string;
  captured_date: string;
  terms_hash: string;
  bonus_amount_usd: number;
  status: string;
  expiry_date: string | null;
  last_verified_date: string | null;
  source_url: string | null;
  snapshot_json: string;
}[] = [];
const memTraffic: { ts: string; kind: string; surface: string; agent_family: string }[] = [];

export type IntentStage = "discovery" | "lookup" | "decision" | "loop_closing";
export type IntentProtocol = "mcp" | "rest" | "x402" | "html";
export type IntentPaymentOutcome = "free" | "challenge_402" | "settled_x402" | "settled_credit" | "error";

export interface IntentEventRecord {
  ts: string;
  day: string;
  session_hash: string;
  agent_family: string;
  stage: IntentStage;
  protocol: IntentProtocol;
  action: string;
  query_summary: string | null;
  result_count: number | null;
  http_status: number;
  payment_outcome: IntentPaymentOutcome | null;
}

const memIntentEvents: IntentEventRecord[] = [];

export function getWorkerIntentEventsForTest(): readonly IntentEventRecord[] {
  return memIntentEvents;
}

export function resetWorkerMemoryForTest(): void {
  memCandidates.clear();
  memOutcomes.clear();
  memCredits.clear();
  memDecisions.clear();
  memSnapshots.length = 0;
  memTraffic.length = 0;
  memIntentEvents.length = 0;
}

/* ---- Layer 4: Historical Term Snapshots & Decision Invalidation ---- */
export async function d1RecordTermSnapshot(
  db: D1DatabaseLike | undefined,
  params: {
    offer_id: string;
    terms_hash: string;
    bonus_amount_usd: number;
    status: string;
    expiry_date?: string | null;
    last_verified_date?: string | null;
    source_url?: string | null;
    snapshot_json?: string;
    captured_date?: string;
  },
): Promise<{ inserted: boolean; snapshot_id: number }> {
  const now = new Date().toISOString();
  const capturedDate = params.captured_date ?? now.slice(0, 10);
  const snapJson = params.snapshot_json ?? JSON.stringify({ offer_id: params.offer_id, bonus_amount_usd: params.bonus_amount_usd, status: params.status, expiry_date: params.expiry_date ?? null });

  if (!db) {
    const prev = [...memSnapshots].reverse().find((s) => s.offer_id === params.offer_id);
    if (prev && prev.terms_hash === params.terms_hash) {
      return { inserted: false, snapshot_id: prev.snapshot_id };
    }
    const nextId = memSnapshots.length + 1;
    memSnapshots.push({
      snapshot_id: nextId,
      offer_id: params.offer_id,
      captured_at: now,
      captured_date: capturedDate,
      terms_hash: params.terms_hash,
      bonus_amount_usd: params.bonus_amount_usd,
      status: params.status,
      expiry_date: params.expiry_date ?? null,
      last_verified_date: params.last_verified_date ?? null,
      source_url: params.source_url ?? null,
      snapshot_json: snapJson,
    });
    return { inserted: true, snapshot_id: nextId };
  }

  const prev = await db
    .prepare(`SELECT snapshot_id, terms_hash FROM term_snapshots WHERE offer_id = ? ORDER BY snapshot_id DESC LIMIT 1`)
    .bind(params.offer_id)
    .first<{ snapshot_id: number; terms_hash: string }>();
  if (prev && prev.terms_hash === params.terms_hash) {
    return { inserted: false, snapshot_id: Number(prev.snapshot_id) };
  }
  const res = await db
    .prepare(
      `INSERT INTO term_snapshots (
        offer_id, captured_at, captured_date, terms_hash, bonus_amount_usd,
        status, expiry_date, last_verified_date, source_url, snapshot_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      params.offer_id,
      now,
      capturedDate,
      params.terms_hash,
      params.bonus_amount_usd,
      params.status,
      params.expiry_date ?? null,
      params.last_verified_date ?? null,
      params.source_url ?? null,
      snapJson,
    )
    .run();
  return { inserted: true, snapshot_id: Number(res.meta?.last_row_id ?? 0) };
}

export async function d1GetOfferHistory(db: D1DatabaseLike | undefined, offerId: string) {
  if (!db) {
    const rows = memSnapshots.filter((s) => s.offer_id === offerId);
    return { offer_id: offerId, snapshot_count: rows.length, snapshots: rows };
  }
  const res = await db
    .prepare(
      `SELECT snapshot_id, offer_id, captured_at, captured_date, terms_hash,
              bonus_amount_usd, status, expiry_date, last_verified_date, source_url
       FROM term_snapshots WHERE offer_id = ? ORDER BY snapshot_id DESC LIMIT 50`,
    )
    .bind(offerId)
    .all();
  return { offer_id: offerId, snapshot_count: res.results.length, snapshots: res.results };
}

export async function d1GetMaterialChanges(
  db: D1DatabaseLike | undefined,
  opts: { sinceDate?: string; afterSnapshotId?: number; decisionId?: string } = {},
) {
  type SnapRow = {
    snapshot_id: number;
    offer_id: string;
    captured_at: string;
    captured_date: string;
    terms_hash: string;
    bonus_amount_usd: number;
    status: string;
    expiry_date: string | null;
  };
  let allSnaps: SnapRow[];
  let decisions: { decision_id: string; terms_cursor: number; offer_ids: string[] }[];

  if (!db) {
    allSnaps = memSnapshots.map((s) => ({
      snapshot_id: s.snapshot_id,
      offer_id: s.offer_id,
      captured_at: s.captured_at,
      captured_date: s.captured_date,
      terms_hash: s.terms_hash,
      bonus_amount_usd: s.bonus_amount_usd,
      status: s.status,
      expiry_date: s.expiry_date,
    }));
    decisions = [...memDecisions.values()].map((d) => ({
      decision_id: d.decision_id,
      terms_cursor: d.terms_cursor,
      offer_ids: d.offer_ids,
    }));
  } else {
    const sRes = await db
      .prepare(
        `SELECT snapshot_id, offer_id, captured_at, captured_date, terms_hash,
                bonus_amount_usd, status, expiry_date
         FROM term_snapshots ORDER BY snapshot_id ASC`,
      )
      .all<SnapRow>();
    allSnaps = sRes.results.map((r) => ({ ...r, snapshot_id: Number(r.snapshot_id), bonus_amount_usd: Number(r.bonus_amount_usd) }));
    const dRes = await db
      .prepare(`SELECT decision_id, terms_cursor, offer_ids_json FROM saved_decisions ORDER BY created_at DESC LIMIT 200`)
      .all<{ decision_id: string; terms_cursor: number; offer_ids_json: string }>();
    decisions = dRes.results.map((d) => ({
      decision_id: d.decision_id,
      terms_cursor: Number(d.terms_cursor),
      offer_ids: JSON.parse(String(d.offer_ids_json || "[]")),
    }));
  }

  const cursor = allSnaps.length > 0 ? allSnaps[allSnaps.length - 1].snapshot_id : 0;
  const latestByOffer = new Map<string, SnapRow>();
  const changes: {
    snapshot_id: number;
    offer_id: string;
    captured_date: string;
    change_type: string;
    previous_bonus_usd: number;
    current_bonus_usd: number;
    previous_status: string;
    current_status: string;
    previous_expiry: string | null;
    current_expiry: string | null;
  }[] = [];

  for (const snap of allSnaps) {
    const prev = latestByOffer.get(snap.offer_id);
    if (prev && prev.terms_hash !== snap.terms_hash) {
      const afterSnapOk = opts.afterSnapshotId === undefined || snap.snapshot_id > opts.afterSnapshotId;
      const sinceOk = !opts.sinceDate || snap.captured_date >= opts.sinceDate;
      if (afterSnapOk && sinceOk) {
        let changeType = "terms_updated";
        if (prev.status !== snap.status && snap.status === "expired") changeType = "offer_expired";
        else if (prev.bonus_amount_usd !== snap.bonus_amount_usd) changeType = "bonus_amount_changed";
        else if (prev.expiry_date !== snap.expiry_date) changeType = "expiry_changed";
        changes.push({
          snapshot_id: snap.snapshot_id,
          offer_id: snap.offer_id,
          captured_date: snap.captured_date,
          change_type: changeType,
          previous_bonus_usd: prev.bonus_amount_usd,
          current_bonus_usd: snap.bonus_amount_usd,
          previous_status: prev.status,
          current_status: snap.status,
          previous_expiry: prev.expiry_date,
          current_expiry: snap.expiry_date,
        });
      }
    }
    latestByOffer.set(snap.offer_id, snap);
  }

  const changedOfferIds = new Set(changes.map((c) => c.offer_id));
  const affectedDecisionIds = decisions
    .filter((d) => {
      const relevant = changes.some((c) => c.snapshot_id > d.terms_cursor && d.offer_ids.includes(c.offer_id));
      return relevant || (opts.sinceDate !== undefined && d.offer_ids.some((id) => changedOfferIds.has(id)));
    })
    .map((d) => d.decision_id);

  let decisionInvalidated: boolean | undefined;
  if (opts.decisionId) {
    const target = decisions.find((d) => d.decision_id === opts.decisionId);
    decisionInvalidated = target
      ? changes.some((c) => c.snapshot_id > target.terms_cursor && target.offer_ids.includes(c.offer_id))
      : false;
  }

  return {
    cursor,
    has_material_changes: changes.length > 0,
    change_count: changes.length,
    affected_decision_ids: affectedDecisionIds,
    ...(opts.decisionId ? { decision_id: opts.decisionId, decision_invalidated: decisionInvalidated } : {}),
    changes,
  };
}

/* ---- Decisions ---- */
export async function d1SaveDecision(
  db: D1DatabaseLike | undefined,
  params: { decision_id: string; terms_cursor: number; horizon_days: number; opportunity_cost_apy_pct: number; offer_ids: string[] },
): Promise<void> {
  const now = new Date().toISOString();
  if (!db) {
    memDecisions.set(params.decision_id, { ...params, created_at: now });
    return;
  }
  await db
    .prepare(
      `INSERT OR REPLACE INTO saved_decisions (decision_id, created_at, terms_cursor, horizon_days, opportunity_cost_apy_pct, offer_ids_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(params.decision_id, now, params.terms_cursor, params.horizon_days, params.opportunity_cost_apy_pct, JSON.stringify(params.offer_ids))
    .run();
}

/* ---- Universal Candidate Intake Queue ---- */
export async function d1SubmitCandidate(
  db: D1DatabaseLike | undefined,
  raw: Record<string, unknown>,
): Promise<{
  status: "queued_for_verification" | "already_tracked" | "duplicate_queued";
  existing_offer_id?: string;
  candidate?: Record<string, unknown>;
  auto_publish_allowed: false;
  message: string;
}> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkerValidationError("Request body must be a JSON object");
  }
  const bank = typeof raw.bank_or_issuer === "string" ? raw.bank_or_issuer.trim() : "";
  if (bank.length < 2 || bank.length > 100) {
    throw new WorkerValidationError("bank_or_issuer must be 2-100 characters", "bank_or_issuer");
  }
  const product = typeof raw.product_name === "string" ? raw.product_name.trim() : "";
  if (product.length < 2 || product.length > 140) {
    throw new WorkerValidationError("product_name must be 2-140 characters", "product_name");
  }
  const btype = typeof raw.bonus_type === "string" ? raw.bonus_type.trim() : "";
  if (!(BONUS_TYPES as readonly string[]).includes(btype)) {
    throw new WorkerValidationError(`bonus_type must be one of: ${BONUS_TYPES.join(", ")}`, "bonus_type");
  }
  const amount = raw.bonus_amount_usd;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 100_000) {
    throw new WorkerValidationError("bonus_amount_usd must be a finite number between 0 and 100000", "bonus_amount_usd");
  }
  const urlRaw = typeof raw.source_url === "string" ? raw.source_url.trim() : "";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlRaw);
  } catch {
    throw new WorkerValidationError("source_url must be a valid HTTPS URL", "source_url");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new WorkerValidationError("source_url must use https://", "source_url");
  }

  let states: string | string[] = "nationwide";
  if (raw.states_available !== undefined && raw.states_available !== null) {
    if (raw.states_available === "nationwide") {
      states = "nationwide";
    } else if (
      Array.isArray(raw.states_available) &&
      raw.states_available.length > 0 &&
      raw.states_available.every((s) => typeof s === "string" && isUsStateCode(s.trim()))
    ) {
      states = [...new Set(raw.states_available.map((s) => (s as string).trim().toUpperCase()))].sort();
    } else {
      throw new WorkerValidationError('states_available must be "nationwide" or a non-empty array of 2-letter US state codes', "states_available");
    }
  }

  let notes: string | null = null;
  if (raw.notes !== undefined && raw.notes !== null && raw.notes !== "") {
    if (typeof raw.notes !== "string" || raw.notes.trim().length > 280) {
      throw new WorkerValidationError("notes must be a string <= 280 chars", "notes");
    }
    if (containsPii(raw.notes)) {
      throw new WorkerValidationError("notes must not contain PII", "notes", "pii_rejected");
    }
    notes = raw.notes.trim();
  }

  const submittedBy = typeof raw.submitted_by === "string" && raw.submitted_by.trim() ? raw.submitted_by.trim().slice(0, 80) : null;

  const existingLive = listAll().find(
    (b) =>
      b.bank_or_issuer.toLowerCase() === bank.toLowerCase() &&
      b.product_name.toLowerCase() === product.toLowerCase(),
  );
  if (existingLive) {
    return {
      status: "already_tracked",
      existing_offer_id: existingLive.id,
      auto_publish_allowed: false,
      message: `Offer is already tracked in the live verified registry as '${existingLive.id}'.`,
    };
  }

  const dedupeKey = await sha256Hex(`${bank.toLowerCase()}|${product.toLowerCase()}|${btype}`, 32);

  if (!db) {
    const dup = memCandidates.get(dedupeKey);
    if (dup) {
      return {
        status: "duplicate_queued",
        candidate: dup,
        auto_publish_allowed: false,
        message: "Candidate is already in the verification queue.",
      };
    }
    const candidate = {
      candidate_id: `cand_${randomHex(6)}`,
      bank_or_issuer: bank,
      product_name: product,
      bonus_type: btype as BonusType,
      bonus_amount_usd: amount,
      source_url: parsedUrl.toString(),
      states_available: states,
      notes,
      submitted_by: submittedBy,
      status: "pending_verification",
      created_at: new Date().toISOString(),
    };
    memCandidates.set(dedupeKey, candidate);
    return {
      status: "queued_for_verification",
      candidate,
      auto_publish_allowed: false,
      message: "Candidate queued for issuer verification. Never auto-published until verified.",
    };
  }

  const dupRow = await db
    .prepare(`SELECT * FROM opportunity_candidates WHERE dedupe_key = ? LIMIT 1`)
    .bind(dedupeKey)
    .first();
  if (dupRow) {
    return {
      status: "duplicate_queued",
      candidate: {
        ...dupRow,
        states_available: JSON.parse(String(dupRow.states_available)),
      },
      auto_publish_allowed: false,
      message: "Candidate is already in the verification queue.",
    };
  }

  const candidateId = `cand_${randomHex(6)}`;
  const createdAt = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO opportunity_candidates (
        candidate_id, bank_or_issuer, product_name, bonus_type, bonus_amount_usd,
        source_url, states_available, notes, submitted_by, status, dedupe_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_verification', ?, ?)`,
    )
    .bind(candidateId, bank, product, btype, amount, parsedUrl.toString(), JSON.stringify(states), notes, submittedBy, dedupeKey, createdAt)
    .run();

  return {
    status: "queued_for_verification",
    candidate: {
      candidate_id: candidateId,
      bank_or_issuer: bank,
      product_name: product,
      bonus_type: btype,
      bonus_amount_usd: amount,
      source_url: parsedUrl.toString(),
      states_available: states,
      notes,
      submitted_by: submittedBy,
      status: "pending_verification",
      created_at: createdAt,
    },
    auto_publish_allowed: false,
    message: "Candidate queued for issuer verification. Never auto-published until verified.",
  };
}

export async function d1ListCandidates(
  db: D1DatabaseLike | undefined,
  status?: string,
): Promise<{
  total_queued: number;
  pending_verification_count: number;
  candidates: Record<string, unknown>[];
  auto_publish_allowed: false;
}> {
  if (!db) {
    const all = [...memCandidates.values()];
    const filtered = status ? all.filter((c) => c.status === status) : all;
    return {
      total_queued: all.length,
      pending_verification_count: all.filter((c) => c.status === "pending_verification").length,
      candidates: filtered,
      auto_publish_allowed: false,
    };
  }
  const allRes = await db.prepare(`SELECT status FROM opportunity_candidates`).all<{ status: string }>();
  const rows = status
    ? (await db.prepare(`SELECT * FROM opportunity_candidates WHERE status = ? ORDER BY created_at DESC LIMIT 100`).bind(status).all()).results
    : (await db.prepare(`SELECT * FROM opportunity_candidates ORDER BY created_at DESC LIMIT 100`).all()).results;
  return {
    total_queued: allRes.results.length,
    pending_verification_count: allRes.results.filter((r) => r.status === "pending_verification").length,
    candidates: rows.map((r) => ({ ...r, states_available: JSON.parse(String(r.states_available)) })),
    auto_publish_allowed: false,
  };
}

/* ---- Layer 6 Outcomes & Redeemable Agent Credits ---- */
function creditsForTier(tier: string): number {
  if (tier === "issuer_notice_excerpt") return 5;
  if (tier === "timestamped_fact") return 3;
  return 1;
}

export async function d1GetAgentCreditBalance(
  db: D1DatabaseLike | undefined,
  fingerprint: string,
): Promise<{ available_units: number; earned_units: number; redeemed_units: number; updated_at: string | null }> {
  const clean = fingerprint.trim();
  if (!clean || !/^[A-Za-z0-9._-]{12,128}$/.test(clean)) {
    return { available_units: 0, earned_units: 0, redeemed_units: 0, updated_at: null };
  }
  const agentHash = await sha256Hex(`agent-credit-v1|${clean}`, 32);
  if (!db) {
    const entry = memCredits.get(agentHash);
    if (!entry) return { available_units: 0, earned_units: 0, redeemed_units: 0, updated_at: null };
    return {
      available_units: Math.max(0, entry.earned - entry.redeemed),
      earned_units: entry.earned,
      redeemed_units: entry.redeemed,
      updated_at: entry.updated_at,
    };
  }
  const row = await db
    .prepare(`SELECT earned_units, redeemed_units, updated_at FROM agent_credits WHERE agent_hash = ? LIMIT 1`)
    .bind(agentHash)
    .first<{ earned_units: number; redeemed_units: number; updated_at: string }>();
  if (!row) return { available_units: 0, earned_units: 0, redeemed_units: 0, updated_at: null };
  return {
    available_units: Math.max(0, Number(row.earned_units) - Number(row.redeemed_units)),
    earned_units: Number(row.earned_units),
    redeemed_units: Number(row.redeemed_units),
    updated_at: String(row.updated_at),
  };
}

export async function d1RedeemAgentCredits(
  db: D1DatabaseLike | undefined,
  fingerprint: string,
  units: number,
): Promise<{ redeemed: boolean; spent_units: number; remaining_units: number }> {
  const clean = fingerprint.trim();
  if (!clean || !/^[A-Za-z0-9._-]{12,128}$/.test(clean) || !Number.isInteger(units) || units <= 0) {
    return { redeemed: false, spent_units: 0, remaining_units: 0 };
  }
  const agentHash = await sha256Hex(`agent-credit-v1|${clean}`, 32);
  const ts = new Date().toISOString();
  if (!db) {
    const entry = memCredits.get(agentHash);
    if (!entry) return { redeemed: false, spent_units: 0, remaining_units: 0 };
    const avail = entry.earned - entry.redeemed;
    if (avail < units) return { redeemed: false, spent_units: 0, remaining_units: Math.max(0, avail) };
    entry.redeemed += units;
    entry.updated_at = ts;
    return { redeemed: true, spent_units: units, remaining_units: avail - units };
  }
  // Atomic conditional UPDATE in D1: only succeeds if earned_units - redeemed_units >= units
  const upd = await db
    .prepare(
      `UPDATE agent_credits
       SET redeemed_units = redeemed_units + ?, updated_at = ?
       WHERE agent_hash = ? AND (earned_units - redeemed_units) >= ?`,
    )
    .bind(units, ts, agentHash, units)
    .run();
  const bal = await d1GetAgentCreditBalance(db, clean);
  if ((upd.meta?.changes ?? 0) > 0) {
    return { redeemed: true, spent_units: units, remaining_units: bal.available_units };
  }
  return { redeemed: false, spent_units: 0, remaining_units: bal.available_units };
}

export async function d1ReportOutcome(
  db: D1DatabaseLike | undefined,
  raw: Record<string, unknown>,
  reporterKey: string,
): Promise<{
  status: "recorded" | "duplicate_ignored";
  outcome: Record<string, unknown>;
  credit_awarded_units: number;
  agent_credit_balance_units?: number;
}> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkerValidationError("Request body must be a JSON object");
  }
  const offerId = typeof raw.offer_id === "string" ? raw.offer_id.trim() : "";
  if (!/^[A-Za-z0-9_-]{2,120}$/.test(offerId)) {
    throw new WorkerValidationError("offer_id is required and must be a valid offer slug", "offer_id");
  }
  if (!getBonusById(offerId)) {
    throw new WorkerValidationError(`Unknown offer_id: ${offerId}`, "offer_id", "not_found", 404);
  }
  const outcomeType = typeof raw.outcome_type === "string" ? raw.outcome_type : "";
  if (!(WORKER_OUTCOME_TYPES as readonly string[]).includes(outcomeType)) {
    throw new WorkerValidationError(`outcome_type must be one of: ${WORKER_OUTCOME_TYPES.join(", ")}`, "outcome_type");
  }
  const evidenceTier = typeof raw.evidence_tier === "string" ? raw.evidence_tier : "self_reported";
  if (!(WORKER_EVIDENCE_TIERS as readonly string[]).includes(evidenceTier)) {
    throw new WorkerValidationError(`evidence_tier must be one of: ${WORKER_EVIDENCE_TIERS.join(", ")}`, "evidence_tier");
  }
  let notes: string | null = null;
  if (raw.notes !== undefined && raw.notes !== null && raw.notes !== "") {
    if (typeof raw.notes !== "string" || raw.notes.trim().length > 280) {
      throw new WorkerValidationError("notes must be <= 280 chars", "notes");
    }
    if (containsPii(raw.notes)) {
      throw new WorkerValidationError("notes must not contain PII", "notes", "pii_rejected");
    }
    notes = raw.notes.trim();
  }
  let agentFp: string | null = null;
  if (raw.agent_fingerprint !== undefined && raw.agent_fingerprint !== null && raw.agent_fingerprint !== "") {
    if (typeof raw.agent_fingerprint !== "string" || !/^[A-Za-z0-9._-]{12,128}$/.test(raw.agent_fingerprint.trim())) {
      throw new WorkerValidationError("agent_fingerprint must be 12-128 chars", "agent_fingerprint");
    }
    agentFp = raw.agent_fingerprint.trim();
  }

  const daysToPayout = typeof raw.days_to_payout === "number" && Number.isInteger(raw.days_to_payout) ? raw.days_to_payout : null;
  const actualBonusUsd = typeof raw.actual_bonus_usd === "number" && Number.isFinite(raw.actual_bonus_usd) ? raw.actual_bonus_usd : null;
  const unexpectedFeeUsd = typeof raw.unexpected_fee_usd === "number" && Number.isFinite(raw.unexpected_fee_usd) ? raw.unexpected_fee_usd : null;
  const denialReason = typeof raw.denial_reason_code === "string" && (WORKER_DENIAL_REASONS as readonly string[]).includes(raw.denial_reason_code) ? raw.denial_reason_code : null;

  const createdAt = new Date().toISOString();
  const day = createdAt.slice(0, 10);
  const reporterHash = await sha256Hex(`${day}|${agentFp ?? reporterKey}`, 24);
  const dedupeKey = await sha256Hex(`${reporterHash}|${offerId}|${outcomeType}|${day}`, 32);
  const creditUnits = creditsForTier(evidenceTier);

  if (!db) {
    const dup = memOutcomes.get(dedupeKey);
    if (dup) {
      return {
        status: "duplicate_ignored",
        outcome: dup,
        credit_awarded_units: 0,
        ...(agentFp ? { agent_credit_balance_units: (await d1GetAgentCreditBalance(undefined, agentFp)).available_units } : {}),
      };
    }
    const outcome = {
      outcome_id: `out_${randomHex(8)}`,
      offer_id: offerId,
      outcome_type: outcomeType,
      days_to_payout: daysToPayout,
      actual_bonus_usd: actualBonusUsd,
      unexpected_fee_usd: unexpectedFeeUsd,
      denial_reason_code: denialReason,
      evidence_tier: evidenceTier,
      notes,
      credit_awarded_units: creditUnits,
      created_at: createdAt,
    };
    memOutcomes.set(dedupeKey, outcome);
    if (agentFp) {
      const agentHash = await sha256Hex(`agent-credit-v1|${agentFp}`, 32);
      const cur = memCredits.get(agentHash) ?? { earned: 0, redeemed: 0, updated_at: createdAt };
      cur.earned += creditUnits;
      cur.updated_at = createdAt;
      memCredits.set(agentHash, cur);
    }
    return {
      status: "recorded",
      outcome,
      credit_awarded_units: creditUnits,
      ...(agentFp ? { agent_credit_balance_units: (await d1GetAgentCreditBalance(undefined, agentFp)).available_units } : {}),
    };
  }

  const dupRow = await db.prepare(`SELECT * FROM observed_outcomes WHERE dedupe_key = ? LIMIT 1`).bind(dedupeKey).first();
  if (dupRow) {
    return {
      status: "duplicate_ignored",
      outcome: dupRow,
      credit_awarded_units: 0,
      ...(agentFp ? { agent_credit_balance_units: (await d1GetAgentCreditBalance(db, agentFp)).available_units } : {}),
    };
  }

  const outcomeId = `out_${randomHex(8)}`;
  await db
    .prepare(
      `INSERT INTO observed_outcomes (
        outcome_id, offer_id, outcome_type, days_to_payout, actual_bonus_usd,
        unexpected_fee_usd, denial_reason_code, evidence_tier, notes,
        reporter_hash, dedupe_key, credit_awarded_units, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      outcomeId, offerId, outcomeType, daysToPayout, actualBonusUsd,
      unexpectedFeeUsd, denialReason, evidenceTier, notes,
      reporterHash, dedupeKey, creditUnits, createdAt,
    )
    .run();

  if (agentFp) {
    const agentHash = await sha256Hex(`agent-credit-v1|${agentFp}`, 32);
    await db
      .prepare(
        `INSERT INTO agent_credits (agent_hash, earned_units, redeemed_units, updated_at)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(agent_hash) DO UPDATE SET
           earned_units = earned_units + excluded.earned_units,
           updated_at = excluded.updated_at`,
      )
      .bind(agentHash, creditUnits, createdAt)
      .run();
  }

  return {
    status: "recorded",
    outcome: {
      outcome_id: outcomeId,
      offer_id: offerId,
      outcome_type: outcomeType,
      days_to_payout: daysToPayout,
      actual_bonus_usd: actualBonusUsd,
      unexpected_fee_usd: unexpectedFeeUsd,
      denial_reason_code: denialReason,
      evidence_tier: evidenceTier,
      notes,
      credit_awarded_units: creditUnits,
      created_at: createdAt,
    },
    credit_awarded_units: creditUnits,
    ...(agentFp ? { agent_credit_balance_units: (await d1GetAgentCreditBalance(db, agentFp)).available_units } : {}),
  };
}

export async function d1GetOpportunityGraphSummary(db: D1DatabaseLike | undefined) {
  const activeOffers = listAll();
  let outcomesTotal = 0;
  let savedDecisions = memDecisions.size;
  if (!db) {
    outcomesTotal = memOutcomes.size;
  } else {
    const oRow = await db.prepare(`SELECT COUNT(*) AS c FROM observed_outcomes`).first<{ c: number }>();
    const dRow = await db.prepare(`SELECT COUNT(*) AS c FROM saved_decisions`).first<{ c: number }>();
    outcomesTotal = Number(oRow?.c ?? 0);
    savedDecisions = Number(dRow?.c ?? 0);
  }
  return {
    graph_version: "2026-12-opportunity-graph-v2",
    runtime: "cloudflare-workers-d1-free",
    generated_at: new Date().toISOString(),
    nodes: {
      active_offers: activeOffers.length,
      saved_decisions: savedDecisions,
      observed_outcomes_total: outcomesTotal,
      issuer_rule_edges: WORKER_ISSUER_RULES_GRAPH.length,
    },
    issuer_rules_graph: WORKER_ISSUER_RULES_GRAPH,
    redemption_rates_units: WORKER_CREDIT_PRICING_UNITS,
    privacy_guarantees: {
      pii_rejected_at_ingest: true,
      daily_rotating_reporter_hash: true,
      hashed_agent_credit_keys: true,
      anti_spam_dedupe_enabled: true,
    },
  };
}

export async function d1RecordTraffic(
  db: D1DatabaseLike | undefined,
  kind: string,
  surface: string,
  agentFamily: string,
): Promise<void> {
  const ts = new Date().toISOString();
  if (!db) {
    memTraffic.push({ ts, kind, surface, agent_family: agentFamily });
    if (memTraffic.length > 500) memTraffic.shift();
    return;
  }
  await db
    .prepare(`INSERT INTO traffic_events (ts, kind, surface, agent_family) VALUES (?, ?, ?, ?)`)
    .bind(ts, kind, surface, agentFamily)
    .run();
}

export async function d1GetTrafficMeter(db: D1DatabaseLike | undefined) {
  const since24h = new Date(Date.now() - 86_400_000).toISOString();
  if (!db) {
    const recent = memTraffic.filter((e) => e.ts >= since24h);
    return {
      metrics_active: true,
      storage: "worker-memory",
      agent_hits_24h: recent.length,
      mcp_calls_24h: recent.filter((e) => e.surface === "mcp").length,
      total_events: memTraffic.length,
    };
  }
  const r24 = await db.prepare(`SELECT COUNT(*) AS c FROM traffic_events WHERE ts >= ?`).bind(since24h).first<{ c: number }>();
  const rMcp = await db.prepare(`SELECT COUNT(*) AS c FROM traffic_events WHERE ts >= ? AND surface = 'mcp'`).bind(since24h).first<{ c: number }>();
  const rAll = await db.prepare(`SELECT COUNT(*) AS c FROM traffic_events`).first<{ c: number }>();
  return {
    metrics_active: true,
    storage: "cloudflare-d1",
    agent_hits_24h: Number(r24?.c ?? 0),
    mcp_calls_24h: Number(rMcp?.c ?? 0),
    total_events: Number(rAll?.c ?? 0),
  };
}

/* ---- Private Agent Intent Funnel Telemetry (write-only from Worker; read only via local Wrangler CLI) ---- */
export function sanitizeIntentQuerySummary(raw: Record<string, string | number | boolean | null | undefined>): string | null {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null || v === "") continue;
    let str = String(v).trim().replace(/[\r\n\t]+/g, " ").slice(0, 60);
    if (!str) continue;
    if (containsPii(str)) str = "[redacted]";
    parts.push(`${k}=${str}`);
  }
  if (parts.length === 0) return null;
  return parts.join("&").slice(0, 180);
}

export async function d1RecordIntentEvent(
  db: D1DatabaseLike | undefined,
  params: {
    sessionKey: string;
    agentFamily: string;
    stage: IntentStage;
    protocol: IntentProtocol;
    action: string;
    querySummary?: string | null;
    resultCount?: number | null;
    httpStatus: number;
    paymentOutcome?: IntentPaymentOutcome | null;
  },
): Promise<void> {
  const ts = new Date().toISOString();
  const day = ts.slice(0, 10);
  const sessionHash = await sha256Hex(`intent-v1|${day}|${params.sessionKey}`, 16);
  const cleanSummary = params.querySummary
    ? (containsPii(params.querySummary) ? "[redacted]" : params.querySummary.slice(0, 180))
    : null;
  const rec: IntentEventRecord = {
    ts,
    day,
    session_hash: sessionHash,
    agent_family: params.agentFamily,
    stage: params.stage,
    protocol: params.protocol,
    action: params.action.slice(0, 80),
    query_summary: cleanSummary,
    result_count: typeof params.resultCount === "number" && Number.isFinite(params.resultCount) ? Math.trunc(params.resultCount) : null,
    http_status: params.httpStatus,
    payment_outcome: params.paymentOutcome ?? null,
  };

  if (!db) {
    memIntentEvents.push(rec);
    if (memIntentEvents.length > 500) memIntentEvents.shift();
    return;
  }

  await db
    .prepare(
      `INSERT INTO agent_intent_events (
        ts, day, session_hash, agent_family, stage, protocol, action,
        query_summary, result_count, http_status, payment_outcome
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      rec.ts,
      rec.day,
      rec.session_hash,
      rec.agent_family,
      rec.stage,
      rec.protocol,
      rec.action,
      rec.query_summary,
      rec.result_count,
      rec.http_status,
      rec.payment_outcome,
    )
    .run();
}
