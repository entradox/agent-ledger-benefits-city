/**
 * Benefits City — Persistent x402 v2 Settlement & Idempotency Store.
 *
 * Guarantees:
 *   - Deduplicates concurrent and sequential retries by deterministic `payment_key`
 *     (SHA-256 of route + payer + authorization nonce + canonical request hash).
 *   - Persists confirmed settlement + response JSON BEFORE writing to the HTTP socket,
 *     so an interrupted delivery can be recovered on retry without a second charge.
 *   - Tracks `settlement_unknown` on facilitator timeout/network failure so retries
 *     reconcile before attempting another charge.
 *   - Never stores or logs raw signed payment headers, private keys, or raw customer
 *     financial inputs.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { isPersistentVolumeActive, resolvePersistentDataDir } from "./storage.js";

export type SettlementStatus =
  | "in_flight"
  | "settled"
  | "delivered"
  | "settlement_unknown"
  | "failed";

export type TrafficClass = "customer" | "qa" | "owner" | "crawler";

export interface SettlementRecord {
  payment_key: string;
  route_path: string;
  request_hash: string;
  status: SettlementStatus;
  settlement_id: string | null;
  network: string;
  amount_atomic: string;
  response_status: number | null;
  response_body: string | null;
  payment_response: string | null;
  traffic_class: TrafficClass;
  created_at: string;
  updated_at: string;
}

let storeDb: Database.Database | null = null;
let storePathLoaded: string | null = null;

function resolveStorePath(explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  if (process.env.X402_STATE_DB_PATH) return process.env.X402_STATE_DB_PATH;
  if (process.env.METRICS_DB_PATH) return process.env.METRICS_DB_PATH;
  if (isPersistentVolumeActive()) return path.join(resolvePersistentDataDir(), "x402-state.sqlite");
  return ":memory:";
}

export function initX402Store(explicitPath?: string): Database.Database {
  const target = resolveStorePath(explicitPath);
  if (storeDb && storePathLoaded === target) return storeDb;
  if (storeDb) {
    try {
      storeDb.close();
    } catch {
      /* ignore */
    }
    storeDb = null;
  }
  if (target !== ":memory:") {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }
  const db = new Database(target);
  if (target !== ":memory:") {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS x402_settlements (
      payment_key      TEXT PRIMARY KEY,
      route_path       TEXT NOT NULL,
      request_hash     TEXT NOT NULL,
      status           TEXT NOT NULL,
      settlement_id    TEXT UNIQUE,
      network          TEXT NOT NULL,
      amount_atomic    TEXT NOT NULL,
      response_status  INTEGER,
      response_body    TEXT,
      payment_response TEXT,
      traffic_class    TEXT NOT NULL DEFAULT 'customer',
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_x402_status ON x402_settlements(status);
    CREATE INDEX IF NOT EXISTS idx_x402_created ON x402_settlements(created_at);
  `);
  storeDb = db;
  storePathLoaded = target;
  return db;
}

export function closeX402Store(): void {
  if (storeDb) {
    try {
      storeDb.close();
    } catch {
      /* ignore */
    }
    storeDb = null;
    storePathLoaded = null;
  }
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/** Deterministic non-reversible key tying a payment authorization to its route & request. */
export function computePaymentKey(parts: {
  routePath: string;
  requestHash: string;
  payer: string;
  nonce: string;
}): string {
  return sha256Hex(
    `${parts.routePath}|${parts.requestHash}|${parts.payer.toLowerCase()}|${parts.nonce.toLowerCase()}`,
  );
}

export function getSettlement(paymentKey: string): SettlementRecord | null {
  const db = initX402Store();
  const row = db
    .prepare("SELECT * FROM x402_settlements WHERE payment_key = ?")
    .get(paymentKey) as SettlementRecord | undefined;
  return row ?? null;
}

export function upsertSettlement(record: Omit<SettlementRecord, "created_at" | "updated_at">): void {
  const db = initX402Store();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO x402_settlements (
      payment_key, route_path, request_hash, status, settlement_id, network, amount_atomic,
      response_status, response_body, payment_response, traffic_class, created_at, updated_at
    ) VALUES (
      @payment_key, @route_path, @request_hash, @status, @settlement_id, @network, @amount_atomic,
      @response_status, @response_body, @payment_response, @traffic_class, @now, @now
    )
    ON CONFLICT(payment_key) DO UPDATE SET
      status = excluded.status,
      settlement_id = COALESCE(excluded.settlement_id, x402_settlements.settlement_id),
      response_status = COALESCE(excluded.response_status, x402_settlements.response_status),
      response_body = COALESCE(excluded.response_body, x402_settlements.response_body),
      payment_response = COALESCE(excluded.payment_response, x402_settlements.payment_response),
      updated_at = excluded.updated_at
  `).run({ ...record, now });
}

export function markDelivered(paymentKey: string): void {
  const db = initX402Store();
  db.prepare("UPDATE x402_settlements SET status = 'delivered', updated_at = ? WHERE payment_key = ?")
    .run(new Date().toISOString(), paymentKey);
}

export function countDistinctSettlements(trafficClass?: TrafficClass): number {
  const db = initX402Store();
  if (trafficClass) {
    const row = db
      .prepare(
        "SELECT COUNT(DISTINCT settlement_id) AS n FROM x402_settlements WHERE settlement_id IS NOT NULL AND traffic_class = ?",
      )
      .get(trafficClass) as { n: number };
    return row.n;
  }
  const row = db
    .prepare("SELECT COUNT(DISTINCT settlement_id) AS n FROM x402_settlements WHERE settlement_id IS NOT NULL")
    .get() as { n: number };
  return row.n;
}
