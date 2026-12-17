import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { resetWorkerMemoryForTest } from "../worker-d1.js";

const ORIGIN = ["https:", "", "worker.test"].join("/");
const req = (path: string, init?: RequestInit) => new Request(`${ORIGIN}${path}`, init);

test("Cloudflare Worker: /healthz, /api/bonuses.json, /api/search, /api/eligibility/sample, and /bonuses HTML", async () => {
  resetWorkerMemoryForTest();
  const h = await worker.fetch(req("/benefits/healthz"), { BASE_PATH: "/benefits" });
  assert.equal(h.status, 200);
  const hj = (await h.json()) as { status: string; runtime: string; offers: number };
  assert.equal(hj.status, "ok");
  assert.equal(hj.runtime, "cloudflare-workers-free");
  assert.ok(hj.offers >= 100);

  const feed = await worker.fetch(req("/benefits/api/bonuses.json"), { BASE_PATH: "/benefits" });
  assert.equal(feed.status, 200);
  const offers = (await feed.json()) as { id: string }[];
  assert.equal(offers.length, hj.offers);

  const sample = await worker.fetch(req("/benefits/api/eligibility/sample"), { BASE_PATH: "/benefits" });
  assert.equal(sample.status, 200);
  const sj = (await sample.json()) as { sample: boolean };
  assert.equal(sj.sample, true);

  const html = await worker.fetch(req("/benefits/bonuses"), { BASE_PATH: "/benefits" });
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Agent-Native Financial Opportunity Registry/);
});

test("Cloudflare Worker: stateless MCP JSON-RPC initialize, tools/list, and tools/call", async () => {
  const initRes = await worker.fetch(
    req("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }),
  );
  assert.equal(initRes.status, 200);
  const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
  assert.equal(initJson.result.serverInfo.name, "benefits-city");

  const listRes = await worker.fetch(
    req("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }),
  );
  const listJson = (await listRes.json()) as { result: { tools: { name: string }[] } };
  assert.equal(listJson.result.tools.length, 12);

  const callRes = await worker.fetch(
    req("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "search_bonuses", arguments: { bonus_type: "bank_account", limit: 3 } },
      }),
    }),
  );
  const callJson = (await callRes.json()) as { result: { content: { text: string }[] } };
  const parsed = JSON.parse(callJson.result.content[0].text) as unknown[];
  assert.equal(parsed.length, 3);
});

test("Cloudflare Worker: universal candidate queue + Layer 6 outcome credit redemption on /api/x402/delta", async () => {
  resetWorkerMemoryForTest();
  const candUrl = ["https:", "", "localcu.invalid", "bonus"].join("/");
  const cRes = await worker.fetch(
    req("/api/candidates", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bank_or_issuer: "Local Credit Union",
        product_name: "Rewards Checking",
        bonus_type: "bank_account",
        bonus_amount_usd: 250,
        source_url: candUrl,
        states_available: ["GA"],
      }),
    }),
  );
  assert.equal(cRes.status, 201);
  const cJson = (await cRes.json()) as { status: string; auto_publish_allowed: boolean };
  assert.equal(cJson.status, "queued_for_verification");
  assert.equal(cJson.auto_publish_allowed, false);

  // Unpaid /api/x402/delta returns 402 with PAYMENT-REQUIRED header
  const unpaid = await worker.fetch(req("/api/x402/delta"));
  assert.equal(unpaid.status, 402);
  assert.ok(unpaid.headers.get("payment-required"));

  // Earn 10 credit units via 2 issuer_notice_excerpt outcomes on two live offers
  const feed = (await (await worker.fetch(req("/api/bonuses.json"))).json()) as { id: string }[];
  const fp = "cf-worker-agent-fp-001";
  for (const id of [feed[0].id, feed[1].id]) {
    const oRes = await worker.fetch(
      req("/api/outcomes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          offer_id: id,
          outcome_type: "bonus_received",
          days_to_payout: 20,
          evidence_tier: "issuer_notice_excerpt",
          agent_fingerprint: fp,
        }),
      }),
    );
    assert.equal(oRes.status, 201);
  }

  const balRes = await worker.fetch(req("/api/credits/balance", { headers: { "x-benefits-agent-credit": fp } }));
  const balJson = (await balRes.json()) as { available_units: number };
  assert.equal(balJson.available_units, 10);

  // Redeem 10 credits on /api/x402/delta -> 200 OK
  const paid = await worker.fetch(req("/api/x402/delta", { headers: { "x-benefits-agent-credit": fp } }));
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get("x-benefits-payment-method"), "agent_credit");
  assert.equal(paid.headers.get("x-benefits-credit-spent"), "10");
  assert.equal(paid.headers.get("x-benefits-credit-remaining"), "0");
});
