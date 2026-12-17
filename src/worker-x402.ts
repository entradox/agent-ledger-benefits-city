/**
 * Benefits City — Cloudflare Workers x402 v2 Facilitator Verification & Settlement.
 *
 * Uses official @x402/core/http codecs & HTTPFacilitatorClient + @coinbase/x402
 * CDP facilitator config (compatible with Cloudflare Workers `nodejs_compat`).
 */
import { createFacilitatorConfig } from "@coinbase/x402";
import {
  HTTPFacilitatorClient,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";

const BASE_MAINNET = "eip155:8453";
const BASE_SEPOLIA = "eip155:84532";
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

export interface WorkerX402Env {
  X402_NETWORK?: string;
  X402_PAY_TO?: string;
  X402_ASSET?: string;
  X402_ASSET_NAME?: string;
  X402_FACILITATOR_URL?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  X402_VERIFIED_ROUTES?: string;
  X402_PAID_ENABLED?: string;
  X402_ENABLED?: string;
}

export interface WorkerFacilitatorAdapter {
  verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<SettleResponse>;
}

let testFacilitator: WorkerFacilitatorAdapter | null = null;

/** Inject a mock facilitator in unit tests (never used in production). */
export function setWorkerFacilitatorForTest(adapter: WorkerFacilitatorAdapter | null): void {
  testFacilitator = adapter;
}

export function resolveWorkerX402Config(env: WorkerX402Env) {
  const paidFlag = (env.X402_PAID_ENABLED ?? env.X402_ENABLED ?? "1").trim();
  const enabled = paidFlag !== "0";
  const payTo = (env.X402_PAY_TO ?? "").trim();
  const configured = /^0x[0-9a-fA-F]{40}$/.test(payTo);
  const network = ((env.X402_NETWORK ?? BASE_MAINNET).trim() || BASE_MAINNET) as `${string}:${string}`;
  const isSepolia = network === BASE_SEPOLIA;
  const asset =
    (env.X402_ASSET ?? (isSepolia ? BASE_SEPOLIA_USDC : BASE_MAINNET_USDC)).trim() ||
    (isSepolia ? BASE_SEPOLIA_USDC : BASE_MAINNET_USDC);
  const assetName =
    (env.X402_ASSET_NAME ?? (isSepolia ? "USDC" : "USD Coin")).trim() ||
    (isSepolia ? "USDC" : "USD Coin");

  const explicitFacilitator = (env.X402_FACILITATOR_URL ?? "").trim();
  const cdpKeyId = (env.CDP_API_KEY_ID ?? "").trim();
  const cdpKeySecret = (env.CDP_API_KEY_SECRET ?? "").trim();
  const hasCdpCreds = Boolean(cdpKeyId && cdpKeySecret);

  let facilitatorMode: "cdp" | "custom" | "public_testnet";
  let facilitator: string;
  if (explicitFacilitator && !/api\.cdp\.coinbase\.com/i.test(explicitFacilitator)) {
    facilitatorMode = /x402\.org\/facilitator\/?$/i.test(explicitFacilitator)
      ? "public_testnet"
      : "custom";
    facilitator = explicitFacilitator;
  } else if (hasCdpCreds) {
    facilitatorMode = "cdp";
    facilitator = explicitFacilitator || (createFacilitatorConfig(cdpKeyId, cdpKeySecret).url ?? "");
  } else {
    facilitatorMode = "public_testnet";
    facilitator = new HTTPFacilitatorClient().url;
  }

  const facilitatorMainnetMismatch = network === BASE_MAINNET && facilitatorMode === "public_testnet";
  const verifiedRoutes = (env.X402_VERIFIED_ROUTES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let status: string;
  if (!enabled) status = "disabled";
  else if (!configured) status = "awaiting_wallet_config";
  else if (facilitatorMainnetMismatch) status = "awaiting_mainnet_facilitator";
  else if (verifiedRoutes.length === 0) status = "configured_unverified";
  else status = "live";

  return {
    enabled,
    configured,
    payTo,
    network,
    asset,
    assetName,
    facilitator,
    facilitatorMode,
    hasCdpCreds,
    cdpKeyId,
    cdpKeySecret,
    facilitatorMainnetMismatch,
    verifiedRoutes,
    status,
  };
}

function createWorkerFacilitator(cfg: ReturnType<typeof resolveWorkerX402Config>): WorkerFacilitatorAdapter {
  if (testFacilitator) return testFacilitator;
  if (cfg.facilitatorMode === "cdp") {
    const cdpCfg = createFacilitatorConfig(cfg.cdpKeyId, cfg.cdpKeySecret);
    return new HTTPFacilitatorClient(cdpCfg);
  }
  return new HTTPFacilitatorClient({ url: cfg.facilitator });
}

export function buildWorkerPaymentRequired(args: {
  publicUrl: string;
  routePath: string;
  description: string;
  priceUsd: string;
  creditUnits: number;
  cfg: ReturnType<typeof resolveWorkerX402Config>;
}) {
  const { publicUrl, routePath, description, priceUsd, creditUnits, cfg } = args;
  const atomic = Math.round(Number(priceUsd) * 1_000_000).toString();
  const accepts: PaymentRequirements[] = cfg.configured
    ? [
        {
          scheme: "exact",
          network: cfg.network,
          amount: atomic,
          asset: cfg.asset,
          payTo: cfg.payTo,
          maxTimeoutSeconds: 60,
          extra: { name: cfg.assetName, version: "2" },
        },
      ]
    : [];

  const payload: PaymentRequired & {
    alternative_payment: { header: string; units_required: number; earn_via: string };
  } = {
    x402Version: 2,
    error: cfg.configured
      ? `PAYMENT-SIGNATURE header is required ($${priceUsd} USDC on ${cfg.network})`
      : "x402 payment wallet (X402_PAY_TO) is not configured on this deployment yet.",
    resource: {
      url: `${publicUrl}${routePath}`,
      description,
      mimeType: "application/json",
    },
    accepts,
    alternative_payment: {
      header: "X-Benefits-Agent-Credit",
      units_required: creditUnits,
      earn_via: `POST ${publicUrl}/api/outcomes`,
    },
  };

  const encoded = encodePaymentRequiredHeader(payload);
  return { payload, encoded };
}

export type WorkerX402Result =
  | { kind: "disabled"; status: 503; body: Record<string, unknown> }
  | { kind: "not_configured"; status: 503; body: Record<string, unknown> }
  | {
      kind: "challenge";
      status: 402;
      body: Record<string, unknown>;
      paymentRequiredHeader: string;
      paymentResponseHeader?: string;
    }
  | { kind: "settlement_unknown"; status: 503; body: Record<string, unknown> }
  | {
      kind: "ok";
      status: 200;
      data: Record<string, unknown>;
      paymentResponseHeader: string;
      transaction: string;
    };

/**
 * Full x402 v2 verify -> compute -> settle flow for Cloudflare Workers.
 * Caller MUST validate request input before invoking this function so 400s never charge.
 */
export async function executeWorkerX402(args: {
  request: Request;
  env: WorkerX402Env;
  publicUrl: string;
  routePath: string;
  description: string;
  priceUsd: string;
  creditUnits: number;
  compute: () => Promise<Record<string, unknown>>;
}): Promise<WorkerX402Result> {
  const cfg = resolveWorkerX402Config(args.env);

  if (!cfg.enabled) {
    return {
      kind: "disabled",
      status: 503,
      body: {
        error: {
          type: "paid_route_disabled",
          message:
            "Paid x402 routes are currently disabled. Free MCP tools, REST feeds, and sample eligibility check remain online.",
        },
        free_alternative: `${args.publicUrl}/mcp`,
      },
    };
  }

  const sigHeader = (
    args.request.headers.get("payment-signature") ??
    args.request.headers.get("x-payment") ??
    ""
  ).trim();

  const { payload: paymentRequired, encoded: paymentRequiredHeader } = buildWorkerPaymentRequired({
    publicUrl: args.publicUrl,
    routePath: args.routePath,
    description: args.description,
    priceUsd: args.priceUsd,
    creditUnits: args.creditUnits,
    cfg,
  });

  if (!sigHeader) {
    return {
      kind: "challenge",
      status: 402,
      body: paymentRequired as unknown as Record<string, unknown>,
      paymentRequiredHeader,
    };
  }

  // Payment header supplied, but wallet is not configured -> fail closed (never settle to zero address)
  if (!cfg.configured || paymentRequired.accepts.length === 0) {
    return {
      kind: "not_configured",
      status: 503,
      body: {
        error: {
          type: "x402_not_configured",
          code: "missing_pay_to",
          message:
            "x402 payment wallet (X402_PAY_TO) is not configured on this Worker. No funds were settled.",
        },
      },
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
      body: {
        ...(paymentRequired as unknown as Record<string, unknown>),
        error: "Malformed PAYMENT-SIGNATURE header",
      },
      paymentRequiredHeader,
      paymentResponseHeader: encodePaymentResponseHeader(failResp),
    };
  }

  const facilitator = createWorkerFacilitator(cfg);
  const requirements = paymentRequired.accepts[0];

  // 1. Verify authorization with facilitator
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
      payer: verifyRes.payer,
    };
    return {
      kind: "challenge",
      status: 402,
      body: {
        ...(paymentRequired as unknown as Record<string, unknown>),
        error: `Payment verification failed: ${verifyRes.invalidReason ?? "invalid_payment"}`,
      },
      paymentRequiredHeader,
      paymentResponseHeader: encodePaymentResponseHeader(failResp),
    };
  }

  // 2. Compute response BEFORE settling so compute errors never charge
  const data = await args.compute();

  // 3. Settle payment via facilitator
  let settleRes: SettleResponse;
  try {
    settleRes = await facilitator.settle(paymentPayload, requirements);
  } catch {
    return {
      kind: "settlement_unknown",
      status: 503,
      body: {
        error: {
          type: "settlement_unknown",
          code: "settlement_timeout",
          message:
            "Facilitator settlement timed out or returned an unknown outcome. Check on-chain status before issuing a new payment.",
        },
        retry_safe: false,
      },
    };
  }

  const paymentResponseHeader = encodePaymentResponseHeader(settleRes);

  if (!settleRes.success) {
    return {
      kind: "challenge",
      status: 402,
      body: {
        ...(paymentRequired as unknown as Record<string, unknown>),
        error: `Payment settlement failed: ${settleRes.errorReason ?? "settlement_failed"}`,
      },
      paymentRequiredHeader,
      paymentResponseHeader,
    };
  }

  return {
    kind: "ok",
    status: 200,
    data,
    paymentResponseHeader,
    transaction: settleRes.transaction || "",
  };
}
