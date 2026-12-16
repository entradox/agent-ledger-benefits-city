import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import { iso, makeBonus, setupDb } from "./helpers.js";

const U = "https://aiagentscity.com/benefits";
const CTX = { basePath: "/benefits", publicUrl: U };
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-meter-"));
process.env.PUBLIC_URL = U;
process.env.METRICS_ENABLED = "1";
process.env.METRICS_DB_PATH = path.join(tmpDir, "metrics.sqlite");

const sampleBonuses = [
  makeBonus({
    id: "bank-a",
    bank_or_issuer: "Alpha Bank",
    product_name: "Alpha Checking",
    bonus_type: "bank_account",
    bonus_amount_usd: 500,
    min_deposit_usd: 2500,
    direct_deposit_required: true,
    requirements: ["Deposit $2,500 and receive $1,000 qualifying direct deposit within 90 days"],
    expiry_date: iso(20),
    last_verified_date: iso(0),
    verification: { method: "issuer_page", verified_at: iso(0), sources: [`${U}/source-a`] },
    source_url: `${U}/source-a`,
    application_url: `${U}/apply-a`,
  }),
  makeBonus({
    id: "savings-b",
    bank_or_issuer: "Beta Savings",
    product_name: "Beta High-Yield Savings",
    bonus_type: "savings",
    bonus_amount_usd: 400,
    min_deposit_usd: 15000,
    direct_deposit_required: false,
    requirements: ["Deposit $15,000 new money and maintain balance for 90 days"],
    expiry_date: iso(45),
    last_verified_date: iso(-1),
    verification: { method: "issuer_page", verified_at: iso(-1), sources: [`${U}/source-b`] },
    source_url: `${U}/source-b`,
    application_url: `${U}/apply-b`,
  }),
  makeBonus({
    id: "card-c",
    bank_or_issuer: "Gamma Card",
    product_name: "Gamma Preferred",
    bonus_type: "credit_card",
    bonus_amount_usd: 750,
    annual_fee_usd: 95,
    requirements: ["Spend $4,000 in 3 months"],
    direct_deposit_required: false,
    expiry_date: iso(60),
    last_verified_date: iso(-2),
    verification: { method: "issuer_page", verified_at: iso(-2), sources: [`${U}/source-c`] },
    source_url: `${U}/source-c`,
    application_url: `${U}/apply-c`,
  }),
  makeBonus({
    id: "broker-d",
    bank_or_issuer: "Delta Brokerage",
    product_name: "Delta Transfer Match",
    bonus_type: "brokerage",
    bonus_amount_usd: 1000,
    min_deposit_usd: 100000,
    direct_deposit_required: false,
    requirements: ["Transfer $100,000 and hold for 90 days"],
    expiry_date: iso(90),
    last_verified_date: iso(-10),
    verification: { method: "issuer_page", verified_at: iso(-10), sources: [`${U}/source-d`] },
    source_url: `${U}/source-d`,
    application_url: `${U}/apply-d`,
  }),
];

await setupDb(sampleBonuses);

const { classifyAgent, record, flushNow, publicTrafficMeter, closeMetrics } = await import("../metrics.js");
const { trafficBadgeSvg } = await import("../badge.js");
const { trafficPage, robotsText, llmsFullText } = await import("../site.js");
const { X402_ROUTES, x402Manifest, buildPaymentRequired, enrichedCatalog, optimizeBonusStack, catalogDelta } = await import("../x402.js");
const { resolveApplyUrl, isSponsored, getSponsor } = await import("../links.js");

function fakeReq(ua: string): http.IncomingMessage {
  return { headers: { "user-agent": ua }, socket: {} } as unknown as http.IncomingMessage;
}

test.after(() => {
  closeMetrics();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("classifyAgent maps global AI agent user-agents into coarse non-PII families", () => {
  assert.equal(classifyAgent(fakeReq("Claude-User/1.0")), "Claude / Anthropic");
  assert.equal(classifyAgent(fakeReq("ChatGPT-User/1.0")), "ChatGPT / OpenAI");
  assert.equal(classifyAgent(fakeReq("PerplexityBot/1.0")), "Perplexity");
  assert.equal(classifyAgent(fakeReq("Google-Extended")), "Gemini / Google");
  assert.equal(classifyAgent(fakeReq("Cursor/0.45")), "Cursor / IDE");
  assert.equal(classifyAgent(fakeReq("Applebot-Extended/0.1")), "Apple / Siri");
  assert.equal(classifyAgent(fakeReq("meta-externalagent/1.1")), "Meta AI");
  assert.equal(classifyAgent(fakeReq("Mozilla/5.0 Chrome/131.0")), "Browser / Direct");
});

test("publicTrafficMeter aggregates recorded agent hits, families, and MCP tools", () => {
  record({ kind: "mcp_tool_call", tool: "search_bonuses", latency_ms: 12, session_id: "s1", agent_family: "Claude / Anthropic" });
  record({ kind: "mcp_tool_call", tool: "optimize_bonus_stack", latency_ms: 18, session_id: "s2", agent_family: "ChatGPT / OpenAI" });
  record({ kind: "feed_hit", feed: "api/search", session_id: "s3", agent_family: "Perplexity" });
  record({ kind: "feed_hit", feed: "llms.txt", session_id: "s4", agent_family: "Gemini / Google" });
  record({ kind: "page_view", path: "/", session_hash: "h1", agent_family: "Browser / Direct" });
  flushNow();

  const meter = publicTrafficMeter(30);
  assert.equal(meter.metrics_active, true);
  assert.equal(meter.window_days, 30);
  assert.equal(meter.agent_hits_24h, 4);
  assert.equal(meter.mcp_calls_24h, 2);
  assert.equal(meter.feed_hits_24h, 2);
  assert.equal(meter.human_visitors_24h, 1);
  assert.equal(meter.agent_hits_all_time, 4);
  assert.ok(meter.by_agent_family.some((r) => r.family === "Claude / Anthropic" && r.hits === 1));
  assert.ok(meter.top_tools.some((r) => r.tool === "search_bonuses" && r.calls === 1));

  const svg = trafficBadgeSvg(meter.agent_hits_24h, meter.mcp_calls_24h, meter.metrics_active);
  assert.ok(svg.includes("<svg"));
  assert.ok(svg.includes("AI Agent Traffic"));
  assert.ok(svg.includes("4 hits/24h"));

  const html = trafficPage(CTX, meter);
  assert.ok(html.includes("AI Agent Traffic Meter"));
  assert.ok(html.includes("Claude / Anthropic"));
  assert.ok(html.includes("traffic-badge.svg"));
});

test("robotsText welcomes global AI crawlers and llmsFullText includes complete catalog", () => {
  const robots = robotsText(CTX);
  for (const bot of ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "PerplexityBot", "Google-Extended", "Applebot-Extended", "Meta-ExternalAgent"]) {
    assert.ok(robots.includes(`User-agent: ${bot}`), `robots.txt missing ${bot}`);
  }
  const full = llmsFullText(CTX);
  assert.ok(full.includes("Alpha Checking"));
  assert.ok(full.includes("Beta High-Yield Savings"));
  assert.ok(full.includes("Gamma Preferred"));
  assert.ok(full.includes("Delta Transfer Match"));
  assert.ok(full.includes(`${U}/mcp`));
});

test("x402 manifest, 402 payment-required payload, enriched catalog, stack optimizer, and delta feed", () => {
  process.env.X402_PAY_TO = "0x1111111111111111111111111111111111111111";
  const manifest = x402Manifest(U) as Record<string, any>;
  assert.equal(manifest.x402Version, 2);
  // Default facilitator (x402.org) only supports Base Sepolia, so mainnet transparently reports awaiting_mainnet_facilitator
  assert.equal(manifest.status, "awaiting_mainnet_facilitator");
  assert.equal(manifest.endpoints.length, 3);
  assert.ok(manifest.facilitator_warning);

  const req402 = buildPaymentRequired(U, X402_ROUTES[0]);
  assert.equal(req402.payload.x402Version, 2);
  assert.equal(req402.payload.accepts[0].amount, "100000");
  assert.equal(req402.payload.resource.url, `${U}${X402_ROUTES[0].path}`);

  const cat = enrichedCatalog();
  assert.equal(cat.count, 4);
  assert.ok(cat.offers[0].analytics.capital_efficiency);

  const plan = optimizeBonusStack({
    scope: "all",
    state: "GA",
    available_cash_usd: 20000,
    monthly_spend_usd: 2000,
    has_direct_deposit: true,
    monthly_direct_deposit_usd: 3000,
    has_business: false,
    max_offers: 4,
  });
  assert.ok(plan.selected_count >= 2);
  assert.ok(plan.total_estimated_usd >= 900);
  assert.ok(plan.total_cash_allocated_usd <= 20000);

  const delta = catalogDelta(iso(-3));
  assert.equal(delta.updated_offers_count, 3);

  // CDP facilitator mode resolves Base mainnet cleanly when CDP_API_KEY_ID + CDP_API_KEY_SECRET are present
  process.env.CDP_API_KEY_ID = "test-cdp-key-id";
  process.env.CDP_API_KEY_SECRET = "test-cdp-key-secret";
  const cdpManifest = x402Manifest(U) as Record<string, any>;
  assert.equal(cdpManifest.status, "configured_unverified");
  assert.equal(cdpManifest.facilitator, "https://api.cdp.coinbase.com/platform/v2/x402");
  assert.equal(cdpManifest.facilitator_warning, undefined);
  delete process.env.CDP_API_KEY_ID;
  delete process.env.CDP_API_KEY_SECRET;
  delete process.env.X402_PAY_TO;
});

test("env-driven AFFILIATE_URLS rail and FTC-labeled weekly sponsor slot", () => {
  const b = sampleBonuses[0];
  assert.equal(isSponsored(b), false);
  process.env.AFFILIATE_URLS = JSON.stringify({ "bank-a": `${U}/partner-bank-a` });
  assert.equal(isSponsored(b), true);
  assert.equal(resolveApplyUrl(b), `${U}/partner-bank-a`);
  delete process.env.AFFILIATE_URLS;
  assert.equal(isSponsored(b), false);

  assert.equal(getSponsor(), null);
  process.env.SPONSOR_NAME = "Demo Sponsor";
  process.env.SPONSOR_TAGLINE = "High-yield business treasury for builders.";
  process.env.SPONSOR_URL = `${U}/sponsor-demo`;
  process.env.SPONSOR_CTA = "Learn more";
  const sp = getSponsor();
  assert.ok(sp);
  assert.equal(sp!.name, "Demo Sponsor");
  assert.equal(sp!.cta, "Learn more");
  delete process.env.SPONSOR_NAME;
  delete process.env.SPONSOR_TAGLINE;
  delete process.env.SPONSOR_URL;
  delete process.env.SPONSOR_CTA;
});
