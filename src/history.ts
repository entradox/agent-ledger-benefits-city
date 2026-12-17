/**
 * Benefits City — Immutable Terms History, Saved Decisions & Material Change Monitor (Layer 4 + Moat).
 *
 * Appends immutable snapshots of offer terms keyed by (offer_id, content_hash) so an
 * autonomous agent can:
 *   1. Inspect what terms were in effect on a prior date (`as_of=YYYY-MM-DD`, e.g., when
 *      the principal opened an account 90 days ago).
 *   2. Query only material changes since a date/cursor (`getMaterialChangesSince`) without
 *      paying for empty polling responses.
 *   3. Track `decision_id` records from Layer 3 Optimize so `/api/changes` can report
 *      `affected_decision_ids` when an offer inside a prior plan changes materially.
 *
 * History rows are append-only: existing snapshots are never overwritten.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { registerDecisionRecorder } from "./decision-sink.js";
import { resolveStorePath } from "./storage.js";
import type { Bonus } from "./types.js";

export interface TermSnapshot {
  snapshot_id: number;
  offer_id: string;
  content_hash: string;
  captured_at: string;
  effective_date: string;
  bank_or_issuer: string;
  product_name: string;
  bonus_type: string;
  bonus_amount_usd: number;
  bonus_max_usd: number | null;
  min_deposit_usd: number | null;
  direct_deposit_required: boolean;
  expiry_date: string | null;
  status: string;
  verification_method: string | null;
  last_verified_date: string | null;
  source_url: string | null;
  requirements: string[];
  states_available: string | string[];
}

export interface MaterialChange {
  offer_id: string;
  bank_or_issuer: string;
  product_name: string;
  change_type:
    | "new_offer"
    | "bonus_increased"
    | "bonus_decreased"
    | "expiry_changed"
    | "terms_changed"
    | "status_changed";
  effective_date: string;
  captured_at: string;
  summary: string;
  previous_bonus_usd: number | null;
  current_bonus_usd: number;
  previous_expiry_date: string | null;
  current_expiry_date: string | null;
  source_url: string | null;
  snapshot_id: number;
}

export interface SavedDecisionRecord {
  decision_id: string;
  created_at: string;
  terms_cursor: number;
  horizon_days: number;
  opportunity_cost_apy_pct: number;
  offer_ids: string[];
}

let _db: Database.Database | null = null;
let _dbPath: string | null = null;

function resolveHistoryDbPath(): string {
  return resolveStorePath("HISTORY_DB_PATH", "terms-history.sqlite");
}

function getHistoryDb(): Database.Database {
  const target = resolveHistoryDbPath();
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
    CREATE TABLE IF NOT EXISTS offer_term_snapshots (
      snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      effective_date TEXT NOT NULL,
      bank_or_issuer TEXT NOT NULL,
      product_name TEXT NOT NULL,
      bonus_type TEXT NOT NULL,
      bonus_amount_usd REAL NOT NULL,
      bonus_max_usd REAL,
      min_deposit_usd REAL,
      direct_deposit_required INTEGER NOT NULL,
      expiry_date TEXT,
      status TEXT NOT NULL,
      verification_method TEXT,
      last_verified_date TEXT,
      source_url TEXT,
      requirements_json TEXT NOT NULL,
      states_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ots_offer_date ON offer_term_snapshots(offer_id, effective_date, snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_ots_effective ON offer_term_snapshots(effective_date, snapshot_id);

    CREATE TABLE IF NOT EXISTS saved_decisions (
      decision_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      terms_cursor INTEGER NOT NULL,
      horizon_days INTEGER NOT NULL,
      opportunity_cost_apy_pct REAL NOT NULL,
      offer_ids_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sd_cursor ON saved_decisions(terms_cursor);
  `);
  _db = db;
  _dbPath = target;
  return db;
}

export function closeHistoryStore(): void {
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

export function currentTermsCursor(): number {
  const db = getHistoryDb();
  const row = db.prepare(`SELECT COALESCE(MAX(snapshot_id), 0) AS c FROM offer_term_snapshots`).get() as { c: number };
  return row.c;
}

export function recordDecision(params: {
  offer_ids: string[];
  horizon_days: number;
  opportunity_cost_apy_pct: number;
  now?: Date;
}): SavedDecisionRecord {
  const db = getHistoryDb();
  const createdAt = (params.now ?? new Date()).toISOString();
  const cursor = currentTermsCursor();
  const decisionId = `dec_${crypto.randomBytes(8).toString("hex")}`;
  const uniqueIds = [...new Set(params.offer_ids)];
  db.prepare(`
    INSERT INTO saved_decisions (
      decision_id, created_at, terms_cursor, horizon_days, opportunity_cost_apy_pct, offer_ids_json
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    decisionId,
    createdAt,
    cursor,
    params.horizon_days,
    params.opportunity_cost_apy_pct,
    JSON.stringify(uniqueIds),
  );
  return {
    decision_id: decisionId,
    created_at: createdAt,
    terms_cursor: cursor,
    horizon_days: params.horizon_days,
    opportunity_cost_apy_pct: params.opportunity_cost_apy_pct,
    offer_ids: uniqueIds,
  };
}

registerDecisionRecorder(recordDecision);

export function getDecision(decisionId: string): SavedDecisionRecord | null {
  const db = getHistoryDb();
  const row = db
    .prepare(`SELECT * FROM saved_decisions WHERE decision_id = ? LIMIT 1`)
    .get(decisionId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    decision_id: String(row.decision_id),
    created_at: String(row.created_at),
    terms_cursor: Number(row.terms_cursor),
    horizon_days: Number(row.horizon_days),
    opportunity_cost_apy_pct: Number(row.opportunity_cost_apy_pct),
    offer_ids: JSON.parse(String(row.offer_ids_json)) as string[],
  };
}

export function computeTermsHash(b: Bonus): string {
  const canonical = {
    bonus_amount_usd: b.bonus_amount_usd,
    bonus_max_usd: b.bonus_max_usd ?? null,
    min_deposit_usd: b.min_deposit_usd ?? null,
    direct_deposit_required: Boolean(b.direct_deposit_required),
    expiry_date: b.expiry_date ?? null,
    status: b.status ?? "active",
    states_available: Array.isArray(b.states_available) ? [...b.states_available].sort() : b.states_available,
    requirements: b.requirements ?? [],
    verification_method: b.verification?.method ?? null,
    source_url: b.source_url ?? null,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 24);
}

function rowToSnapshot(row: Record<string, unknown>): TermSnapshot {
  return {
    snapshot_id: Number(row.snapshot_id),
    offer_id: String(row.offer_id),
    content_hash: String(row.content_hash),
    captured_at: String(row.captured_at),
    effective_date: String(row.effective_date),
    bank_or_issuer: String(row.bank_or_issuer),
    product_name: String(row.product_name),
    bonus_type: String(row.bonus_type),
    bonus_amount_usd: Number(row.bonus_amount_usd),
    bonus_max_usd: row.bonus_max_usd == null ? null : Number(row.bonus_max_usd),
    min_deposit_usd: row.min_deposit_usd == null ? null : Number(row.min_deposit_usd),
    direct_deposit_required: Number(row.direct_deposit_required) === 1,
    expiry_date: row.expiry_date == null ? null : String(row.expiry_date),
    status: String(row.status),
    verification_method: row.verification_method == null ? null : String(row.verification_method),
    last_verified_date: row.last_verified_date == null ? null : String(row.last_verified_date),
    source_url: row.source_url == null ? null : String(row.source_url),
    requirements: JSON.parse(String(row.requirements_json)) as string[],
    states_available: JSON.parse(String(row.states_json)) as string | string[],
  };
}

/**
 * Append immutable snapshots for any offer whose material terms hash differs from its
 * latest stored snapshot (or has never been snapshotted). Returns count of new snapshots appended.
 */
export function recordTermsSnapshot(
  offers: Bonus[],
  now: Date = new Date(),
): { appended: number; unchanged: number; total_snapshots: number } {
  const db = getHistoryDb();
  const capturedAt = now.toISOString();
  const defaultDate = capturedAt.slice(0, 10);

  const getLatest = db.prepare(
    `SELECT content_hash FROM offer_term_snapshots WHERE offer_id = ? ORDER BY snapshot_id DESC LIMIT 1`,
  );
  const insert = db.prepare(`
    INSERT INTO offer_term_snapshots (
      offer_id, content_hash, captured_at, effective_date, bank_or_issuer, product_name,
      bonus_type, bonus_amount_usd, bonus_max_usd, min_deposit_usd, direct_deposit_required,
      expiry_date, status, verification_method, last_verified_date, source_url,
      requirements_json, states_json
    ) VALUES (
      @offer_id, @content_hash, @captured_at, @effective_date, @bank_or_issuer, @product_name,
      @bonus_type, @bonus_amount_usd, @bonus_max_usd, @min_deposit_usd, @direct_deposit_required,
      @expiry_date, @status, @verification_method, @last_verified_date, @source_url,
      @requirements_json, @states_json
    )
  `);

  let appended = 0;
  let unchanged = 0;

  const tx = db.transaction((items: Bonus[]) => {
    for (const b of items) {
      const hash = computeTermsHash(b);
      const latest = getLatest.get(b.id) as { content_hash: string } | undefined;
      if (latest && latest.content_hash === hash) {
        unchanged++;
        continue;
      }
      insert.run({
        offer_id: b.id,
        content_hash: hash,
        captured_at: capturedAt,
        effective_date: b.last_verified_date ?? defaultDate,
        bank_or_issuer: b.bank_or_issuer,
        product_name: b.product_name,
        bonus_type: b.bonus_type,
        bonus_amount_usd: b.bonus_amount_usd,
        bonus_max_usd: b.bonus_max_usd ?? null,
        min_deposit_usd: b.min_deposit_usd ?? null,
        direct_deposit_required: b.direct_deposit_required ? 1 : 0,
        expiry_date: b.expiry_date ?? null,
        status: b.status ?? "active",
        verification_method: b.verification?.method ?? null,
        last_verified_date: b.last_verified_date ?? null,
        source_url: b.source_url ?? null,
        requirements_json: JSON.stringify(b.requirements ?? []),
        states_json: JSON.stringify(b.states_available ?? "nationwide"),
      });
      appended++;
    }
  });
  tx(offers);

  const countRow = db.prepare(`SELECT COUNT(*) AS c FROM offer_term_snapshots`).get() as { c: number };
  return { appended, unchanged, total_snapshots: countRow.c };
}

export function getOfferHistory(offerId: string): TermSnapshot[] {
  const db = getHistoryDb();
  const rows = db
    .prepare(`SELECT * FROM offer_term_snapshots WHERE offer_id = ? ORDER BY effective_date ASC, snapshot_id ASC`)
    .all(offerId) as Record<string, unknown>[];
  return rows.map(rowToSnapshot);
}

/** Return the immutable snapshot active on or before `asOfDate` (YYYY-MM-DD). */
export function getOfferAsOf(offerId: string, asOfDate: string): TermSnapshot | null {
  const db = getHistoryDb();
  const row = db
    .prepare(
      `SELECT * FROM offer_term_snapshots
       WHERE offer_id = ? AND effective_date <= ?
       ORDER BY effective_date DESC, snapshot_id DESC LIMIT 1`,
    )
    .get(offerId, asOfDate) as Record<string, unknown> | undefined;
  return row ? rowToSnapshot(row) : null;
}

export function historyStats(): {
  total_snapshots: number;
  tracked_offers: number;
  saved_decisions: number;
  earliest_date: string | null;
  latest_date: string | null;
} {
  const db = getHistoryDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total, COUNT(DISTINCT offer_id) AS offers, MIN(effective_date) AS earliest, MAX(effective_date) AS latest
       FROM offer_term_snapshots`,
    )
    .get() as { total: number; offers: number; earliest: string | null; latest: string | null };
  const decRow = db.prepare(`SELECT COUNT(*) AS c FROM saved_decisions`).get() as { c: number };
  return {
    total_snapshots: row.total,
    tracked_offers: row.offers,
    saved_decisions: decRow.c,
    earliest_date: row.earliest,
    latest_date: row.latest,
  };
}

/**
 * Layer 4 Monitor: return only material changes since `sinceDate` (YYYY-MM-DD) or
 * `afterSnapshotId`, with a deterministic version cursor and `affected_decision_ids`.
 * When `decisionId` is supplied, automatically scopes to changes after that decision's
 * cursor that affect offers inside that decision.
 */
export function getMaterialChangesSince(
  opts: { sinceDate?: string; afterSnapshotId?: number; decisionId?: string } = {},
): {
  cursor: number;
  since_date: string | null;
  has_material_changes: boolean;
  change_count: number;
  affected_decision_ids: string[];
  decision_id?: string;
  decision_invalidated?: boolean;
  changes: MaterialChange[];
} {
  const db = getHistoryDb();
  const allRows = db
    .prepare(`SELECT * FROM offer_term_snapshots ORDER BY snapshot_id ASC`)
    .all() as Record<string, unknown>[];
  const snapshots = allRows.map(rowToSnapshot);
  const maxId = snapshots.length ? snapshots[snapshots.length - 1].snapshot_id : 0;

  let targetDecision: SavedDecisionRecord | null = null;
  let effectiveAfterId = opts.afterSnapshotId;
  if (opts.decisionId) {
    targetDecision = getDecision(opts.decisionId);
    if (targetDecision && effectiveAfterId == null) {
      effectiveAfterId = targetDecision.terms_cursor;
    }
  }

  const prevByOffer = new Map<string, TermSnapshot>();
  const changes: MaterialChange[] = [];

  for (const snap of snapshots) {
    const prev = prevByOffer.get(snap.offer_id);
    prevByOffer.set(snap.offer_id, snap);

    if (effectiveAfterId != null && snap.snapshot_id <= effectiveAfterId) continue;
    if (opts.sinceDate && snap.effective_date < opts.sinceDate) continue;
    if (targetDecision && !targetDecision.offer_ids.includes(snap.offer_id)) continue;

    if (!prev) {
      changes.push({
        offer_id: snap.offer_id,
        bank_or_issuer: snap.bank_or_issuer,
        product_name: snap.product_name,
        change_type: "new_offer",
        effective_date: snap.effective_date,
        captured_at: snap.captured_at,
        summary: `New offer tracked: ${snap.bank_or_issuer} ${snap.product_name} ($${snap.bonus_amount_usd})`,
        previous_bonus_usd: null,
        current_bonus_usd: snap.bonus_amount_usd,
        previous_expiry_date: null,
        current_expiry_date: snap.expiry_date,
        source_url: snap.source_url,
        snapshot_id: snap.snapshot_id,
      });
      continue;
    }

    let changeType: MaterialChange["change_type"] = "terms_changed";
    let summary = `Terms updated for ${snap.bank_or_issuer} ${snap.product_name}`;
    if (snap.status !== prev.status) {
      changeType = "status_changed";
      summary = `Status changed from ${prev.status} to ${snap.status}`;
    } else if (snap.bonus_amount_usd > prev.bonus_amount_usd) {
      changeType = "bonus_increased";
      summary = `Bonus increased from $${prev.bonus_amount_usd} to $${snap.bonus_amount_usd}`;
    } else if (snap.bonus_amount_usd < prev.bonus_amount_usd) {
      changeType = "bonus_decreased";
      summary = `Bonus decreased from $${prev.bonus_amount_usd} to $${snap.bonus_amount_usd}`;
    } else if (snap.expiry_date !== prev.expiry_date) {
      changeType = "expiry_changed";
      summary = `Expiry changed from ${prev.expiry_date ?? "none"} to ${snap.expiry_date ?? "none"}`;
    }

    changes.push({
      offer_id: snap.offer_id,
      bank_or_issuer: snap.bank_or_issuer,
      product_name: snap.product_name,
      change_type: changeType,
      effective_date: snap.effective_date,
      captured_at: snap.captured_at,
      summary,
      previous_bonus_usd: prev.bonus_amount_usd,
      current_bonus_usd: snap.bonus_amount_usd,
      previous_expiry_date: prev.expiry_date,
      current_expiry_date: snap.expiry_date,
      source_url: snap.source_url,
      snapshot_id: snap.snapshot_id,
    });
  }

  // Compute affected_decision_ids from saved_decisions whose offers changed after their cursor
  const affectedDecisionIds: string[] = [];
  if (changes.length > 0) {
    const decisionRows = db
      .prepare(`SELECT decision_id, terms_cursor, offer_ids_json FROM saved_decisions`)
      .all() as { decision_id: string; terms_cursor: number; offer_ids_json: string }[];
    for (const d of decisionRows) {
      const offerIds = JSON.parse(d.offer_ids_json) as string[];
      const impacted = changes.some((c) => c.snapshot_id > d.terms_cursor && offerIds.includes(c.offer_id));
      if (impacted) affectedDecisionIds.push(d.decision_id);
    }
  }

  const base = {
    cursor: maxId,
    since_date: opts.sinceDate ?? null,
    has_material_changes: changes.length > 0,
    change_count: changes.length,
    affected_decision_ids: affectedDecisionIds,
    changes,
  };

  if (opts.decisionId) {
    return {
      ...base,
      decision_id: opts.decisionId,
      decision_invalidated: targetDecision ? changes.length > 0 : false,
    };
  }
  return base;
}
