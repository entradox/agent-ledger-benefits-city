import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bc-x402-e2e-"));
process.env.X402_PAY_TO = "0x363c520492EDbA89057bCe696B74263B3295a72A";
process.env.X402_NETWORK = "eip155:84532"; // Base Sepolia staging network
process.env.X402_DB_PATH = path.join(tmpDir, "x402.sqlite");
process.env.METRICS_ENABLED = "1";
process.env.METRICS_DB_PATH = path.join(tmpDir, "metrics.sqlite");
process.env.X402_ALLOW_TEST_FAULTS = "1";
process.env.X402_PAID_ENABLED = "1";
process.env.X402_CTA_ENABLED = "1";
delete process.env.PUBLIC_URL;

const { createAppServer } = await import("../web-server.js");
const { setFacilitatorForTest } = await import("../x402.js");
const { closeX402Store } = await import("../x402-store.js");
const { closeMetrics, initMetrics, paidFunnelSummary } = await import("../metrics.js");

initMetrics();
const server = createAppServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;
const BASE = `http://localhost:${port}`;

// Deterministic test-only private key (never funded, never used on mainnet)
const testAccount = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

let verifyCalls = 0;
let settleCalls = 0;
let settleDelayMs = 0;
let failSettleWithTimeout = false;
let verifyInvalidOnRecheck = false;
let txSeq = 0;
const usedNonces = new Set<string>();

function resetFacilitatorCounters() {
  verifyCalls = 0;
  settleCalls = 0;
  settleDelayMs = 0;
  failSettleWithTimeout = false;
  verifyInvalidOnRecheck = false;
}

setFacilitatorForTest({
  async verify(paymentPayload: PaymentPayload, reqs: PaymentRequirements): Promise<VerifyResponse> {
    verifyCalls++;
    const auth = ((paymentPayload.payload as Record<string, unknown>)?.authorization ?? {}) as Record<string, unknown>;
    const nonce = String(auth.nonce ?? "");
    if (verifyInvalidOnRecheck) {
      return { isValid: false, invalidReason: "nonce_already_consumed", payer: String(auth.from ?? testAccount.address) };
    }
    if (nonce && usedNonces.has(nonce)) {
      return { isValid: false, invalidReason: "nonce_already_used", payer: String(auth.from ?? testAccount.address) };
    }
    assert.equal(reqs.network, "eip155:84532");
    assert.equal(reqs.payTo.toLowerCase(), process.env.X402_PAY_TO!.toLowerCase());
    return { isValid: true, payer: String(auth.from ?? testAccount.address) };
  },
  async settle(paymentPayload: PaymentPayload, reqs: PaymentRequirements): Promise<SettleResponse> {
    settleCalls++;
    if (settleDelayMs > 0) await new Promise((r) => setTimeout(r, settleDelayMs));
    if (failSettleWithTimeout) {
      throw new Error("facilitator_settlement_timeout");
    }
    const auth = ((paymentPayload.payload as Record<string, unknown>)?.authorization ?? {}) as Record<string, unknown>;
    const nonce = String(auth.nonce ?? "");
    if (nonce) usedNonces.add(nonce);
    txSeq++;
    const txHash = `0x${String(txSeq).padStart(64, "a")}`;
    return {
      success: true,
      transaction: txHash,
      network: reqs.network,
      payer: String(auth.from ?? testAccount.address),
    };
  },
});

function makeStockClientFetch() {
  const client = new x402Client().register("eip155:84532", new ExactEvmScheme(testAccount));
  return wrapFetchWithPayment(fetch, client);
}

test.after(async () => {
  setFacilitatorForTest(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeX402Store();
  closeMetrics();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("1. Validation runs BEFORE charging: malformed or negative input returns 400 with 0 facilitator calls", async () => {
  resetFacilitatorCounters();
  const res = await fetch(`${BASE}/api/x402/optimize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state: "GA", available_cash_usd: -500 }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as Record<string, any>;
  assert.equal(body.error.type, "invalid_param");
  assert.equal(verifyCalls, 0);
  assert.equal(settleCalls, 0);
});

test("2. Unmodified stock x402 v2 client completes payment-to-delivery on optimize, catalog, and delta", async () => {
  resetFacilitatorCounters();
  const fetchPaid = makeStockClientFetch();

  const optRes = await fetchPaid(`${BASE}/api/x402/optimize`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-traffic-class": "qa" },
    body: JSON.stringify({
      state: "GA",
      available_cash_usd: 5000,
      has_direct_deposit: true,
      monthly_direct_deposit_usd: 2500,
      has_business: false,
    }),
  });
  assert.equal(optRes.status, 200);
  const optReceiptHdr = optRes.headers.get("payment-response");
  assert.ok(optReceiptHdr, "expected PAYMENT-RESPONSE header");
  const optReceipt = decodePaymentResponseHeader(optReceiptHdr!);
  assert.equal(optReceipt.success, true);
  assert.equal(optReceipt.network, "eip155:84532");
  assert.ok(optReceipt.transaction.startsWith("0x"));
  const optJson = (await optRes.json()) as Record<string, any>;
  assert.ok(optJson.contract_version);
  assert.ok(Array.isArray(optJson.fits_stated_constraints));
  assert.ok(Array.isArray(optJson.does_not_fit));

  const catRes = await fetchPaid(`${BASE}/api/x402/catalog`, {
    headers: { "x-traffic-class": "qa" },
  });
  assert.equal(catRes.status, 200);
  assert.ok(catRes.headers.get("payment-response"));
  const catJson = (await catRes.json()) as Record<string, any>;
  assert.ok(catJson.count > 0);

  const deltaRes = await fetchPaid(`${BASE}/api/x402/delta?since=2026-12-01`, {
    headers: { "x-traffic-class": "qa" },
  });
  assert.equal(deltaRes.status, 200);
  assert.ok(deltaRes.headers.get("payment-response"));
  const deltaJson = (await deltaRes.json()) as Record<string, any>;
  assert.equal(deltaJson.since, "2026-12-01");
  assert.equal(settleCalls, 3);
});

test("3. Same-request retry replay & concurrent duplicate single-flight never double-charge", async () => {
  resetFacilitatorCounters();
  let capturedSig = "";
  const capturingFetch: typeof fetch = async (input, init) => {
    const sig =
      (input instanceof Request ? input.headers.get("payment-signature") : null) ??
      new Headers(init?.headers).get("payment-signature");
    if (sig) capturedSig = sig;
    return fetch(input, init);
  };
  const client = new x402Client().register("eip155:84532", new ExactEvmScheme(testAccount));
  const wrapped = wrapFetchWithPayment(capturingFetch, client);
  const reqBody = JSON.stringify({ state: "TX", available_cash_usd: 3000, has_direct_deposit: false, has_business: false });

  const r1 = await wrapped(`${BASE}/api/x402/optimize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: reqBody,
  });
  assert.equal(r1.status, 200);
  assert.ok(capturedSig, "expected stock client to generate PAYMENT-SIGNATURE");
  assert.equal(settleCalls, 1);

  const r2 = await fetch(`${BASE}/api/x402/optimize`, {
    method: "POST",
    headers: { "content-type": "application/json", "payment-signature": capturedSig },
    body: reqBody,
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get("x-idempotent-replay"), "true");
  assert.equal(settleCalls, 1, "replay must NEVER call settle a second time");

  resetFacilitatorCounters();
  settleDelayMs = 60;
  const challengeRes = await fetch(`${BASE}/api/x402/catalog`);
  assert.equal(challengeRes.status, 402);
  const prHdr = challengeRes.headers.get("payment-required")!;
  const payload = await client.createPaymentPayload(
    JSON.parse(Buffer.from(prHdr, "base64").toString("utf8")),
  );
  const freshSig = Buffer.from(JSON.stringify(payload)).toString("base64");

  const [c1, c2, c3] = await Promise.all([
    fetch(`${BASE}/api/x402/catalog`, { headers: { "payment-signature": freshSig } }),
    fetch(`${BASE}/api/x402/catalog`, { headers: { "payment-signature": freshSig } }),
    fetch(`${BASE}/api/x402/catalog`, { headers: { "payment-signature": freshSig } }),
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);
  assert.equal(c3.status, 200);
  assert.equal(settleCalls, 1, "3 concurrent identical requests must settle strictly once");
});

test("4. Settlement timeout reconciles safely without double-charging", async () => {
  resetFacilitatorCounters();
  failSettleWithTimeout = true;
  const client = new x402Client().register("eip155:84532", new ExactEvmScheme(testAccount));
  const challengeRes = await fetch(`${BASE}/api/x402/delta?since=2026-12-10`);
  assert.equal(challengeRes.status, 402);
  const pr = JSON.parse(Buffer.from(challengeRes.headers.get("payment-required")!, "base64").toString("utf8"));
  const freshSig = Buffer.from(JSON.stringify(await client.createPaymentPayload(pr))).toString("base64");

  const t1 = await fetch(`${BASE}/api/x402/delta?since=2026-12-10`, {
    headers: { "payment-signature": freshSig },
  });
  assert.equal(t1.status, 503);
  const b1 = (await t1.json()) as Record<string, any>;
  assert.equal(b1.error.type, "settlement_unknown");
  assert.equal(settleCalls, 1);

  failSettleWithTimeout = false;
  verifyInvalidOnRecheck = true;
  const t2 = await fetch(`${BASE}/api/x402/delta?since=2026-12-10`, {
    headers: { "payment-signature": freshSig },
  });
  assert.equal(t2.status, 503);
  const b2 = (await t2.json()) as Record<string, any>;
  assert.equal(b2.error.type, "settlement_reconciliation_required");
  assert.equal(settleCalls, 1, "must not attempt a second settle when nonce may have been consumed");
});

test("5. Confirmed payment with interrupted delivery recovers on retry without a second charge", async () => {
  resetFacilitatorCounters();
  const client = new x402Client().register("eip155:84532", new ExactEvmScheme(testAccount));
  const challengeRes = await fetch(`${BASE}/api/x402/catalog`);
  const pr = JSON.parse(Buffer.from(challengeRes.headers.get("payment-required")!, "base64").toString("utf8"));
  const freshSig = Buffer.from(JSON.stringify(await client.createPaymentPayload(pr))).toString("base64");

  await assert.rejects(
    fetch(`${BASE}/api/x402/catalog`, {
      headers: { "payment-signature": freshSig, "x-test-fail-delivery": "1" },
    }),
  );
  assert.equal(settleCalls, 1);

  const recovered = await fetch(`${BASE}/api/x402/catalog`, {
    headers: { "payment-signature": freshSig },
  });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("x-idempotent-replay"), "true");
  assert.ok(recovered.headers.get("payment-response"));
  assert.equal(settleCalls, 1, "delivery recovery must NOT double-charge");
});

test("6. Free paths never request payment; rollback switch disables paid routes without affecting free tools", async () => {
  const free1 = await fetch(`${BASE}/api/bonuses.json`);
  const free2 = await fetch(`${BASE}/api/eligibility/sample`);
  const free3 = await fetch(`${BASE}/api/coverage`);
  const free4 = await fetch(`${BASE}/.well-known/ard.json`);
  assert.equal(free1.status, 200);
  assert.equal(free2.status, 200);
  assert.equal(free3.status, 200);
  assert.equal(free4.status, 200);

  process.env.X402_PAID_ENABLED = "0";
  const disabledPaid = await fetch(`${BASE}/api/x402/catalog`);
  assert.equal(disabledPaid.status, 503);
  const stillFree = await fetch(`${BASE}/api/eligibility/sample`);
  assert.equal(stillFree.status, 200);
  const agentsDisabled = await (await fetch(`${BASE}/agents`)).text();
  assert.ok(agentsDisabled.includes("Paid x402 endpoints are currently paused"));
  process.env.X402_PAID_ENABLED = "1";
});

test("7. Privacy-preserving funnel dedupes settlements and separates customer vs QA traffic", () => {
  const summary = paidFunnelSummary(14);
  assert.ok(summary.customer.sample_completed >= 1);
  assert.ok(summary.qa.payment_settled >= 1);
  assert.ok(summary.customer.payment_settled >= 1);
});
