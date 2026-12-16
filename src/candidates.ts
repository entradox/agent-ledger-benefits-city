/**
 * Benefits City — Universal Always-Improving Opportunity Candidate Queue.
 *
 * Allows any autonomous AI agent, MCP client, or operator to submit newly discovered
 * US financial opportunities (checking, savings, credit card, brokerage) for verification
 * and promotion into the live registry.
 *
 * Non-negotiable integrity rules:
 *   - NEVER auto-publishes unverified submissions (`auto_publish_allowed: false`).
 *   - Strict HTTPS issuer/source URL validation and PII rejection.
 *   - Deduplicates against both the live catalog (`listAll()`) and already-queued candidates.
 *   - Persisted in SQLite (`candidates.sqlite`) inside the unified persistent data directory.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { BONUS_TYPES, isUsStateCode } from "./contract.js";
import { listAll } from "./db.js";
import { resolveStorePath } from "./storage.js";
import type { BonusType } from "./types.js";

export const CANDIDATE_STATUSES = [
  "pending_verification",
  "verified_promoted",
  "rejected",
] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

export class CandidateValidationError extends Error {
  readonly code: string;
  readonly param?: string;
  constructor(message: string, param?: string, code = "invalid_param") {
    super(message);
    this.name = "CandidateValidationError";
    this.param = param;
    this.code = code;
  }
}

export interface CandidateSubmissionRaw {
  bank_or_issuer?: unknown;
  product_name?: unknown;
  bonus_type?: unknown;
  bonus_amount_usd?: unknown;
  source_url?: unknown;
  states_available?: unknown;
  expiry_date?: unknown;
  notes?: unknown;
}

export interface OpportunityCandidate {
  candidate_id: string;
  bank_or_issuer: string;
  product_name: string;
  bonus_type: BonusType;
  bonus_amount_usd: number;
  source_url: string;
  states_available: "nationwide" | string[];
  expiry_date: string | null;
  notes: string | null;
  status: CandidateStatus;
  auto_publish_allowed: false;
  created_at: string;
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

function normalizeSlug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

let _db: Database.Database | null = null;
let _dbPath: string | null = null;

function getCandidatesDb(): Database.Database {
  const target = resolveStorePath("CANDIDATES_DB_PATH", "candidates.sqlite");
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
    CREATE TABLE IF NOT EXISTS opportunity_candidates (
      candidate_id TEXT PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      bank_or_issuer TEXT NOT NULL,
      product_name TEXT NOT NULL,
      bonus_type TEXT NOT NULL,
      bonus_amount_usd REAL NOT NULL,
      source_url TEXT NOT NULL,
      states_json TEXT NOT NULL,
      expiry_date TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'pending_verification',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cand_status ON opportunity_candidates(status, created_at);
  `);
  _db = db;
  _dbPath = target;
  return db;
}

export function closeCandidatesStore(): void {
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

function rowToCandidate(row: Record<string, unknown>): OpportunityCandidate {
  return {
    candidate_id: String(row.candidate_id),
    bank_or_issuer: String(row.bank_or_issuer),
    product_name: String(row.product_name),
    bonus_type: String(row.bonus_type) as BonusType,
    bonus_amount_usd: Number(row.bonus_amount_usd),
    source_url: String(row.source_url),
    states_available: JSON.parse(String(row.states_json)) as "nationwide" | string[],
    expiry_date: row.expiry_date == null ? null : String(row.expiry_date),
    notes: row.notes == null ? null : String(row.notes),
    status: String(row.status) as CandidateStatus,
    auto_publish_allowed: false,
    created_at: String(row.created_at),
  };
}

export function submitOpportunityCandidate(
  raw: CandidateSubmissionRaw,
  now: Date = new Date(),
): {
  status: "queued_for_verification" | "already_tracked" | "duplicate_queued";
  existing_offer_id?: string;
  candidate?: OpportunityCandidate;
  auto_publish_allowed: false;
  message: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CandidateValidationError("Request body must be a JSON object");
  }

  if (typeof raw.bank_or_issuer !== "string" || raw.bank_or_issuer.trim().length < 2 || raw.bank_or_issuer.trim().length > 80) {
    throw new CandidateValidationError("bank_or_issuer must be a string (2-80 chars)", "bank_or_issuer");
  }
  const bankOrIssuer = raw.bank_or_issuer.trim();

  if (typeof raw.product_name !== "string" || raw.product_name.trim().length < 2 || raw.product_name.trim().length > 120) {
    throw new CandidateValidationError("product_name must be a string (2-120 chars)", "product_name");
  }
  const productName = raw.product_name.trim();

  if (typeof raw.bonus_type !== "string" || !(BONUS_TYPES as readonly string[]).includes(raw.bonus_type)) {
    throw new CandidateValidationError(`bonus_type must be one of: ${BONUS_TYPES.join(", ")}`, "bonus_type");
  }
  const bonusType = raw.bonus_type as BonusType;

  if (typeof raw.bonus_amount_usd !== "number" || !Number.isFinite(raw.bonus_amount_usd) || raw.bonus_amount_usd < 0 || raw.bonus_amount_usd > 100_000) {
    throw new CandidateValidationError("bonus_amount_usd must be a finite number between 0 and 100000", "bonus_amount_usd");
  }
  const bonusAmountUsd = raw.bonus_amount_usd;

  if (typeof raw.source_url !== "string" || !raw.source_url.trim()) {
    throw new CandidateValidationError("source_url is required and must be a valid https:// URL", "source_url");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw.source_url.trim());
  } catch {
    throw new CandidateValidationError("source_url must be a valid https:// URL", "source_url");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new CandidateValidationError("source_url must use https://", "source_url");
  }
  const sourceUrl = parsedUrl.toString();

  let statesAvailable: "nationwide" | string[] = "nationwide";
  if (raw.states_available !== undefined && raw.states_available !== null && raw.states_available !== "nationwide") {
    if (!Array.isArray(raw.states_available) || raw.states_available.length === 0) {
      throw new CandidateValidationError('states_available must be "nationwide" or a non-empty array of 2-letter US state codes', "states_available");
    }
    const cleanStates: string[] = [];
    for (const s of raw.states_available) {
      if (typeof s !== "string" || !isUsStateCode(s.trim())) {
        throw new CandidateValidationError(`Invalid US state code in states_available: ${String(s)}`, "states_available");
      }
      cleanStates.push(s.trim().toUpperCase());
    }
    statesAvailable = [...new Set(cleanStates)].sort();
  }

  let expiryDate: string | null = null;
  if (raw.expiry_date !== undefined && raw.expiry_date !== null && raw.expiry_date !== "") {
    if (typeof raw.expiry_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.expiry_date.trim())) {
      throw new CandidateValidationError("expiry_date must be YYYY-MM-DD", "expiry_date");
    }
    expiryDate = raw.expiry_date.trim();
  }

  let notes: string | null = null;
  if (raw.notes !== undefined && raw.notes !== null && raw.notes !== "") {
    if (typeof raw.notes !== "string") {
      throw new CandidateValidationError("notes must be a string", "notes");
    }
    const trimmed = raw.notes.trim();
    if (trimmed.length > 280) {
      throw new CandidateValidationError("notes must be 280 characters or fewer", "notes");
    }
    if (containsPii(trimmed)) {
      throw new CandidateValidationError(
        "notes must not contain PII (SSN, email, phone, or 9+ digit account numbers)",
        "notes",
        "pii_rejected",
      );
    }
    notes = trimmed;
  }

  // 1. Check live catalog for an existing tracked match
  const normIssuer = normalizeSlug(bankOrIssuer);
  const normProduct = normalizeSlug(productName);
  const existingLive = listAll().find((b) => {
    if (b.source_url && b.source_url === sourceUrl) return true;
    return (
      b.bonus_type === bonusType &&
      normalizeSlug(b.bank_or_issuer) === normIssuer &&
      normalizeSlug(b.product_name) === normProduct
    );
  });
  if (existingLive) {
    return {
      status: "already_tracked",
      existing_offer_id: existingLive.id,
      auto_publish_allowed: false,
      message: `Offer is already tracked in the live verified registry as '${existingLive.id}'.`,
    };
  }

  // 2. Check candidate queue deduplication
  const dedupeKey = crypto
    .createHash("sha256")
    .update(`${bonusType}|${normIssuer}|${normProduct}`)
    .digest("hex")
    .slice(0, 32);

  const db = getCandidatesDb();
  const existingQueued = db
    .prepare(`SELECT * FROM opportunity_candidates WHERE dedupe_key = ? OR source_url = ? LIMIT 1`)
    .get(dedupeKey, sourceUrl) as Record<string, unknown> | undefined;

  if (existingQueued) {
    return {
      status: "duplicate_queued",
      candidate: rowToCandidate(existingQueued),
      auto_publish_allowed: false,
      message: "Candidate is already queued for issuer-page verification.",
    };
  }

  const candidateId = `cand_${crypto.randomBytes(8).toString("hex")}`;
  const createdAt = now.toISOString();

  db.prepare(`
    INSERT INTO opportunity_candidates (
      candidate_id, dedupe_key, bank_or_issuer, product_name, bonus_type,
      bonus_amount_usd, source_url, states_json, expiry_date, notes, status, created_at
    ) VALUES (
      @candidate_id, @dedupe_key, @bank_or_issuer, @product_name, @bonus_type,
      @bonus_amount_usd, @source_url, @states_json, @expiry_date, @notes, 'pending_verification', @created_at
    )
  `).run({
    candidate_id: candidateId,
    dedupe_key: dedupeKey,
    bank_or_issuer: bankOrIssuer,
    product_name: productName,
    bonus_type: bonusType,
    bonus_amount_usd: bonusAmountUsd,
    source_url: sourceUrl,
    states_json: JSON.stringify(statesAvailable),
    expiry_date: expiryDate,
    notes,
    created_at: createdAt,
  });

  const candidate: OpportunityCandidate = {
    candidate_id: candidateId,
    bank_or_issuer: bankOrIssuer,
    product_name: productName,
    bonus_type: bonusType,
    bonus_amount_usd: bonusAmountUsd,
    source_url: sourceUrl,
    states_available: statesAvailable,
    expiry_date: expiryDate,
    notes,
    status: "pending_verification",
    auto_publish_allowed: false,
    created_at: createdAt,
  };

  return {
    status: "queued_for_verification",
    candidate,
    auto_publish_allowed: false,
    message:
      "Candidate queued for issuer-page verification. Benefits City never auto-publishes unverified submissions.",
  };
}

export function listOpportunityCandidates(opts: { status?: CandidateStatus; limit?: number } = {}): {
  total_queued: number;
  pending_verification_count: number;
  candidates: OpportunityCandidate[];
  auto_publish_allowed: false;
} {
  const db = getCandidatesDb();
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM opportunity_candidates`).get() as { c: number };
  const pendingRow = db
    .prepare(`SELECT COUNT(*) AS c FROM opportunity_candidates WHERE status = 'pending_verification'`)
    .get() as { c: number };

  const rows = opts.status
    ? (db
        .prepare(`SELECT * FROM opportunity_candidates WHERE status = ? ORDER BY created_at DESC LIMIT ?`)
        .all(opts.status, limit) as Record<string, unknown>[])
    : (db
        .prepare(`SELECT * FROM opportunity_candidates ORDER BY created_at DESC LIMIT ?`)
        .all(limit) as Record<string, unknown>[]);

  return {
    total_queued: totalRow.c,
    pending_verification_count: pendingRow.c,
    candidates: rows.map(rowToCandidate),
    auto_publish_allowed: false,
  };
}
