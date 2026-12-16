/**
 * Benefits City — Canonical x402 v2 Pro Agent API & Shared Eligibility Integration.
 *
 * Uses official @x402/core/http wire codecs (`encodePaymentRequiredHeader`,
 * `decodePaymentSignatureHeader`, `encodePaymentResponseHeader`, `HTTPFacilitatorClient`)
 * per x402 v2 specification (top-level `resource` object, `accepts[].amount`,
 * `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` headers).
 *
 * Pricing, resource URLs, public docs, OpenAPI, and discovery metadata all derive
 * from the single `X402_ROUTES` definition below.
 *
 * Env:
 *   X402_PAY_TO            Base USDC recipient address (0x...)
 *   X402_NETWORK           default "eip155:8453" (Base mainnet); staging uses "eip155:84532" (Base Sepolia)
 *   X402_ASSET             default Base mainnet USDC (or Base Sepolia USDC when network=eip155:84532)
 *   X402_ASSET_NAME        EIP-712 token name (default "USD Coin" on mainnet, "USDC" on Base Sepolia)
 *   X402_FACILITATOR_URL   default "https://x402.org/facilitator"
 *   X402_PAID_ENABLED      rollback switch: set "0" to disable paid routes cleanly (free tools stay online)
 *   X402_CTA_ENABLED       rollback switch: set "0" to hide paid CTA on /agents#monetization
 *   X402_VERIFIED_ROUTES   comma-separated route paths verified end-to-end on the configured network
 *   X402_DEV_BYPASS_TOKEN  optional QA-only bypass token for local integration tests (never counted as customer sales)
 */
import type { IncomingMessage } from "node:http";
import { createFacilitatorConfig } from "@coinbase/x402";
import {
  HTTPFacilitatorClient,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { changelog } from "./changelog.js";
import { listAll } from "./db.js";
import { getMaterialChangesSince } from "./history.js";
import {
  ELIGIBILITY_CONTRACT_VERSION,
  evaluateEligibility,
  type EligibilityEvaluationResult,
  type EligibilityInputRaw,
  type EligibilityOptions,
} from "./eligibility.js";
import { toPublic, type PublicBonus } from "./links.js";
import {
  classifyTrafficClass,
  hasPriorPaidDeliveryToday,
  recordFunnelEvent,
} from "./metrics.js";
import { CREDIT_PRICING_UNITS, redeemAgentCredits } from "./outcomes.js";
import { daysUntil } from "./stats.js";
import type { Bonus } from "./types.js";
import {
  computePaymentKey,
  getSettlement,
  markDelivered,
  sha256Hex,
  upsertSettlement,
  type TrafficClass,
} from "./x402-store.js";

const BASE_MAINNET = "eip155:8453";
const BASE_SEPOLIA = "eip155:84532";
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DEFAULT_FACILITATOR = "https://x402.org/facilitator";

export interface X402RouteSpec {
  path: string;
  method: "GET" | "POST";
  price_usd: string;
  amount_atomic: string; // USDC 6 decimals
  title: string;
  description: string;
  pilot_flagship?: boolean;
}

/** Single source of truth for paid routes, prices, docs, OpenAPI, and /.well-known/x402.json. */
export const X402_ROUTES: X402RouteSpec[] = [
  {
    path: "/api/x402/optimize",
    method: "POST",
    price_usd: "0.10",
    amount_atomic: "100000",
    title: "Issuer-Cited US Personal Bank & Savings Eligibility Check",
    description:
      "Deterministic, issuer-cited eligibility check for US personal checking and savings signup bonuses: evaluates state, deposit cash, qualifying payroll/direct deposit, overlapping cash holds, fees/waivers, and deadlines. Returns fits_stated_constraints, needs_information, does_not_fit, and needs_review with source URLs and verification dates.",
    pilot_flagship: true,
  },
  {
    path: "/api/x402/catalog",
    method: "GET",
    price_usd: "0.10",
    amount_atomic: "100000",
    title: "Enriched US Offer Catalog",
    description:
      "Full enriched offer catalog with computed yield-efficiency metrics (return on deposit %, bonus minus unavoidable fees, capital efficiency, churn rules, and offer history).",
  },
  {
    path: "/api/x402/delta",
    method: "GET",
    price_usd: "0.05",
    amount_atomic: "50000",
    title: "Structured Freshness & Change Delta Feed",
    description:
      "Structured change and freshness delta feed (?since=YYYY-MM-DD) for agent caches and monitoring workflows.",
  },
  {
    path: "/api/x402/verify",
    method: "POST",
    price_usd: "0.05",
    amount_atomic: "50000",
    title: "Layer 5 Requirements Verification Against Versioned Terms",
    description:
      "Evaluates privacy-minimized transaction facts against the exact historical terms in effect on account open date, distinguishing inferred qualification from issuer-confirmed payouts.",
  },
];

export function x402PaidEnabled(): boolean {
  return (process.env.X402_PAID_ENABLED ?? "1").trim() !== "0";
}

export function x402CtaEnabled(): boolean {
  return x402PaidEnabled() && (process.env.X402_CTA_ENABLED ?? "1").trim() !== "0";
}

export function x402VerifiedRoutes(): Set<string> {
  const raw = (process.env.X402_VERIFIED_ROUTES ?? "").trim();
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

const CDP_FACILITATOR_URL = "https://api.cdp.coinbase.com/platform/v2/x402";

export function x402Config() {
  const payTo = (process.env.X402_PAY_TO ?? "").trim();
  const network = ((process.env.X402_NETWORK ?? BASE_MAINNET).trim() || BASE_MAINNET) as `${string}:${string}`;
  const isSepolia = network === BASE_SEPOLIA;
  const asset =
    (process.env.X402_ASSET ?? (isSepolia ? BASE_SEPOLIA_USDC : BASE_MAINNET_USDC)).trim() ||
    (isSepolia ? BASE_SEPOLIA_USDC : BASE_MAINNET_USDC);
  const assetName =
    (process.env.X402_ASSET_NAME ?? (isSepolia ? "USDC" : "USD Coin")).trim() ||
    (isSepolia ? "USDC" : "USD Coin");
  const explicitFacilitator = (process.env.X402_FACILITATOR_URL ?? "").trim();
  const cdpKeyId = (process.env.CDP_API_KEY_ID ?? "").trim();
  const cdpKeySecret = (process.env.CDP_API_KEY_SECRET ?? "").trim();
  const hasCdpCreds = Boolean(cdpKeyId && cdpKeySecret);

  let facilitatorMode: "cdp" | "custom" | "public_testnet";
  let facilitator: string;
  if (explicitFacilitator && !/^https?:\/\/api\.cdp\.coinbase\.com\//i.test(explicitFacilitator)) {
    facilitatorMode = /^https?:\/\/x402\.org\/facilitator\/?$/i.test(explicitFacilitator) ? "public_testnet" : "custom";
    facilitator = explicitFacilitator;
  } else if (hasCdpCreds) {
    facilitatorMode = "cdp";
    facilitator = explicitFacilitator || CDP_FACILITATOR_URL;
  } else {
    facilitatorMode = "public_testnet";
    facilitator = DEFAULT_FACILITATOR;
  }

  const facilitatorMainnetMismatch = network === BASE_MAINNET && facilitatorMode === "public_testnet";
  return {
    enabled: x402PaidEnabled(),
    ctaEnabled: x402CtaEnabled(),
    configured: /^0x[0-9a-fA-F]{40}$/.test(payTo),
    payTo,
    network,
    asset,
    assetName,
    facilitator,
    facilitatorMode,
    hasCdpCreds,
    facilitatorMainnetMismatch,
  };
}

/** /.well-known/x402.json discovery manifest — derived from X402_ROUTES with transparent verification labels. */
export function x402Manifest(publicUrl: string): object {
  const base = publicUrl.replace(/\/+$/, "");
  const cfg = x402Config();
  const verified = x402VerifiedRoutes();
  const anyVerified = X402_ROUTES.some((r) => verified.has(r.path));

  let status: string;
  if (!cfg.enabled) status = "disabled";
  else if (!cfg.configured) status = "awaiting_wallet_config";
  else if (cfg.facilitatorMainnetMismatch) status = "awaiting_mainnet_facilitator";
  else if (!anyVerified) status = "configured_unverified";
  else status = "live";

  return {
    x402Version: 2,
    service: "Benefits City Pro Agent API",
    provider: "AI Agent City",
    scope: "Globally accessible API for US financial offers",
    eligibility_contract_version: ELIGIBILITY_CONTRACT_VERSION,
    status,
    paid_enabled: cfg.enabled,
    network: cfg.network,
    asset: cfg.asset,
    asset_symbol: "USDC",
    payTo: cfg.configured ? cfg.payTo : null,
    facilitator: cfg.facilitator,
    ...(cfg.facilitatorMainnetMismatch
      ? {
          facilitator_warning:
            "https://x402.org/facilitator advertises Base Sepolia (eip155:84532), not Base mainnet (eip155:8453). Configure a Base mainnet facilitator before mainnet cutover.",
        }
      : {}),
    free_tier: {
      mcp: `${base}/mcp`,
      rest_feed: `${base}/api/bonuses.json`,
      search: `${base}/api/search`,
      sample_eligibility_check: `${base}/api/eligibility/sample`,
      traffic: `${base}/api/traffic`,
      note: "Core browsing, search, comparison, REST feeds, anonymous MCP reads, and the synthetic sample eligibility check are always free.",
    },
    endpoints: X402_ROUTES.map((r) => ({
      url: `${base}${r.path}`,
      method: r.method,
      title: r.title,
      price_usd: r.price_usd,
      amount_atomic: r.amount_atomic,
      currency: "USDC",
      network: cfg.network,
      verification_status: verified.has(r.path) ? "verified" : "unverified",
      description: r.description,
    })),
  };
}

/** Build the canonical x402 v2 PaymentRequired payload & base64 PAYMENT-REQUIRED header. */
export function buildPaymentRequired(publicUrl: string, route: X402RouteSpec) {
  const base = publicUrl.replace(/\/+$/, "");
  const cfg = x402Config();
  const accepts: PaymentRequirements[] = cfg.configured
    ? [
        {
          scheme: "exact",
          network: cfg.network,
          amount: route.amount_atomic,
          asset: cfg.asset,
          payTo: cfg.payTo,
          maxTimeoutSeconds: 60,
          extra: { name: cfg.assetName, version: "2" },
        },
      ]
    : [];

  const payload: PaymentRequired = {
    x402Version: 2,
    error: cfg.configured
      ? `PAYMENT-SIGNATURE header is required ($${route.price_usd} USDC on ${cfg.network})`
      : "x402 payment wallet (X402_PAY_TO) is not configured on this deployment yet.",
    resource: {
      url: `${base}${route.path}`,
      description: route.description,
      mimeType: "application/json",
    },
    accepts,
  };

  const header = encodePaymentRequiredHeader(payload);
  return { payload, header };
}

/* ----------------------------------------------------- facilitator & settlement orchestration */

export interface FacilitatorAdapter {
  verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<SettleResponse>;
}

let customFacilitator: FacilitatorAdapter | null = null;

/** Inject a mock/staging facilitator in tests without monkey-patching global fetch. */
export function setFacilitatorForTest(adapter: FacilitatorAdapter | null): void {
  customFacilitator = adapter;
}

function getFacilitator(cfg: ReturnType<typeof x402Config>): FacilitatorAdapter {
  if (customFacilitator) return customFacilitator;
  if (cfg.facilitatorMode === "cdp") {
    const cdpCfg = createFacilitatorConfig(
      (process.env.CDP_API_KEY_ID ?? "").trim(),
      (process.env.CDP_API_KEY_SECRET ?? "").trim(),
    );
    return new HTTPFacilitatorClient(cdpCfg);
  }
  return new HTTPFacilitatorClient({ url: cfg.facilitator });
}

export function creditUnitsForRoute(route: X402RouteSpec): number {
  if (route.price_usd === "0.05") return CREDIT_PRICING_UNITS["0.05"];
  if (route.price_usd === "0.10") return CREDIT_PRICING_UNITS["0.10"];
  return Math.max(1, Math.round(Number(route.price_usd) * 200));
}

export type X402ExecutionOutcome =
  | { kind: "disabled"; status: 503; body: Record<string, unknown> }
  | { kind: "challenge"; status: 402; body: PaymentRequired; paymentRequiredHeader: string; paymentResponseHeader?: string }
  | { kind: "settlement_unknown"; status: 503; body: Record<string, unknown> }
  | {
      kind: "ok";
      status: 200;
      bodyText: string;
      paymentResponseHeader?: string;
      paymentKey?: string;
      settlementId?: string | null;
      replayed: boolean;
      trafficClass: TrafficClass;
      paymentMethod?: "x402" | "agent_credit" | "dev_bypass";
      creditUnitsSpent?: number;
      creditBalanceRemaining?: number;
    };

const inFlight = new Map<string, Promise<X402ExecutionOutcome>>();

function extractPayerAndNonce(paymentPayload: PaymentPayload): { payer: string; nonce: string } {
  const inner = (paymentPayload.payload ?? {}) as Record<string, unknown>;
  const auth = (inner.authorization ?? {}) as Record<string, unknown>;
  const payer = typeof auth.from === "string" && auth.from ? auth.from : "unknown_payer";
  const nonce =
    typeof auth.nonce === "string" && auth.nonce
      ? auth.nonce
      : sha256Hex(JSON.stringify(inner)).slice(0, 32);
  return { payer, nonce };
}

/**
 * Full x402 v2 payment-to-delivery pipeline with:
 *   - Request already validated BEFORE this function is called (so 400s never charge!)
 *   - Concurrent single-flight deduplication per payment_key
 *   - Persistent SQLite settlement & response caching for safe retry & delivery-failure recovery
 *   - Timeout / unknown-settlement reconciliation before ever attempting a second charge
 *   - Zero logging of PAYMENT-SIGNATURE or raw customer financial inputs
 */
export async function executePaidRoute(args: {
  req: IncomingMessage;
  publicUrl: string;
  route: X402RouteSpec;
  canonicalRequestBody: string;
  computeResponse: () => Record<string, unknown>;
}): Promise<X402ExecutionOutcome> {
  const cfg = x402Config();
  const trafficClass = classifyTrafficClass(args.req);

  if (!cfg.enabled) {
    return {
      kind: "disabled",
      status: 503,
      body: {
        error: {
          type: "paid_route_disabled",
          message: "Paid x402 routes are currently disabled. Free MCP tools, REST feeds, and sample eligibility check remain online.",
        },
        free_alternative: `${args.publicUrl.replace(/\/+$/, "")}/mcp`,
      },
    };
  }

  // Optional QA-only dev bypass (never counted as customer revenue)
  const bypass = (process.env.X402_DEV_BYPASS_TOKEN ?? "").trim();
  if (bypass) {
    const supplied = String(args.req.headers["x-x402-bypass"] ?? "").trim();
    if (supplied && supplied === bypass) {
      const bodyText = JSON.stringify(args.computeResponse(), null, 2);
      return {
        kind: "ok",
        status: 200,
        bodyText,
        replayed: false,
        trafficClass: "qa",
        paymentMethod: "dev_bypass",
      };
    }
  }

  // Layer 6 Flywheel: redeem earned outcome-reporting API credits via X-Benefits-Agent-Credit
  const creditFingerprint = String(args.req.headers["x-benefits-agent-credit"] ?? "").trim();
  if (creditFingerprint) {
    const unitsNeeded = creditUnitsForRoute(args.route);
    // Compute first so compute errors never deduct agent credits
    const computedText = JSON.stringify(args.computeResponse(), null, 2);
    const redemption = redeemAgentCredits(creditFingerprint, unitsNeeded);
    if (redemption.redeemed) {
      return {
        kind: "ok",
        status: 200,
        bodyText: computedText,
        replayed: false,
        trafficClass,
        paymentMethod: "agent_credit",
        creditUnitsSpent: redemption.spent_units,
        creditBalanceRemaining: redemption.remaining_units,
      };
    }
  }

  const { payload: paymentRequired, header: paymentRequiredHeader } = buildPaymentRequired(
    args.publicUrl,
    args.route,
  );

  if (!cfg.configured || paymentRequired.accepts.length === 0) {
    return {
      kind: "challenge",
      status: 402,
      body: paymentRequired,
      paymentRequiredHeader,
    };
  }

  const sigHeader = String(args.req.headers["payment-signature"] ?? args.req.headers["x-payment"] ?? "").trim();
  if (!sigHeader) {
    recordFunnelEvent(args.req, "payment_challenge_issued", { route: args.route.path, trafficClass });
    return {
      kind: "challenge",
      status: 402,
      body: paymentRequired,
      paymentRequiredHeader,
    };
  }

  let paymentPayload: PaymentPayload;
  try {
    paymentPayload = decodePaymentSignatureHeader(sigHeader);
  } catch {
    const failResp: SettleResponse = {
      success: false,
      errorReason: "invalid_payment_header",
      transaction: "",
      network: cfg.network,
    };
    return {
      kind: "challenge",
      status: 402,
      body: { ...paymentRequired, error: "Malformed PAYMENT-SIGNATURE header" },
      paymentRequiredHeader,
      paymentResponseHeader: encodePaymentResponseHeader(failResp),
    };
  }

  const { payer, nonce } = extractPayerAndNonce(paymentPayload);
  const requestHash = sha256Hex(`${args.route.method}|${args.route.path}|${args.canonicalRequestBody}`);
  const paymentKey = computePaymentKey({
    routePath: args.route.path,
    requestHash,
    payer,
    nonce,
  });

  // 1. Check persistent store for already-settled / delivered result (safe idempotent replay & interrupted-delivery recovery)
  const existing = getSettlement(paymentKey);
  if (existing && (existing.status === "settled" || existing.status === "delivered") && existing.response_body) {
    return {
      kind: "ok",
      status: 200,
      bodyText: existing.response_body,
      paymentResponseHeader: existing.payment_response ?? undefined,
      paymentKey,
      settlementId: existing.settlement_id,
      replayed: true,
      trafficClass: existing.traffic_class,
    };
  }

  // 2. Concurrent single-flight deduplication
  const running = inFlight.get(paymentKey);
  if (running) {
    const res = await running;
    return res.kind === "ok" ? { ...res, replayed: true } : res;
  }

  const runPromise = (async (): Promise<X402ExecutionOutcome> => {
    const facilitator = getFacilitator(cfg);
    const requirements = paymentRequired.accepts[0];

    // 3. Reconcile prior settlement_unknown before ever attempting another charge
    if (existing && existing.status === "settlement_unknown") {
      try {
        const recheck = await facilitator.verify(paymentPayload, requirements);
        if (!recheck.isValid) {
          // Nonce may already be consumed on-chain or authorization expired — do NOT attempt a second charge!
          return {
            kind: "settlement_unknown",
            status: 503,
            body: {
              error: {
                type: "settlement_reconciliation_required",
                code: "reconcile_required",
                message:
                  "Previous settlement attempt had an unknown outcome and authorization is no longer fresh. Refusing to double-charge; check on-chain transaction status before issuing a new payment.",
              },
              payment_key: paymentKey,
              retry_safe: false,
            },
          };
        }
        // Authorization is still valid and unused → safe to proceed to settle once below.
      } catch {
        return {
          kind: "settlement_unknown",
          status: 503,
          body: {
            error: {
              type: "settlement_unknown",
              code: "facilitator_unreachable",
              message: "Facilitator unreachable during settlement reconciliation. Refusing to double-charge; retry safely with the same PAYMENT-SIGNATURE.",
            },
            payment_key: paymentKey,
            retry_safe: true,
          },
        };
      }
    }

    // 4. Verify authorization with facilitator
    let verifyRes: VerifyResponse;
    try {
      verifyRes = await facilitator.verify(paymentPayload, requirements);
    } catch {
      return {
        kind: "settlement_unknown",
        status: 503,
        body: {
          error: {
            type: "facilitator_unavailable",
            code: "verify_failed",
            message: "Payment verification temporarily unavailable. No funds were settled; you may retry.",
          },
          retry_safe: true,
        },
      };
    }

    if (!verifyRes.isValid) {
      const failResp: SettleResponse = {
        success: false,
        errorReason: verifyRes.invalidReason ?? "invalid_payment",
        transaction: "",
        network: cfg.network,
        payer: verifyRes.payer ?? payer,
      };
      return {
        kind: "challenge",
        status: 402,
        body: { ...paymentRequired, error: `Payment verification failed: ${verifyRes.invalidReason ?? "invalid_payment"}` },
        paymentRequiredHeader,
        paymentResponseHeader: encodePaymentResponseHeader(failResp),
      };
    }

    // 5. Compute response BEFORE settling so compute errors never charge the customer
    const computedBodyText = JSON.stringify(args.computeResponse(), null, 2);

    // Record in_flight prior to calling settle
    upsertSettlement({
      payment_key: paymentKey,
      route_path: args.route.path,
      request_hash: requestHash,
      status: "in_flight",
      settlement_id: null,
      network: cfg.network,
      amount_atomic: args.route.amount_atomic,
      response_status: null,
      response_body: null,
      payment_response: null,
      traffic_class: trafficClass,
    });

    // 6. Settle payment via facilitator
    let settleRes: SettleResponse;
    try {
      settleRes = await facilitator.settle(paymentPayload, requirements);
    } catch {
      upsertSettlement({
        payment_key: paymentKey,
        route_path: args.route.path,
        request_hash: requestHash,
        status: "settlement_unknown",
        settlement_id: null,
        network: cfg.network,
        amount_atomic: args.route.amount_atomic,
        response_status: null,
        response_body: null,
        payment_response: null,
        traffic_class: trafficClass,
      });
      return {
        kind: "settlement_unknown",
        status: 503,
        body: {
          error: {
            type: "settlement_unknown",
            code: "settlement_timeout",
            message:
              "Facilitator settlement timed out or returned an unknown outcome. Retry with the same PAYMENT-SIGNATURE to reconcile without double-charging.",
          },
          payment_key: paymentKey,
          retry_safe: true,
        },
      };
    }

    const encodedSettlement = encodePaymentResponseHeader(settleRes);

    if (!settleRes.success) {
      upsertSettlement({
        payment_key: paymentKey,
        route_path: args.route.path,
        request_hash: requestHash,
        status: "failed",
        settlement_id: null,
        network: cfg.network,
        amount_atomic: args.route.amount_atomic,
        response_status: 402,
        response_body: null,
        payment_response: encodedSettlement,
        traffic_class: trafficClass,
      });
      return {
        kind: "challenge",
        status: 402,
        body: { ...paymentRequired, error: `Payment settlement failed: ${settleRes.errorReason ?? "settlement_failed"}` },
        paymentRequiredHeader,
        paymentResponseHeader: encodedSettlement,
      };
    }

    // 7. Persist confirmed settlement + response JSON BEFORE delivering to socket
    const settlementId = settleRes.transaction || `settled:${paymentKey.slice(0, 16)}`;
    upsertSettlement({
      payment_key: paymentKey,
      route_path: args.route.path,
      request_hash: requestHash,
      status: "settled",
      settlement_id: settlementId,
      network: settleRes.network || cfg.network,
      amount_atomic: args.route.amount_atomic,
      response_status: 200,
      response_body: computedBodyText,
      payment_response: encodedSettlement,
      traffic_class: trafficClass,
    });

    recordFunnelEvent(args.req, "payment_settled", {
      route: args.route.path,
      settlementId,
      trafficClass,
    });

    if (hasPriorPaidDeliveryToday(args.req, settlementId)) {
      recordFunnelEvent(args.req, "repeat_paid_delivery", {
        route: args.route.path,
        settlementId,
        trafficClass,
      });
    }

    return {
      kind: "ok",
      status: 200,
      bodyText: computedBodyText,
      paymentResponseHeader: encodedSettlement,
      paymentKey,
      settlementId,
      replayed: false,
      trafficClass,
    };
  })();

  inFlight.set(paymentKey, runPromise);
  try {
    return await runPromise;
  } finally {
    inFlight.delete(paymentKey);
  }
}

export function confirmPaidDelivery(
  req: IncomingMessage,
  paymentKey: string | undefined,
  routePath: string,
  settlementId: string | null | undefined,
  trafficClass: TrafficClass,
  replayed: boolean,
): void {
  if (paymentKey) markDelivered(paymentKey);
  if (!replayed) {
    recordFunnelEvent(req, "result_delivered", {
      route: routePath,
      settlementId: settlementId ?? null,
      trafficClass,
    });
  }
}

/* ----------------------------------------------------- enriched catalog */

export interface EnrichedBonus extends PublicBonus {
  analytics: {
    is_business: boolean;
    days_remaining: number | null;
    bonus_minus_unavoidable_fees_usd: number;
    net_first_year_value_usd: number;
    return_on_deposit_pct: number | null;
    capital_efficiency: "high" | "medium" | "low" | "spend_based";
    verification_tier: "issuer_confirmed" | "secondary_source" | "unverified";
  };
}

export function enrichBonus(b: Bonus): EnrichedBonus {
  const pub = toPublic(b);
  const fee = b.annual_fee_usd ?? 0;
  const net = Math.max(0, b.bonus_amount_usd - fee);
  const dep = b.min_deposit_usd && b.min_deposit_usd > 0 ? b.min_deposit_usd : null;
  const rod = dep ? Math.round((net / dep) * 10000) / 100 : null;
  let eff: "high" | "medium" | "low" | "spend_based" = "spend_based";
  if (b.bonus_type !== "credit_card") {
    if (rod == null || rod >= 5) eff = "high";
    else if (rod >= 1.5) eff = "medium";
    else eff = "low";
  }
  const verification_tier =
    b.verification?.method === "issuer_page"
      ? "issuer_confirmed"
      : b.verification?.method === "aggregator_consensus"
        ? "secondary_source"
        : "unverified";
  return {
    ...pub,
    analytics: {
      is_business: /\bbusiness\b/i.test(b.product_name),
      days_remaining: daysUntil(b.expiry_date),
      bonus_minus_unavoidable_fees_usd: net,
      net_first_year_value_usd: net,
      return_on_deposit_pct: rod,
      capital_efficiency: eff,
      verification_tier,
    },
  };
}

export function enrichedCatalog() {
  const offers = listAll()
    .filter((b) => b.status !== "expired")
    .map(enrichBonus)
    .sort((a, b) => b.analytics.bonus_minus_unavoidable_fees_usd - a.analytics.bonus_minus_unavoidable_fees_usd || a.id.localeCompare(b.id));
  return {
    generated_at: new Date().toISOString(),
    count: offers.length,
    total_bonus_minus_unavoidable_fees_usd: offers.reduce((s, o) => s + o.analytics.bonus_minus_unavoidable_fees_usd, 0),
    total_net_first_year_usd: offers.reduce((s, o) => s + o.analytics.net_first_year_value_usd, 0),
    offers,
    disclaimer:
      "Information only, not financial advice. Bonus minus unavoidable annual fee excludes taxes, conditional monthly fees, and foregone interest. Confirm current terms with each issuer before applying.",
  };
}

/* ----------------------------------------------------- shared planner wrapper */

export type OptimizeInput = EligibilityInputRaw;
export type OptimizeResult = EligibilityEvaluationResult;

/** Shared deterministic eligibility & ranked planner used by both MCP preview and paid /api/x402/optimize. */
export function optimizeBonusStack(raw: OptimizeInput, options: EligibilityOptions = {}): OptimizeResult {
  return evaluateEligibility(raw, { defaultScope: "personal_bank_savings", ...options });
}

/* ----------------------------------------------------- delta feed */

export function catalogDelta(since?: string, afterSnapshotId?: number, decisionId?: string) {
  const cutoff = since && /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : null;
  const all = listAll().filter((b) => b.status !== "expired");
  const updated = cutoff
    ? all.filter((b) => (b.last_verified_date ?? "") >= cutoff)
    : all.slice(0, 25);
  const changes = cutoff
    ? changelog().filter((c) => c.date >= cutoff)
    : changelog().slice(0, 20);
  const material = getMaterialChangesSince({
    sinceDate: cutoff ?? undefined,
    afterSnapshotId,
    decisionId,
  });
  return {
    generated_at: new Date().toISOString(),
    since: cutoff,
    version_cursor: material.cursor,
    has_material_changes: material.has_material_changes,
    material_changes_count: material.change_count,
    affected_decision_ids: material.affected_decision_ids,
    ...(decisionId ? { decision_id: decisionId, decision_invalidated: material.decision_invalidated } : {}),
    material_changes: material.changes,
    updated_offers_count: updated.length,
    updated_offers: updated.map(toPublic),
    changelog_entries: changes,
  };
}
