import test from "node:test";
import assert from "node:assert/strict";
import { iso, makeBonus, setupDb } from "./helpers.js";

process.env.PUBLIC_URL = "https://aiagentscity.com/benefits";
const db = await setupDb([
  makeBonus({ id: "bank-1", bonus_amount_usd: 300 }),
  makeBonus({ id: "sav-1", bonus_type: "savings", bonus_amount_usd: 200, expiry_date: iso(30) }),
]);

test("browse page can filter to savings and labels the type", async () => {
  const { browsePage, detailPage } = await import("../site.js");
  const ctx = { basePath: "/benefits", publicUrl: "https://aiagentscity.com/benefits" };
  const html = browsePage(ctx, { type: "savings", state: "", min: "", dd: "", q: "", sort: "value" });
  assert.match(html, /sav-1/);
  assert.doesNotMatch(html, /bank-1/);
  assert.match(html, /<option value="savings" selected/);
  assert.match(detailPage(ctx, "sav-1")!, /Savings account bonus/);
});

test("db search honours savings", () => {
  assert.deepEqual(db.searchBonuses({ bonus_type: "savings" }).map((b) => b.id), ["sav-1"]);
});

test("agents page has per-client connect one-liners, example prompts, and discovery links", async () => {
  const { agentsPage, llmsText } = await import("../site.js");
  const ctx = { basePath: "/benefits", publicUrl: "https://aiagentscity.com/benefits" };
  const html = agentsPage(ctx);
  assert.match(html, /claude mcp add --transport http benefits-city https:\/\/aiagentscity\.com\/benefits\/mcp/);
  assert.match(html, /benefits_api_docs/);
  assert.match(html, /server\.json/);
  assert.match(html, /Try asking/i);
  assert.doesNotMatch(html, /four tools/i); // now six
  for (const frag of ["/openapi.json", "/.well-known/agent.json", "/skill.md", "/changelog", "/api/search", "/api/compare"])
    assert.ok(html.includes(frag), frag);
  const llms = llmsText(ctx);
  assert.match(llms, /benefits_examples/);
  assert.match(llms, /savings/);
  assert.match(llms, /auth\.md/);
});

test("M-e: changelog page links only offers that are currently served", async () => {
  const { changelogPage } = await import("../site.js");
  const ctx = { basePath: "/benefits", publicUrl: "https://aiagentscity.com/benefits" };
  const mk = (id: string, offer_id: string | null) => ({ id, date: "2026-09-30", type: "added" as const, offer_id, title: `T-${id}`, summary: "S" });
  const html = changelogPage(ctx, [mk("a", "bank-1"), mk("b", "long-gone-offer"), mk("c", null)]);
  assert.ok(html.includes("/bonuses/bank-1"));
  assert.ok(!html.includes("/bonuses/long-gone-offer"));
  assert.ok(html.includes("T-b")); // the entry itself still shows; only the dead link is dropped
});

test("agents page offers an embeddable badge snippet that links back to the site", async () => {
  const { agentsPage } = await import("../site.js");
  const ctx = { basePath: "/benefits", publicUrl: "https://aiagentscity.com/benefits" };
  const html = agentsPage(ctx);
  assert.ok(html.includes("/badge.svg"));
  assert.ok(html.includes("Embed the live badge"));
  assert.ok(html.includes("/api/insights"));
});

test("Morgan C1: no page, footer or llms.txt claims offers are verified/checked 'by hand'", async () => {
  const site = await import("../site.js");
  const ctx = { basePath: "/benefits", publicUrl: "https://aiagentscity.com/benefits" };
  const surfaces: [string, string][] = [
    ["landing", site.landingPage(ctx)], ["about", site.aboutPage(ctx)], ["agents", site.agentsPage(ctx)],
    ["browse", site.browsePage(ctx, { type: "", state: "", min: "", dd: "", q: "", sort: "value" })], ["llms", site.llmsText(ctx)],
  ];
  for (const [name, text] of surfaces) {
    assert.doesNotMatch(text, /by hand|hand-check/i, `${name} still claims hand verification`);
    assert.doesNotMatch(text, /Every US bank bonus/i, `${name} still claims to list every bonus`);
  }
});

test("browse page (/bonuses) is agent-native with 6-layer links, live REST/MCP query mirrors, and per-offer machine links", async () => {
  const { browsePage } = await import("../site.js");
  const publicUrl = process.env.PUBLIC_URL!;
  const ctx = { basePath: "/benefits", publicUrl };

  // Unfiltered default points JSON mirror to /api/bonuses.json
  const baseHtml = browsePage(ctx, { type: "", state: "", min: "", dd: "", q: "", sort: "value" });
  assert.match(baseHtml, /Financial Opportunity Intelligence Layer/);
  assert.match(baseHtml, /Never leave money unclaimed/);
  assert.match(baseHtml, /Agent-Native Financial Opportunity Index/);
  assert.ok(baseHtml.includes(`<link rel="alternate" type="application/json" href="${publicUrl}/api/bonuses.json"`));
  assert.ok(baseHtml.includes(`<link rel="alternate" type="text/markdown" href="${publicUrl}/llms-full.txt"`));
  for (const layerPath of [
    "/api/bonuses.json",
    "/api/eligibility/sample",
    "/api/changes",
    "/api/graph/summary",
    "/api/service-quality",
    "/.well-known/x402.json",
  ]) {
    assert.ok(baseHtml.includes(layerPath), `missing 6-layer link ${layerPath}`);
  }
  // Per-offer machine metadata & direct JSON / History / Outcomes links
  assert.match(baseHtml, /data-offer-id="bank-1"/);
  assert.match(baseHtml, /\/api\/bonuses\/bank-1/);
  assert.match(baseHtml, /\/api\/history\/bank-1/);
  assert.match(baseHtml, /\/api\/outcomes\/bank-1/);

  // Filtered query updates both REST mirror and MCP search_bonuses arguments
  const filteredHtml = browsePage(ctx, { type: "savings", state: "GA", min: "100", dd: "no", q: "", sort: "value" });
  assert.ok(
    filteredHtml.includes(
      `GET ${publicUrl}/api/search?bonus_type=savings&amp;state=GA&amp;min_bonus_amount_usd=100&amp;direct_deposit_required=false`,
    ),
  );
  assert.match(filteredHtml, /&quot;tool&quot;: &quot;search_bonuses&quot;/);
  assert.match(filteredHtml, /&quot;bonus_type&quot;: &quot;savings&quot;/);
  assert.match(filteredHtml, /&quot;state&quot;: &quot;GA&quot;/);
});
