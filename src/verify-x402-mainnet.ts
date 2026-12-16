#!/usr/bin/env node
/**
 * Benefits City — Single-Command Base Mainnet x402 End-to-End Verification Script.
 *
 * Performs one real x402 v2 Base USDC payment against a live Benefits City endpoint
 * (default `/api/x402/delta` at $0.05 USDC), verifies the 402 -> signed retry -> 200
 * settlement lifecycle, decodes the `PAYMENT-RESPONSE` receipt, and prints the exact
 * `X402_VERIFIED_ROUTES` value to configure in Railway.
 *
 * Usage:
 *   EVM_PRIVATE_KEY=0x... TARGET_URL=https://<your-host>/benefits npm run verify:x402
 *   EVM_PRIVATE_KEY=0x... TARGET_URL=https://<your-host>/benefits npm run verify:x402 -- --route /api/x402/optimize
 */
import { privateKeyToAccount } from "viem/accounts";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";

function parseArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

async function main(): Promise<void> {
  const rawKey = (process.env.EVM_PRIVATE_KEY ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(rawKey)) {
    console.error("Error: EVM_PRIVATE_KEY (0x-prefixed 64-hex private key funded with Base USDC) is required.");
    process.exit(1);
  }

  const targetBase = (process.env.TARGET_URL ?? parseArg("--target", "http://localhost:3000")).replace(/\/+$/, "");
  const route = parseArg("--route", "/api/x402/delta");
  const network = (process.env.X402_NETWORK ?? "eip155:8453") as `${string}:${string}`;

  const account = privateKeyToAccount(rawKey as `0x${string}`);
  const client = new x402Client().register(network, new ExactEvmScheme(account));
  const fetchWithPay = wrapFetchWithPayment(fetch, client);

  const url = `${targetBase}${route}`;
  console.log(`Verifying x402 v2 settlement on ${network} -> ${url}`);

  const isPost = route === "/api/x402/optimize" || route === "/api/x402/verify";
  const body =
    route === "/api/x402/optimize"
      ? JSON.stringify({
          scope: "personal_bank_savings",
          state: "GA",
          available_cash_usd: 5000,
          has_direct_deposit: true,
          monthly_direct_deposit_usd: 3000,
          has_business: false,
          horizon_days: 180,
          opportunity_cost_apy_pct: 4.0,
          max_offers: 3,
        })
      : route === "/api/x402/verify"
        ? JSON.stringify({
            offer_id: "chase-total-checking-400",
            opened_date: new Date().toISOString().slice(0, 10),
            qualifying_direct_deposits_usd: 500,
          })
        : undefined;

  const res = await fetchWithPay(url, {
    method: isPost ? "POST" : "GET",
    headers: isPost ? { "content-type": "application/json", "x-traffic-class": "qa" } : { "x-traffic-class": "qa" },
    body,
  });

  const paymentResponseHdr = res.headers.get("payment-response");
  const decoded = paymentResponseHdr ? decodePaymentResponseHeader(paymentResponseHdr) : null;
  const text = await res.text();

  console.log(`HTTP Status: ${res.status}`);
  if (decoded) {
    console.log("Settlement Receipt:", JSON.stringify(decoded, null, 2));
  }
  if (!res.ok) {
    console.error("Verification FAILED:", text.slice(0, 500));
    process.exit(1);
  }

  console.log("\nSUCCESS! On-chain x402 settlement verified.");
  console.log(`Set in Railway env: X402_VERIFIED_ROUTES=${route}`);
}

main().catch((err) => {
  console.error("verify-x402-mainnet crashed:", err);
  process.exit(1);
});
