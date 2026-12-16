/**
 * Benefits City — privacy-preserving usage & AI agent traffic metrics.
 *
 * STORAGE
 *   SQLite at METRICS_DB_PATH (prod: /data/metrics.sqlite, inside the service's Railway
 *   volume — NOT the container filesystem, which is wiped on every deploy).
 *
 * PRIVACY — non-negotiable, and enforced structurally rather than by convention:
 *   · No PII and no raw IPs are ever written. We store a SHA-256 of (daily salt + IP +
 *     user-agent), truncated, used ONLY to approximate a session count.
 *   · The salt is random per UTC day and stored in `meta`. Because it rotates daily,
 *     yesterday's hashes cannot be linked to today's — this is not a persistent user id.
 *   · DNT:1 or Sec-GPC:1 → human page_view/apply_click events are dropped entirely.
 *   · Known bots/crawlers/AI agents are classified into fixed coarse families
 *     (e.g. "Claude / Anthropic", "ChatGPT / OpenAI", "MCP Client") — raw User-Agent
 *     strings are NEVER stored.
 *   · `param_summary` on MCP calls is sanitised to known enum-ish values.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { IncomingMessage } from "node:http";
import { BONUS_TYPES, isUsStateCode } from "./contract.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const reqStorage = new AsyncLocalStorage<IncomingMessage>();

/** Run an async handler with the active HTTP request bound for MCP telemetry attribution. */
export function runWithRequest<T>(req: IncomingMessage, fn: () => Promise<T>): Promise<T> {
  return reqStorage.run(req, fn);
}

export type EventKind =
  | "page_view"
  | "filter_use"
  | "apply_click"
  | "mcp_tool_call"
  | "feed_hit";

export interface MetricEvent {
  kind: EventKind;
  path?: string;
  referrer?: string;
  device_class?: string;
  agent_family?: string;
  session_hash?: string;
  offer_id?: string;
  dest_host?: string;
  tool?: string;
  param_summary?: string;
  latency_ms?: number;
  session_id?: string;
  feed?: string;
  query?: string;
}

/* ------------------------------------------------------------------ config */

/** Metrics are on when explicitly enabled. Off by default so a dev run writes nothing. */
export function metricsEnabled(): boolean {
  return process.env.METRICS_ENABLED === "1" || Boolean(process.env.METRICS_DB_PATH);
}

function dbPath(): string {
  return process.env.METRICS_DB_PATH ?? path.join(PROJECT_ROOT, "data", "metrics.sqlite");
}

/* ------------------------------------------------------- bot / agent / DNT */

const BOT_RE =
  /(bot|crawler|spider|crawl|slurp|bingpreview|facebookexternalhit|embedly|quora link preview|pinterest|vkShare|W3C_Validator|redditbot|applebot|whatsapp|flipboard|tumblr|bitlybot|SkypeUriPreview|nuzzel|Discordbot|Google Page Speed|Qwantify|pinterestbot|Bitrix link preview|XING-contenttabreceiver|Chrome-Lighthouse|headlesschrome|python-requests|python-urllib|httpx|aiohttp|curl|wget|axios|node-fetch|undici|Go-http-client|okhttp|java\/|libwww|httpclient|claudebot|claude-web|claude-user|anthropic|gptbot|oai-searchbot|chatgpt-user|openai|perplexity|google-extended|cohere-ai|youbot|duckassistbot|meta-externalagent|mcp-remote|modelcontextprotocol|firecrawl|tavily|exa-search|jina|ccbot)/i;

/** Classify an incoming request into a fixed, non-PII agent family label. Raw UAs are never stored. */
export function classifyAgent(req: IncomingMessage | null): string {
  if (!req) return "Stdio / CLI";
  const ua = String(req.headers["user-agent"] ?? "");
  const mcpClient = String(req.headers["x-mcp-client"] ?? req.headers["x-agent-name"] ?? "");
  const sig = `${mcpClient} ${ua}`.trim();
  if (!sig) return "Other Agent";
  if (/claudebot|claude-web|claude-user|claude-code|claude desktop|anthropic/i.test(sig)) return "Claude / Anthropic";
  if (/gptbot|oai-searchbot|chatgpt-user|openai/i.test(sig)) return "ChatGPT / OpenAI";
  if (/perplexity/i.test(sig)) return "Perplexity";
  if (/google-extended|gemini|google-agent|googlebot|google-inspectiontool/i.test(sig)) return "Gemini / Google";
  if (/cursor|windsurf|cline|copilot|vscode|zed/i.test(sig)) return "Cursor / IDE";
  if (/mcp-remote|modelcontextprotocol|mcp-client|mcp\//i.test(sig)) return "MCP Client";
  if (/applebot/i.test(sig)) return "Apple / Siri";
  if (/meta-external|facebookexternalhit|llama/i.test(sig)) return "Meta AI";
  if (/cohere-ai|youbot|duckassistbot|phind|exa|tavily|firecrawl|jina|diffbot|ccbot/i.test(sig)) return "AI Search / Crawler";
  if (/python-requests|python-urllib|httpx|aiohttp|curl|wget|axios|node-fetch|undici|go-http-client|okhttp|java\/|libwww|httpclient/i.test(sig)) {
    return "REST / SDK Agent";
  }
  if (BOT_RE.test(sig)) return "Other Bot";
  return "Browser / Direct";
}

/** True when we must NOT record this human request at all. */
export function suppressed(req: IncomingMessage): boolean {
  const dnt = req.headers["dnt"];
  if (dnt === "1" || dnt === "yes") return true;
  if (req.headers["sec-gpc"] === "1") return true;
  const ua = String(req.headers["user-agent"] ?? "");
  if (!ua) return true; // no UA → not a human browser
  return BOT_RE.test(ua);
}

export function isBot(req: IncomingMessage): boolean {
  const ua = String(req.headers["user-agent"] ?? "");
  if (!ua) return true;
  return BOT_RE.test(ua);
}

export function deviceClass(req: IncomingMessage): string {
  const ua = String(req.headers["user-agent"] ?? "");
  return /Mobi|Android|iPhone|iPad|iPod|Windows Phone/i.test(ua) ? "mobile" : "desktop";
}

/** Referrer, reduced to a bare host so we never store a full external URL. */
export function referrerHost(req: IncomingMessage): string {
  const r = req.headers.referer ?? req.headers.referrer;
  if (typeof r !== "string" || !r) return "direct";
  try {
    return new URL(r).hostname.slice(0, 120);
  } catch {
    return "direct";
  }
}

/* ------------------------------------------------------------- session hash */

let db: Database.Database | null = null;

function open(): Database.Database | null {
  if (!metricsEnabled()) return null;
  if (db) return db;
  const p = dbPath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    db = new Database(p);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        ts            TEXT NOT NULL,
        day           TEXT NOT NULL,
        kind          TEXT NOT NULL,
        path          TEXT,
        referrer      TEXT,
        device_class  TEXT,
        agent_family  TEXT,
        session_hash  TEXT,
        offer_id      TEXT,
        dest_host     TEXT,
        tool          TEXT,
        param_summary TEXT,
        latency_ms    INTEGER,
        session_id    TEXT,
        feed          TEXT,
        query         TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_day        ON events(day);
      CREATE INDEX IF NOT EXISTS idx_events_kind_day   ON events(kind, day);
      CREATE INDEX IF NOT EXISTS idx_events_offer      ON events(offer_id);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rollup_daily (
        day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL,
        PRIMARY KEY (day, kind)
      );
      CREATE TABLE IF NOT EXISTS paid_funnel (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        ts            TEXT NOT NULL,
        day           TEXT NOT NULL,
        stage         TEXT NOT NULL,
        route         TEXT NOT NULL,
        traffic_class TEXT NOT NULL,
        session_hash  TEXT,
        settlement_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_paid_funnel_day_stage ON paid_funnel(day, stage, traffic_class);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_paid_funnel_settled_dedupe
        ON paid_funnel(stage, settlement_id)
        WHERE stage = 'payment_settled' AND settlement_id IS NOT NULL;
    `);
    // Safe migration for pre-existing prod SQLite volumes that predate agent_family.
    try {
      db.exec("ALTER TABLE events ADD COLUMN agent_family TEXT");
    } catch {
      /* column already exists */
    }
    return db;
  } catch (err) {
    console.error("metrics: DB unavailable, recording disabled:", err);
    db = null;
    return null;
  }
}

export function initMetrics(): void {
  if (open()) maybePurgeOldEvents();
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Random per-UTC-day salt. Rotating daily is what makes the hash non-linkable across
 * days — a persistent salt would quietly become a durable user identifier.
 */
function dailySalt(database: Database.Database, day: string): string {
  const key = `salt:${day}`;
  const row = database.prepare("SELECT v FROM meta WHERE k = ?").get(key) as { v: string } | undefined;
  if (row) return row.v;
  const salt = crypto.randomBytes(16).toString("hex");
  database.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(key, salt);
  database.prepare("DELETE FROM meta WHERE k LIKE 'salt:%' AND k < ?").run(key);
  return salt;
}

export function clientIp(req: IncomingMessage): string {
  const hops = Math.max(1, Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? "1", 10) || 1);
  const xff = req.headers["x-forwarded-for"];
  const entries = String(Array.isArray(xff) ? xff.join(",") : (xff ?? ""))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length) return entries[Math.max(0, entries.length - hops)].slice(0, 45);
  return req.socket?.remoteAddress ?? "";
}

/** Opaque, day-scoped session token. Not reversible, not stable across days. */
export function sessionHash(req: IncomingMessage): string {
  const database = open();
  if (!database) return "";
  try {
    const day = utcDay(new Date());
    const ip = clientIp(req);
    const ua = String(req.headers["user-agent"] ?? "");
    return crypto
      .createHash("sha256")
      .update(`${dailySalt(database, day)}|${ip}|${ua}`)
      .digest("hex")
      .slice(0, 16);
  } catch {
    return "";
  }
}

/** Raw usage events are kept this many days, then deleted (stated on the /disclosure page). */
export const EVENT_RETENTION_DAYS = 90;

export function purgeOldEvents(days: number = EVENT_RETENTION_DAYS): number {
  const database = open();
  if (!database) return 0;
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  return database.prepare("DELETE FROM events WHERE day < ?").run(cutoff).changes;
}

let lastPurgeDay = "";

export function maybePurgeOldEvents(now: Date = new Date()): boolean {
  const day = utcDay(now);
  if (day === lastPurgeDay) return false;
  lastPurgeDay = day;
  purgeOldEvents();
  return true;
}

export function browseFilterSummary(sp: URLSearchParams): string {
  const clean: Record<string, (v: string) => string> = {
    type: (v) => ((BONUS_TYPES as readonly string[]).includes(v) ? v : "invalid"),
    state: (v) => (isUsStateCode(v) ? v.toUpperCase() : "invalid"),
    min: (v) => (/^\d{1,6}$/.test(v) ? v : "invalid"),
    dd: (v) => (v === "yes" || v === "no" ? v : "invalid"),
    q: () => "1",
  };
  return Object.keys(clean)
    .filter((k) => (sp.get(k) ?? "") !== "")
    .map((k) => `${k}=${clean[k](sp.get(k) ?? "")}`)
    .join("&");
}

/* ------------------------------------------------------- fire-and-forget queue */

let queue: MetricEvent[] = [];
let timer: NodeJS.Timeout | null = null;

const MAX_QUEUE = 5000;

function flush(): void {
  maybePurgeOldEvents();
  const database = db;
  if (!database || queue.length === 0) return;
  const batch = queue;
  queue = [];
  try {
    const now = new Date();
    const ts = now.toISOString();
    const day = utcDay(now);
    const ins = database.prepare(`
      INSERT INTO events (ts, day, kind, path, referrer, device_class, agent_family, session_hash,
                          offer_id, dest_host, tool, param_summary, latency_ms,
                          session_id, feed, query)
      VALUES (@ts, @day, @kind, @path, @referrer, @device_class, @agent_family, @session_hash,
              @offer_id, @dest_host, @tool, @param_summary, @latency_ms,
              @session_id, @feed, @query)
    `);
    const up = database.prepare(`
      INSERT INTO rollup_daily (day, kind, n) VALUES (?, ?, ?)
      ON CONFLICT(day, kind) DO UPDATE SET n = n + excluded.n
    `);
    const counts = new Map<string, number>();
    const tx = database.transaction((rows: MetricEvent[]) => {
      for (const e of rows) {
        ins.run({
          ts,
          day,
          kind: e.kind,
          path: e.path ?? null,
          referrer: e.referrer ?? null,
          device_class: e.device_class ?? null,
          agent_family: e.agent_family ?? null,
          session_hash: e.session_hash ?? null,
          offer_id: e.offer_id ?? null,
          dest_host: e.dest_host ?? null,
          tool: e.tool ?? null,
          param_summary: e.param_summary ?? null,
          latency_ms: e.latency_ms ?? null,
          session_id: e.session_id ?? null,
          feed: e.feed ?? null,
          query: e.query ?? null,
        });
        counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
      }
      for (const [kind, n] of counts) up.run(day, kind, n);
    });
    tx(batch);
  } catch (err) {
    console.error("metrics: flush failed (events dropped):", err);
  }
}

export function record(e: MetricEvent): void {
  if (!metricsEnabled()) return;
  if (!db && !open()) return;
  if (queue.length >= MAX_QUEUE) return;
  queue.push(e);
  if (!timer) {
    timer = setInterval(() => {
      flush();
    }, 1000);
    timer.unref?.();
  }
}

export function flushNow(): void {
  flush();
}

/* ------------------------------------------------------------------- writes */

export function recordPageView(req: IncomingMessage, route: string, query?: string): void {
  if (suppressed(req)) return;
  record({
    kind: query ? "filter_use" : "page_view",
    path: route,
    referrer: referrerHost(req),
    device_class: deviceClass(req),
    session_hash: sessionHash(req),
    query: query ?? undefined,
  });
}

export function recordApplyClick(req: IncomingMessage, offerId: string, destHost: string): void {
  if (suppressed(req)) return;
  record({
    kind: "apply_click",
    path: "/go",
    referrer: referrerHost(req),
    device_class: deviceClass(req),
    session_hash: sessionHash(req),
    offer_id: offerId,
    dest_host: destHost,
  });
}

/** MCP/CLI traffic is machine traffic — recorded regardless of bot filtering.
 *  `req` is optional: if null, checks AsyncLocalStorage for the active Streamable HTTP request. */
export function recordMcpCall(
  req: IncomingMessage | null,
  tool: string,
  latencyMs: number,
  paramSummary: string,
): void {
  if (process.env.METRICS_ENABLED !== "1" && !process.env.METRICS_DB_PATH) return;
  const activeReq = req ?? reqStorage.getStore() ?? null;
  record({
    kind: "mcp_tool_call",
    tool: tool.slice(0, 80),
    param_summary: paramSummary.slice(0, 200),
    latency_ms: Math.max(0, Math.round(latencyMs)),
    agent_family: classifyAgent(activeReq),
    device_class: "agent",
    session_id: activeReq ? sessionHash(activeReq) : "stdio",
  });
}

/** Feed/discovery hits. Agents fetching llms.txt, OpenAPI, MCP, or JSON feeds. */
export function recordFeedHit(req: IncomingMessage, feed: string): void {
  const bot = isBot(req);
  record({
    kind: "feed_hit",
    feed: feed.slice(0, 60),
    device_class: bot ? "agent" : deviceClass(req),
    agent_family: classifyAgent(req),
    session_id: sessionHash(req),
  });
}

/* ------------------------------------------------------------------- reads */

export interface LiveCounters {
  visitors_24h: number;
  apply_clicks_24h: number;
  mcp_calls_24h: number;
}

function sinceIso(hours: number): string {
  return new Date(Date.now() - hours * 3600_000).toISOString();
}

export function liveCounters(): LiveCounters {
  const database = open();
  if (!database) return { visitors_24h: 0, apply_clicks_24h: 0, mcp_calls_24h: 0 };
  try {
    const since = sinceIso(24);
    const q = (sql: string) => (database.prepare(sql).get(since) as { n: number } | undefined)?.n ?? 0;
    return {
      visitors_24h: q("SELECT COUNT(DISTINCT session_hash) AS n FROM events WHERE ts >= ? AND kind = 'page_view'"),
      apply_clicks_24h: q("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind = 'apply_click'"),
      mcp_calls_24h: q("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind = 'mcp_tool_call'"),
    };
  } catch {
    return { visitors_24h: 0, apply_clicks_24h: 0, mcp_calls_24h: 0 };
  }
}

export interface PublicTrafficMeter {
  generated_at: string;
  window_days: number;
  metrics_active: boolean;
  agent_hits_24h: number;
  agent_hits_7d: number;
  agent_hits_all_time: number;
  unique_agent_sessions_24h: number;
  mcp_calls_24h: number;
  mcp_calls_all_time: number;
  feed_hits_24h: number;
  agent_outbound_clicks_24h: number;
  human_visitors_24h: number;
  human_apply_clicks_24h: number;
  by_agent_family: { family: string; hits: number; share_pct: number }[];
  by_surface: { surface: string; hits: number }[];
  top_tools: { tool: string; calls: number; avg_latency_ms: number }[];
  daily: { day: string; agents: number; humans: number }[];
}

function surfaceBucket(kind: string, feed: string | null): string {
  if (kind === "mcp_tool_call" || feed === "mcp") return "MCP";
  const f = feed ?? "";
  if (f.startsWith("x402:")) return "x402 Pro API";
  if (f.startsWith("api/") || f === "api" || f === "openapi.json") return "REST API";
  if (f === "llms.txt" || f === "llms-full.txt" || f === "skill.md" || f.startsWith("okf")) return "LLMs / Docs";
  if (f.startsWith(".well-known/") || f === "server.json" || f === "robots.txt" || f === "sitemap.xml") return "Discovery";
  if (f.startsWith("go:")) return "Outbound Apply";
  return "Web / Feeds";
}

/** Public, privacy-preserving AI agent traffic meter for /, /traffic, /api/traffic, and MCP. */
export function publicTrafficMeter(days = 14): PublicTrafficMeter {
  const windowDays = Math.max(1, Math.min(90, Math.round(days)));
  const empty: PublicTrafficMeter = {
    generated_at: new Date().toISOString(),
    window_days: windowDays,
    metrics_active: false,
    agent_hits_24h: 0,
    agent_hits_7d: 0,
    agent_hits_all_time: 0,
    unique_agent_sessions_24h: 0,
    mcp_calls_24h: 0,
    mcp_calls_all_time: 0,
    feed_hits_24h: 0,
    agent_outbound_clicks_24h: 0,
    human_visitors_24h: 0,
    human_apply_clicks_24h: 0,
    by_agent_family: [],
    by_surface: [],
    top_tools: [],
    daily: [],
  };
  const database = open();
  if (!database) return empty;
  try {
    const since24h = sinceIso(24);
    const since7d = sinceIso(24 * 7);
    const sinceWindow = new Date(Date.now() - windowDays * 86_400_000).toISOString();
    const sinceDay = utcDay(new Date(Date.now() - windowDays * 86_400_000));

    const q1 = (sql: string, ...args: unknown[]) =>
      (database.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0;

    const agent_hits_24h = q1(
      "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind IN ('mcp_tool_call','feed_hit')",
      since24h,
    );
    const agent_hits_7d = q1(
      "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind IN ('mcp_tool_call','feed_hit')",
      since7d,
    );
    const agent_hits_all_time = q1(
      "SELECT COALESCE(SUM(n), 0) AS n FROM rollup_daily WHERE kind IN ('mcp_tool_call','feed_hit')",
    );
    const unique_agent_sessions_24h = q1(
      "SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE ts >= ? AND kind IN ('mcp_tool_call','feed_hit') AND session_id IS NOT NULL AND session_id <> ''",
      since24h,
    );
    const mcp_calls_24h = q1("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind = 'mcp_tool_call'", since24h);
    const mcp_calls_all_time = q1("SELECT COALESCE(SUM(n), 0) AS n FROM rollup_daily WHERE kind = 'mcp_tool_call'");
    const feed_hits_24h = q1("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind = 'feed_hit'", since24h);
    const agent_outbound_clicks_24h = q1(
      "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind = 'feed_hit' AND feed LIKE 'go:%'",
      since24h,
    );
    const human_visitors_24h = q1(
      "SELECT COUNT(DISTINCT session_hash) AS n FROM events WHERE ts >= ? AND kind = 'page_view'",
      since24h,
    );
    const human_apply_clicks_24h = q1(
      "SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind = 'apply_click'",
      since24h,
    );

    const familyRows = database
      .prepare(
        `SELECT COALESCE(agent_family, 'Unclassified') AS family, COUNT(*) AS hits
         FROM events
         WHERE ts >= ? AND kind IN ('mcp_tool_call','feed_hit')
         GROUP BY family ORDER BY hits DESC LIMIT 12`,
      )
      .all(sinceWindow) as { family: string; hits: number }[];
    const familyTotal = familyRows.reduce((s, r) => s + r.hits, 0) || 1;
    const by_agent_family = familyRows.map((r) => ({
      family: r.family,
      hits: r.hits,
      share_pct: Math.round((r.hits / familyTotal) * 1000) / 10,
    }));

    const surfaceRows = database
      .prepare(
        `SELECT kind, feed, COUNT(*) AS hits
         FROM events
         WHERE ts >= ? AND kind IN ('mcp_tool_call','feed_hit')
         GROUP BY kind, feed`,
      )
      .all(sinceWindow) as { kind: string; feed: string | null; hits: number }[];
    const surfaceMap = new Map<string, number>();
    for (const r of surfaceRows) {
      const bucket = surfaceBucket(r.kind, r.feed);
      surfaceMap.set(bucket, (surfaceMap.get(bucket) ?? 0) + r.hits);
    }
    const by_surface = [...surfaceMap.entries()]
      .map(([surface, hits]) => ({ surface, hits }))
      .sort((a, b) => b.hits - a.hits);

    const top_tools = database
      .prepare(
        `SELECT tool, COUNT(*) AS calls, CAST(ROUND(AVG(COALESCE(latency_ms, 0))) AS INTEGER) AS avg_latency_ms
         FROM events
         WHERE ts >= ? AND kind = 'mcp_tool_call' AND tool IS NOT NULL
         GROUP BY tool ORDER BY calls DESC LIMIT 10`,
      )
      .all(sinceWindow) as { tool: string; calls: number; avg_latency_ms: number }[];

    const daily = database
      .prepare(
        `SELECT day,
                SUM(CASE WHEN kind IN ('mcp_tool_call','feed_hit') THEN n ELSE 0 END) AS agents,
                SUM(CASE WHEN kind = 'page_view' THEN n ELSE 0 END) AS humans
         FROM rollup_daily WHERE day >= ? GROUP BY day ORDER BY day`,
      )
      .all(sinceDay) as { day: string; agents: number; humans: number }[];

    return {
      generated_at: new Date().toISOString(),
      window_days: windowDays,
      metrics_active: true,
      agent_hits_24h,
      agent_hits_7d,
      agent_hits_all_time,
      unique_agent_sessions_24h,
      mcp_calls_24h,
      mcp_calls_all_time,
      feed_hits_24h,
      agent_outbound_clicks_24h,
      human_visitors_24h,
      human_apply_clicks_24h,
      by_agent_family,
      by_surface,
      top_tools,
      daily,
    };
  } catch (err) {
    console.error("metrics: publicTrafficMeter failed:", err);
    return empty;
  }
}

export interface DayRow {
  day: string;
  visitors: number;
  agents: number;
}

export interface FunnelRow {
  landing: number;
  browse: number;
  detail: number;
  apply: number;
}

export interface OfferCtr {
  offer_id: string;
  clicks: number;
}

export interface DashboardData {
  generated_at: string;
  db_path: string;
  totals: { events: number };
  daily: DayRow[];
  funnel: FunnelRow;
  offers: OfferCtr[];
  filters: { query: string; n: number }[];
  mcp_tools: { tool: string; n: number }[];
  feeds: { feed: string; n: number }[];
  anomalies: string[];
}

const DASH_DAYS = 14;

export function dashboardData(): DashboardData {
  const empty: DashboardData = {
    generated_at: new Date().toISOString(),
    db_path: dbPath(),
    totals: { events: 0 },
    daily: [],
    funnel: { landing: 0, browse: 0, detail: 0, apply: 0 },
    offers: [],
    filters: [],
    mcp_tools: [],
    feeds: [],
    anomalies: [],
  };
  const database = open();
  if (!database) return empty;
  try {
    const since = new Date(Date.now() - DASH_DAYS * 86400_000).toISOString();

    const daily = database
      .prepare(
        `SELECT day,
                SUM(CASE WHEN kind = 'page_view' THEN n ELSE 0 END)          AS visitors,
                SUM(CASE WHEN kind IN ('mcp_tool_call','feed_hit') THEN n ELSE 0 END) AS agents
         FROM rollup_daily WHERE day >= ? GROUP BY day ORDER BY day`,
      )
      .all(utcDay(new Date(Date.now() - DASH_DAYS * 86400_000))) as DayRow[];

    const funnel: FunnelRow = {
      landing: (
        database.prepare("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind='page_view' AND path='/'").get(since) as { n: number }
      ).n,
      browse: (
        database.prepare("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND (path='/bonuses' OR kind='filter_use')").get(since) as { n: number }
      ).n,
      detail: (
        database.prepare("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND path LIKE '/bonuses/%'").get(since) as { n: number }
      ).n,
      apply: (
        database.prepare("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND kind='apply_click'").get(since) as { n: number }
      ).n,
    };

    const offers = database
      .prepare(
        `SELECT offer_id, COUNT(*) AS clicks FROM events
         WHERE ts >= ? AND kind='apply_click' AND offer_id IS NOT NULL
         GROUP BY offer_id ORDER BY clicks DESC LIMIT 10`,
      )
      .all(since) as OfferCtr[];

    const filters = database
      .prepare(
        `SELECT query, COUNT(*) AS n FROM events
         WHERE ts >= ? AND kind='filter_use' AND query IS NOT NULL AND query <> ''
         GROUP BY query ORDER BY n DESC LIMIT 12`,
      )
      .all(since) as { query: string; n: number }[];

    const mcp_tools = database
      .prepare(
        `SELECT tool, COUNT(*) AS n FROM events
         WHERE ts >= ? AND kind='mcp_tool_call' AND tool IS NOT NULL
         GROUP BY tool ORDER BY n DESC LIMIT 12`,
      )
      .all(since) as { tool: string; n: number }[];

    const feeds = database
      .prepare(
        `SELECT feed, COUNT(*) AS n FROM events
         WHERE ts >= ? AND kind='feed_hit' AND feed IS NOT NULL
         GROUP BY feed ORDER BY n DESC LIMIT 12`,
      )
      .all(since) as { feed: string; n: number }[];

    const totals = database.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };

    const anomalies: string[] = [];
    if (daily.length >= 3) {
      const last = daily[daily.length - 1]?.visitors ?? 0;
      const prior = daily.slice(0, -1).map((d) => d.visitors);
      const avg = prior.reduce((a, b) => a + b, 0) / Math.max(1, prior.length);
      if (avg >= 5 && last > avg * 3) {
        anomalies.push(`traffic spike: ${last} visitors today vs ${avg.toFixed(1)} avg — check for a crawler or a referrer`);
      }
    }

    return {
      generated_at: new Date().toISOString(),
      db_path: dbPath(),
      totals: { events: totals.n },
      daily,
      funnel,
      offers,
      filters,
      mcp_tools,
      feeds,
      anomalies,
    };
  } catch (err) {
    console.error("metrics: dashboard query failed:", err);
    return empty;
  }
}

export function recentRows(limit = 5): Record<string, unknown>[] {
  const database = open();
  if (!database) return [];
  try {
    return database
      .prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
  } catch {
    return [];
  }
}

/* ------------------------------------------------ privacy-preserving paid funnel */

export type FunnelStage =
  | "sample_completed"
  | "payment_challenge_issued"
  | "payment_settled"
  | "result_delivered"
  | "repeat_paid_delivery";

export type FunnelTrafficClass = "customer" | "qa" | "owner" | "crawler";

/** Separate QA, owner, and crawler traffic from genuine customers without storing raw IPs or identities. */
export function classifyTrafficClass(req: IncomingMessage | null): FunnelTrafficClass {
  if (!req) return "qa";
  const explicit = String(req.headers["x-traffic-class"] ?? "").trim().toLowerCase();
  if (explicit === "qa" || explicit === "owner" || explicit === "crawler") return explicit;
  if (req.headers["x-x402-bypass"]) return "qa";
  const ua = String(req.headers["user-agent"] ?? "");
  if (/googlebot|bingbot|claudebot|gptbot|oai-searchbot|perplexitybot|ccbot|ahrefs|semrush|lighthouse|crawler|spider/i.test(ua)) {
    return "crawler";
  }
  return "customer";
}

export function recordFunnelEvent(
  req: IncomingMessage | null,
  stage: FunnelStage,
  opts: { route?: string; settlementId?: string | null; trafficClass?: FunnelTrafficClass } = {},
): void {
  const database = open();
  if (!database) return;
  try {
    const now = new Date();
    const ts = now.toISOString();
    const day = utcDay(now);
    const route = (opts.route ?? "/api/x402/optimize").slice(0, 80);
    const trafficClass = opts.trafficClass ?? classifyTrafficClass(req);
    const sh = req ? sessionHash(req) : null;
    const sid = opts.settlementId ?? null;
    database
      .prepare(
        `INSERT OR IGNORE INTO paid_funnel (ts, day, stage, route, traffic_class, session_hash, settlement_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ts, day, stage, route, trafficClass, sh, sid);
  } catch (err) {
    console.error("metrics: recordFunnelEvent failed:", err);
  }
}

/** Same-day repeat paid delivery check using daily-salted hash (no cross-day identity tracking). */
export function hasPriorPaidDeliveryToday(req: IncomingMessage | null, currentSettlementId: string): boolean {
  const database = open();
  if (!database || !req) return false;
  const sh = sessionHash(req);
  if (!sh) return false;
  try {
    const day = utcDay(new Date());
    const row = database
      .prepare(
        `SELECT COUNT(*) AS n FROM paid_funnel
         WHERE day = ? AND stage = 'payment_settled' AND session_hash = ? AND settlement_id IS NOT NULL AND settlement_id <> ?`,
      )
      .get(day, sh, currentSettlementId) as { n: number } | undefined;
    return (row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

export interface PaidFunnelSummary {
  window_days: number;
  customer: Record<FunnelStage, number>;
  qa: Record<FunnelStage, number>;
  owner: Record<FunnelStage, number>;
  crawler: Record<FunnelStage, number>;
}

export function paidFunnelSummary(days = 14): PaidFunnelSummary {
  const emptyStages = (): Record<FunnelStage, number> => ({
    sample_completed: 0,
    payment_challenge_issued: 0,
    payment_settled: 0,
    result_delivered: 0,
    repeat_paid_delivery: 0,
  });
  const out: PaidFunnelSummary = {
    window_days: Math.max(1, Math.min(90, Math.round(days))),
    customer: emptyStages(),
    qa: emptyStages(),
    owner: emptyStages(),
    crawler: emptyStages(),
  };
  const database = open();
  if (!database) return out;
  try {
    const sinceDay = utcDay(new Date(Date.now() - out.window_days * 86_400_000));
    const rows = database
      .prepare(
        `SELECT traffic_class, stage, COUNT(*) AS n
         FROM paid_funnel
         WHERE day >= ?
         GROUP BY traffic_class, stage`,
      )
      .all(sinceDay) as { traffic_class: FunnelTrafficClass; stage: FunnelStage; n: number }[];
    for (const r of rows) {
      if (out[r.traffic_class] && r.stage in out[r.traffic_class]) {
        out[r.traffic_class][r.stage] = r.n;
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

export function closeMetrics(): void {
  flush();
  if (timer) clearInterval(timer);
  timer = null;
  db?.close();
  db = null;
}
