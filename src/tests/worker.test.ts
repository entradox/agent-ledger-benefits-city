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

test("Cloudflare Worker x402: verify -> settle succeeds, invalid verify blocks settle, missing X402_PAY_TO fails closed", async () => {
  const { setWorkerFacilitatorForTest } = await import("../worker-x402.js");
  const { encodePaymentSignatureHeader } = await import("@x402/core/http");
  const validPayTo = "0x1111111111111111111111111111111111111111";
  const sigHeader = encodePaymentSignatureHeader({
    x402Version: 2,
    resource: { url: `${ORIGIN}/api/x402/delta`, description: "delta", mimeType: "application/json" },
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      amount: "50000",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      payTo: validPayTo,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2" },
    },
    payload: { authorization: { from: "0x2222222222222222222222222222222222222222", nonce: "0xabc" } },
  });

  try {
    // 1. Missing X402_PAY_TO fails closed with 503 when payment header is sent
    const noWallet = await worker.fetch(req("/api/x402/delta", { headers: { "payment-signature": sigHeader } }), {});
    assert.equal(noWallet.status, 503);
    const noWalletJson = (await noWallet.json()) as { error: { type: string } };
    assert.equal(noWalletJson.error.type, "x402_not_configured");

    // 2. Malformed payment header returns 402 without calling facilitator
    let calls = 0;
    setWorkerFacilitatorForTest({
      async verify() {
        calls++;
        return { isValid: true };
      },
      async settle() {
        calls++;
        return { success: true, transaction: "0xtx1", network: "eip155:8453" };
      },
    });
    const badHdr = await worker.fetch(
      req("/api/x402/delta", { headers: { "payment-signature": "not-valid-base64-json!!!" } }),
      { X402_PAY_TO: validPayTo },
    );
    assert.equal(badHdr.status, 402);
    assert.equal(calls, 0);

    // 3. Invalid request body on /api/x402/optimize returns 400 BEFORE calling facilitator
    const badBody = await worker.fetch(
      req("/api/x402/optimize", {
        method: "POST",
        headers: { "content-type": "application/json", "payment-signature": sigHeader },
        body: JSON.stringify({ state: "INVALID_STATE" }),
      }),
      { X402_PAY_TO: validPayTo },
    );
    assert.equal(badBody.status, 400);
    assert.equal(calls, 0);

    // 4. Facilitator verify rejection returns 402 and never calls settle
    let settleCalled = false;
    setWorkerFacilitatorForTest({
      async verify() {
        return { isValid: false, invalidReason: "insufficient_funds" };
      },
      async settle() {
        settleCalled = true;
        return { success: true, transaction: "0xshouldnotrun", network: "eip155:8453" };
      },
    });
    const rejected = await worker.fetch(
      req("/api/x402/delta", { headers: { "payment-signature": sigHeader } }),
      { X402_PAY_TO: validPayTo },
    );
    assert.equal(rejected.status, 402);
    assert.equal(settleCalled, false);
    assert.ok(rejected.headers.get("payment-response"));

    // 5. Valid verify -> settle returns 200 with payment-response + x-benefits-payment-method: x402
    setWorkerFacilitatorForTest({
      async verify() {
        return { isValid: true, payer: "0x2222222222222222222222222222222222222222" };
      },
      async settle() {
        return { success: true, transaction: "0xdeadbeef", network: "eip155:8453" };
      },
    });
    const okRes = await worker.fetch(
      req("/api/x402/delta", { headers: { "payment-signature": sigHeader } }),
      { X402_PAY_TO: validPayTo },
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("x-benefits-payment-method"), "x402");
    assert.ok(okRes.headers.get("payment-response"));

    // 6. /.well-known/x402.json reflects configured wallet & status
    const wk = await worker.fetch(req("/.well-known/x402.json"), {
      X402_PAY_TO: validPayTo,
      CDP_API_KEY_ID: "kid",
      CDP_API_KEY_SECRET: "ksec",
      X402_VERIFIED_ROUTES: "/api/x402/optimize,/api/x402/delta",
    });
    assert.equal(wk.status, 200);
    const wkj = (await wk.json()) as { status: string; payTo: string; facilitator_mode: string; verified_routes: string[] };
    assert.equal(wkj.status, "live");
    assert.equal(wkj.payTo, validPayTo);
    assert.equal(wkj.facilitator_mode, "cdp");
    assert.deepEqual(wkj.verified_routes, ["/api/x402/optimize", "/api/x402/delta"]);

    // 7. Extensionless /.well-known/x402 alias matches /.well-known/x402.json
    const wkAlias = await worker.fetch(req("/.well-known/x402"), {
      X402_PAY_TO: validPayTo,
      CDP_API_KEY_ID: "kid",
      CDP_API_KEY_SECRET: "ksec",
      X402_VERIFIED_ROUTES: "/api/x402/optimize,/api/x402/delta",
    });
    assert.equal(wkAlias.status, 200);
    const wkAliasJson = (await wkAlias.json()) as { status: string };
    assert.equal(wkAliasJson.status, "live");
  } finally {
    setWorkerFacilitatorForTest(null);
  }
});

test("Cloudflare Worker Layer 4 & Directory Readiness: D1 term snapshots, decision_id invalidation, /api/history/:id, server-card, llms-full.txt", async () => {
  const { d1RecordTermSnapshot } = await import("../worker-d1.js");
  resetWorkerMemoryForTest();

  // Directory-crawler endpoints
  const sc = await worker.fetch(req("/.well-known/mcp/server-card.json"));
  assert.equal(sc.status, 200);
  const scJson = (await sc.json()) as { tools: unknown[]; authentication: { required: boolean } };
  assert.equal(scJson.tools.length, 12);
  assert.equal(scJson.authentication.required, false);

  const llmsFull = await worker.fetch(req("/llms-full.txt"));
  assert.equal(llmsFull.status, 200);
  assert.match(await llmsFull.text(), /Active Verified Offers/);

  const cl = await worker.fetch(req("/changelog.json"));
  assert.equal(cl.status, 200);

  // Layer 4: record baseline snapshot -> run optimize_bonus_stack -> record changed snapshot -> verify decision invalidation
  const optRes = await worker.fetch(
    req("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "optimize_bonus_stack",
          arguments: { state: "GA", available_cash_usd: 15000, monthly_direct_deposit_usd: 4000 },
        },
      }),
    }),
  );
  assert.equal(optRes.status, 200);
  const optParsed = JSON.parse(
    ((await optRes.json()) as { result: { content: { text: string }[] } }).result.content[0].text,
  ) as { decision_id: string; selected_plan: { id: string; bonus_amount_usd: number }[] };
  assert.ok(optParsed.decision_id.startsWith("dec_"));
  assert.ok(optParsed.selected_plan.length >= 1);

  const targetOffer = optParsed.selected_plan[0];
  await d1RecordTermSnapshot(undefined, {
    offer_id: targetOffer.id,
    terms_hash: "hash_v1",
    bonus_amount_usd: targetOffer.bonus_amount_usd,
    status: "active",
    captured_date: "2026-12-15",
  });
  await d1RecordTermSnapshot(undefined, {
    offer_id: targetOffer.id,
    terms_hash: "hash_v2",
    bonus_amount_usd: targetOffer.bonus_amount_usd + 100,
    status: "active",
    captured_date: "2026-12-16",
  });

  // /api/history/:id shows both snapshots
  const histRes = await worker.fetch(req(`/api/history/${targetOffer.id}`));
  assert.equal(histRes.status, 200);
  const histJson = (await histRes.json()) as { snapshot_count: number };
  assert.equal(histJson.snapshot_count, 2);

  // /api/changes flags decision_invalidated = true and includes decision_id
  const chRes = await worker.fetch(req(`/api/changes?decision_id=${encodeURIComponent(optParsed.decision_id)}`));
  assert.equal(chRes.status, 200);
  const chJson = (await chRes.json()) as {
    has_material_changes: boolean;
    decision_invalidated: boolean;
    affected_decision_ids: string[];
    changes: { offer_id: string; change_type: string }[];
  };
  assert.equal(chJson.has_material_changes, true);
  assert.equal(chJson.decision_invalidated, true);
  assert.ok(chJson.affected_decision_ids.includes(optParsed.decision_id));
  assert.equal(chJson.changes[0].change_type, "bonus_amount_changed");

  // Worker AFFILIATE_URLS env secret flips sponsored=true and /go/:id 302 destination without leaking raw URL
  const partnerUrl = ["https:", "", "partner.invalid", "click?aff=123"].join("/");
  const affEnv = { AFFILIATE_URLS: JSON.stringify({ [targetOffer.id]: partnerUrl }) };
  const pubRes = await worker.fetch(req(`/api/bonuses/${targetOffer.id}`), affEnv);
  assert.equal(pubRes.status, 200);
  const pubJson = (await pubRes.json()) as { sponsored: boolean; affiliate_url?: string };
  assert.equal(pubJson.sponsored, true);
  assert.equal(pubJson.affiliate_url, undefined);

  const goRes = await worker.fetch(req(`/go/${targetOffer.id}`), affEnv);
  assert.equal(goRes.status, 302);
  assert.equal(goRes.headers.get("location"), partnerUrl);

  // Affiliate reviewer compliance pages return 200
  for (const p of ["/about", "/disclosure", "/privacy"]) {
    const r = await worker.fetch(req(p));
    assert.equal(r.status, 200);
  }
});

test("Private Agent Intent Funnel: logs all 4 stages with zero PII and zero public endpoints", async () => {
  const { getWorkerIntentEventsForTest } = await import("../worker-d1.js");
  await new Promise((r) => setTimeout(r, 20));
  resetWorkerMemoryForTest();

  const agentHeaders = {
    "user-agent": "ClaudeBot/1.0",
    "cf-connecting-ip": "203.0.113.42",
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) };

  // 1. Discovery
  await worker.fetch(req("/llms.txt", { headers: agentHeaders }), {}, ctx);
  // 2. Lookup with zero results + PII scrub check
  await worker.fetch(
    req("/api/search?query=nonexistent_crypto_bank_xyz&state=GA", { headers: agentHeaders }),
    {},
    ctx,
  );
  await worker.fetch(
    req("/api/search?query=alice@example.com", { headers: agentHeaders }),
    {},
    ctx,
  );
  // 3. Decision (x402 402 challenge)
  await worker.fetch(req("/api/x402/delta", { headers: agentHeaders }), {}, ctx);
  // 4. Loop closing (MCP submit_opportunity_candidate)
  await worker.fetch(
    req("/mcp", {
      method: "POST",
      headers: { ...agentHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "submit_opportunity_candidate",
          arguments: {
            bank_or_issuer: "Test CU",
            product_name: "Free Checking",
            bonus_type: "bank_account",
            bonus_amount_usd: 200,
            source_url: "https://testcu.invalid/bonus",
          },
        },
      }),
    }),
    {},
    ctx,
  );

  await Promise.all(pending);
  const events = getWorkerIntentEventsForTest();
  assert.equal(events.length, 5);
  assert.deepEqual(
    events.map((e) => e.stage),
    ["discovery", "lookup", "lookup", "decision", "loop_closing"],
  );
  assert.equal(events[0].agent_family, "anthropic");
  assert.ok(!events[0].session_hash.includes("203.0.113.42"), "raw IP must never be stored");
  assert.equal(events[1].result_count, 0);
  assert.match(events[1].query_summary ?? "", /nonexistent_crypto_bank_xyz/);
  assert.equal(events[2].query_summary, "q=[redacted]");
  assert.equal(events[3].payment_outcome, "challenge_402");
  assert.equal(events[4].action, "mcp:submit_opportunity_candidate");

  // Confirm ZERO public routes expose intent telemetry
  for (const p of ["/api/intent", "/api/intent-funnel", "/intent", "/admin/intent"]) {
    const r = await worker.fetch(req(p));
    assert.equal(r.status, 404, `${p} must not exist publicly`);
  }
});
