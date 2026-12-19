import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker.js";
import type { PublicBonus } from "../links.js";

const req = (path: string, init?: RequestInit) => new Request(`https://aiagentscity.com${path}`, init);
const ENV = { BASE_PATH: "/benefits", PUBLIC_URL: "https://aiagentscity.com/benefits" };

test("P0 audit: zero $0 active offers, count parity across bonuses.json/stats/about/llms.txt, and source_type honesty", async () => {
  const [feedRes, statsRes, aboutRes, llmsRes, skillRes, mcpRes] = await Promise.all([
    worker.fetch(req("/benefits/api/bonuses.json"), ENV),
    worker.fetch(req("/benefits/api/stats"), ENV),
    worker.fetch(req("/benefits/about"), ENV),
    worker.fetch(req("/benefits/llms.txt"), ENV),
    worker.fetch(req("/benefits/skill.md"), ENV),
    worker.fetch(
      req("/benefits/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      ENV,
    ),
  ]);

  assert.equal(feedRes.status, 200);
  assert.equal(statsRes.status, 200);
  assert.equal(aboutRes.status, 200);
  assert.equal(llmsRes.status, 200);
  assert.equal(skillRes.status, 200);
  assert.equal(mcpRes.status, 200);

  const offers = (await feedRes.json()) as PublicBonus[];
  const stats = (await statsRes.json()) as {
    total_offers: number;
    total_headline_value_usd: number;
    issuer_sourced_pct: number;
    fresh_verified_count: number;
    stale_over_30d_count: number;
    oldest_verified_date: string;
    mcp_tool_count: number;
    generated_at: string;
  };
  const aboutHtml = await aboutRes.text();
  const llmsTxt = await llmsRes.text();
  const skillMd = await skillRes.text();
  const mcpJson = (await mcpRes.json()) as { result: { tools: unknown[] } };

  // 1. Zero $0 active offers
  assert.equal(offers.filter((o) => o.bonus_amount_usd <= 0).length, 0);

  // 2. Exact count parity across all surfaces (no hardcoded 150+)
  assert.equal(stats.total_offers, offers.length);
  assert.ok(stats.generated_at);
  assert.ok(aboutHtml.includes(`<strong>${stats.total_offers}</strong>`));
  assert.ok(!aboutHtml.includes("150+"), "/about must not contain stale hardcoded 150+");
  assert.ok(llmsTxt.includes(`${stats.total_offers} active positive-bonus offers`));

  // 3. MCP tool count parity between tools/list, /api/stats, and /skill.md
  assert.equal(mcpJson.result.tools.length, 12);
  assert.equal(stats.mcp_tool_count, 12);
  assert.ok(skillMd.includes("12 MCP tools"), "skill.md must match actual 12 MCP tools");

  // 4. Aggregator offer (Hyatt Business on doctorofcredit.com) must NOT render "View Issuer Source"
  const hyattRes = await worker.fetch(req("/benefits/bonuses/chase-world-of-hyatt-business-70k"), ENV);
  assert.equal(hyattRes.status, 200);
  const hyattHtml = await hyattRes.text();
  assert.ok(!hyattHtml.includes("View Issuer Source"), "aggregator-sourced Hyatt Business must not say View Issuer Source");
  assert.ok(hyattHtml.includes("View Source (doctorofcredit.com)"));
  assert.ok(hyattHtml.includes("Annual fee:"));
  assert.ok(hyattHtml.includes("1.6¢/pt"));
  assert.ok(hyattHtml.includes("No published end date"));
});

test("P1 audit: /api/bonuses list endpoint, 301 slug redirects, /pricing HTML table, and global sort", async () => {
  // REST list endpoint
  const listRes = await worker.fetch(req("/benefits/api/bonuses?limit=2&sort=value"), ENV);
  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()) as { count: number; total: number; offers: PublicBonus[] };
  assert.equal(listJson.count, 2);
  assert.ok(listJson.offers[0].bonus_amount_usd >= listJson.offers[1].bonus_amount_usd);

  // 301 slug redirects for deduped & value-aligned slugs
  for (const [oldSlug, newSlug] of [
    ["wells-fargo-premier-checking-2000", "wells-fargo-premier-checking-2500"],
    ["wells-fargo-premier-wellstrade-2000", "wells-fargo-premier-checking-2500"],
    ["chase-private-client-checking-3000", "chase-private-client-checking-1000"],
    ["santander-checking-500", "santander-checking-300"],
  ]) {
    const r = await worker.fetch(req(`/benefits/bonuses/${oldSlug}`), ENV);
    assert.equal(r.status, 301, `Expected 301 for ${oldSlug}`);
    assert.ok((r.headers.get("location") ?? "").endsWith(`/benefits/bonuses/${newSlug}`));
  }

  // /pricing renders HTML table (no raw markdown <pre>)
  const pricingRes = await worker.fetch(req("/benefits/pricing"), ENV);
  assert.equal(pricingRes.status, 200);
  const pricingHtml = await pricingRes.text();
  assert.ok(pricingHtml.includes("<table class=\"data-table\">"));
  assert.ok(!pricingHtml.includes("<pre>"));
});

test("UI integrity: all HTML pages use site.css design system classes with zero dark-on-light contrast bugs", async () => {
  const routes = [
    "/benefits/bonuses",
    "/benefits/agents",
    "/benefits/pricing",
    "/benefits/about",
    "/benefits/disclosure",
    "/benefits/privacy",
    "/benefits/bonuses/chase-world-of-hyatt-business-70k",
  ];

  for (const route of routes) {
    const res = await worker.fetch(req(route), ENV);
    assert.equal(res.status, 200, `${route} must return 200`);
    const html = await res.text();
    assert.ok(html.includes('href="/benefits/assets/site.css"'), `${route} must link site.css`);
    assert.ok(html.includes('class="nav"'), `${route} must use .nav header`);
    assert.ok(html.includes('class="wrap'), `${route} must use .wrap container`);
    assert.ok(html.includes('class="footer"'), `${route} must use .footer`);
    assert.ok(!html.includes('class="site-header"'), `${route} must not use unstyled .site-header`);
    assert.ok(!html.includes('class="site-footer"'), `${route} must not use unstyled .site-footer`);
    assert.ok(!html.includes("#cbd5e1"), `${route} must not use low-contrast #cbd5e1 on light background`);
    assert.ok(!html.includes("#0f172a"), `${route} must not use dark #0f172a inputs on light background`);
  }

  const catalogHtml = await (await worker.fetch(req("/benefits/bonuses"), ENV)).text();
  assert.ok(catalogHtml.includes('class="agent-hero"'));
  assert.ok(catalogHtml.includes('class="filters"'));
  assert.ok(catalogHtml.includes('class="offer-grid"'));
  assert.ok(catalogHtml.includes('class="offer"'));

  const detailHtml = await (await worker.fetch(req("/benefits/bonuses/chase-world-of-hyatt-business-70k"), ENV)).text();
  assert.ok(detailHtml.includes('class="detail-head"'));
  assert.ok(detailHtml.includes('class="detail-grid"'));
  assert.ok(detailHtml.includes('class="fact-box"'));
  assert.ok(detailHtml.includes('class="apply-box"'));
  assert.ok(detailHtml.includes('class="reqs"'));
});

