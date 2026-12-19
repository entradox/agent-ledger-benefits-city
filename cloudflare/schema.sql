-- Benefits City — Cloudflare D1 Free Tier Schema (5 GB free, 5M reads/day, 100k writes/day)
-- Apply with: npx wrangler d1 execute benefits-city-db --remote --file=cloudflare/schema.sql

CREATE TABLE IF NOT EXISTS term_snapshots (
  snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  captured_date TEXT NOT NULL,
  terms_hash TEXT NOT NULL,
  bonus_amount_usd REAL NOT NULL,
  status TEXT NOT NULL,
  expiry_date TEXT,
  last_verified_date TEXT,
  source_url TEXT,
  snapshot_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_d1_ts_offer ON term_snapshots(offer_id, captured_date);
CREATE INDEX IF NOT EXISTS idx_d1_ts_date ON term_snapshots(captured_date);

CREATE TABLE IF NOT EXISTS saved_decisions (
  decision_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  terms_cursor INTEGER NOT NULL,
  horizon_days INTEGER NOT NULL,
  opportunity_cost_apy_pct REAL NOT NULL,
  offer_ids_json TEXT NOT NULL
);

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
CREATE INDEX IF NOT EXISTS idx_d1_oo_offer ON observed_outcomes(offer_id, created_at);

CREATE TABLE IF NOT EXISTS agent_credits (
  agent_hash TEXT PRIMARY KEY,
  earned_units INTEGER NOT NULL DEFAULT 0,
  redeemed_units INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS opportunity_candidates (
  candidate_id TEXT PRIMARY KEY,
  bank_or_issuer TEXT NOT NULL,
  product_name TEXT NOT NULL,
  bonus_type TEXT NOT NULL,
  bonus_amount_usd REAL NOT NULL,
  source_url TEXT NOT NULL,
  states_available TEXT NOT NULL,
  notes TEXT,
  submitted_by TEXT,
  status TEXT NOT NULL DEFAULT 'pending_verification',
  dedupe_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_d1_cand_status ON opportunity_candidates(status, created_at);

CREATE TABLE IF NOT EXISTS traffic_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  surface TEXT NOT NULL,
  agent_family TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_d1_te_ts ON traffic_events(ts);

-- Private agent intent funnel telemetry (CLI-only via wrangler d1 execute; NEVER exposed on public HTTP/HTML/MCP).
CREATE TABLE IF NOT EXISTS agent_intent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  day TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  agent_family TEXT NOT NULL,
  stage TEXT NOT NULL,
  protocol TEXT NOT NULL,
  action TEXT NOT NULL,
  query_summary TEXT,
  result_count INTEGER,
  http_status INTEGER NOT NULL,
  payment_outcome TEXT
);
CREATE INDEX IF NOT EXISTS idx_d1_aie_day_stage ON agent_intent_events(day, stage);
CREATE INDEX IF NOT EXISTS idx_d1_aie_ts ON agent_intent_events(ts);
CREATE INDEX IF NOT EXISTS idx_d1_aie_action ON agent_intent_events(action, day);
