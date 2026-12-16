/**
 * Benefits City — x402 v2 pay-per-call Pro Agent API & Bonus Stack Optimizer.
 *
 * Core human browsing, MCP tools, and standard REST feeds stay 100% free and open.
 * High-value autonomous agent intelligence endpoints (enriched yield catalog,
 * conflict-checked bonus stack optimizer, and structured delta feed) are monetized
 * via x402 v2 USDC micropayments on Base — matching aiagentscity.com.
 *
 * Env:
 *   X402_PAY_TO            Base (eip155:8453) USDC recipient address (0x...)
 *   X402_NETWORK           default "eip155:8453" (Base mainnet)
 *   X402_ASSET             default "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" (Base USDC)
 *   X402_FACILITATOR_URL   default "https://x402.org/facilitator"
 *   X402_DEV_BYPASS_TOKEN  optional bearer/header token for local integration tests
 */
import type { IncomingMessage } from "node:http";
import { changelog } from "./changelog.js";
import { listAll } from "./db.js";
import { isUsStateCode } from "./contract.js";
import { toPublic, type PublicBonus } from "./links.js";
import { daysUntil } from "./stats.js";
import type { Bonus } from "./types.js";

const DEFAULT_NETWORK = "eip155:8453";
const DEFAULT_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DEFAULT_FACILITATOR = "https://x402.org/facilitator";

export interface X402RouteSpec {
  path: string;
  method: "GET" | "POST";
  price_usd: string;
  amount_atomic: string; // USDC 6 decimals
  description: string;
}

export const X402_ROUTES: X402RouteSpec[] = [
  {
    path: "/api/x402/catalog",
    method: "GET",
    price_usd: "0.10",
    amount_atomic: "100000",
    description:
      "Full enriched offer catalog with computed yield-efficiency metrics (return on deposit %, net first-year value, capital efficiency, churn rules, and offer history).",
  },
  {
    path: "/api/x402/optimize",
    method: "POST",
    price_usd: "0.10",
    amount_atomic: "100000",
    description:
      "Autonomous Bonus Stack Optimizer: pass state, available cash, monthly spend, direct-deposit and business eligibility to get a conflict-checked, capital-allocated bonus stack maximizing total USD return.",
  },
  {
    path: "/api/x402/delta",
    method: "GET",
    price_usd: "0.05",
    amount_atomic: "50000",
    description:
      "Structured change and freshness delta feed (?since=YYYY-MM-DD) for agent caches and monitoring workflows.",
  },
];

export function x402Config() {
  const payTo = (process.env.X402_PAY_TO ?? "").trim();
  const network = (process.env.X402_NETWORK ?? DEFAULT_NETWORK).trim() || DEFAULT_NETWORK;
  const asset = (process.env.X402_ASSET ?? DEFAULT_USDC).trim() || DEFAULT_USDC;
  const facilitator = (process.env.X402_FACILITATOR_URL ?? DEFAULT_FACILITATOR).trim() || DEFAULT_FACILITATOR;
  return {
    configured: /^0x[0-9a-fA-F]{40}$/.test(payTo),
    payTo,
    network,
    asset,
    facilitator,
  };
}

/** /.well-known/x402.json discovery manifest for autonomous payment-capable agents. */
export function x402Manifest(publicUrl: string): object {
  const base = publicUrl.replace(/\/+$/, "");
  const cfg = x402Config();
  return {
    x402Version: 2,
    service: "Benefits City Pro Agent API",
    provider: "AI Agent City",
    status: cfg.configured ? "live" : "awaiting_wallet_config",
    network: cfg.network,
    asset: cfg.asset,
    asset_symbol: "USDC",
    payTo: cfg.configured ? cfg.payTo : null,
    facilitator: cfg.facilitator,
    free_tier: {
      mcp: `${base}/mcp`,
      rest_feed: `${base}/api/bonuses.json`,
      search: `${base}/api/search`,
      traffic: `${base}/api/traffic`,
      note: "Core browsing, MCP tools, and standard REST endpoints are always free.",
    },
    endpoints: X402_ROUTES.map((r) => ({
      url: `${base}${r.path}`,
      method: r.method,
      price_usd: r.price_usd,
      amount_atomic: r.amount_atomic,
      description: r.description,
    })),
  };
}

/** Build the x402 v2 PAYMENT-REQUIRED payload & base64 header value. */
export function buildPaymentRequired(publicUrl: string, route: X402RouteSpec) {
  const base = publicUrl.replace(/\/+$/, "");
  const cfg = x402Config();
  const accepts = cfg.configured
    ? [
        {
          scheme: "exact",
          network: cfg.network,
          maxAmountRequired: route.amount_atomic,
          resource: `${base}${route.path}`,
          description: route.description,
          mimeType: "application/json",
          payTo: cfg.payTo,
          maxTimeoutSeconds: 60,
          asset: cfg.asset,
          extra: { name: "USD Coin", version: "2" },
        },
      ]
    : [];
  const payload = {
    x402Version: 2,
    error: cfg.configured
      ? `Payment required: $${route.price_usd} USDC on ${cfg.network}`
      : "x402 payment wallet (X402_PAY_TO) is not configured on this deployment yet.",
    payment_configured: cfg.configured,
    price_usd: route.price_usd,
    accepts,
    free_alternative: `${base}/mcp`,
  };
  const header = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return { payload, header };
}

export interface PaymentVerdict {
  authorized: boolean;
  reason?: string;
}

/**
 * Verify x402 payment header (PAYMENT-SIGNATURE or X-PAYMENT) against the configured facilitator,
 * or accept X402_DEV_BYPASS_TOKEN when explicitly set for testing.
 */
export async function verifyX402Request(
  req: IncomingMessage,
  publicUrl: string,
  route: X402RouteSpec,
): Promise<PaymentVerdict> {
  const bypass = (process.env.X402_DEV_BYPASS_TOKEN ?? "").trim();
  if (bypass) {
    const supplied = String(req.headers["x-x402-bypass"] ?? "").trim();
    if (supplied && supplied === bypass) return { authorized: true };
  }

  const cfg = x402Config();
  if (!cfg.configured) return { authorized: false, reason: "wallet_not_configured" };

  const sig = String(req.headers["payment-signature"] ?? req.headers["x-payment"] ?? "").trim();
  if (!sig) return { authorized: false, reason: "missing_payment_header" };

  try {
    const paymentPayload = JSON.parse(Buffer.from(sig, "base64").toString("utf8"));
    const { payload } = buildPaymentRequired(publicUrl, route);
    const r = await fetch(`${cfg.facilitator.replace(/\/+$/, "")}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload,
        paymentRequirements: payload.accepts[0],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return { authorized: false, reason: `facilitator_http_${r.status}` };
    const body = (await r.json()) as { isValid?: boolean; invalidReason?: string };
    if (body.isValid) return { authorized: true };
    return { authorized: false, reason: body.invalidReason ?? "invalid_payment" };
  } catch {
    return { authorized: false, reason: "verification_error" };
  }
}

/* ----------------------------------------------------- enriched catalog */

export interface EnrichedBonus extends PublicBonus {
  analytics: {
    is_business: boolean;
    days_remaining: number | null;
    net_first_year_value_usd: number;
    return_on_deposit_pct: number | null;
    capital_efficiency: "high" | "medium" | "low" | "spend_based";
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
  return {
    ...pub,
    analytics: {
      is_business: /business/i.test(b.product_name),
      days_remaining: daysUntil(b.expiry_date),
      net_first_year_value_usd: net,
      return_on_deposit_pct: rod,
      capital_efficiency: eff,
    },
  };
}

export function enrichedCatalog() {
  const offers = listAll()
    .filter((b) => b.status !== "expired")
    .map(enrichBonus)
    .sort((a, b) => b.analytics.net_first_year_value_usd - a.analytics.net_first_year_value_usd || a.id.localeCompare(b.id));
  return {
    generated_at: new Date().toISOString(),
    count: offers.length,
    total_net_first_year_usd: offers.reduce((s, o) => s + o.analytics.net_first_year_value_usd, 0),
    offers,
    disclaimer: "Information only, not financial advice. Confirm current terms with each issuer before applying.",
  };
}

/* ----------------------------------------------------- bonus stack optimizer */

export interface OptimizeInput {
  state?: string;
  available_cash_usd?: number;
  monthly_spend_usd?: number;
  has_direct_deposit?: boolean;
  has_business?: boolean;
  include_credit_cards?: boolean;
  max_offers?: number;
}

export interface OptimizedOffer {
  id: string;
  bank_or_issuer: string;
  product_name: string;
  bonus_type: Bonus["bonus_type"];
  bonus_amount_usd: number;
  net_first_year_value_usd: number;
  required_cash_usd: number;
  return_on_deposit_pct: number | null;
  expiry_date: string | null;
  apply_url: string | null;
  rationale: string;
}

export interface OptimizeResult {
  generated_at: string;
  inputs: {
    state: string | null;
    available_cash_usd: number;
    monthly_spend_usd: number;
    has_direct_deposit: boolean;
    has_business: boolean;
    include_credit_cards: boolean;
    max_offers: number;
  };
  total_estimated_usd: number;
  total_cash_allocated_usd: number;
  remaining_cash_usd: number;
  selected_count: number;
  offers: OptimizedOffer[];
  methodology: string;
  disclaimer: string;
}

export function optimizeBonusStack(raw: OptimizeInput): OptimizeResult {
  const state = raw.state && isUsStateCode(raw.state) ? raw.state.toUpperCase() : null;
  const availableCash = Math.max(0, Number(raw.available_cash_usd ?? 10000) || 0);
  const monthlySpend = Math.max(0, Number(raw.monthly_spend_usd ?? 2500) || 0);
  const hasDd = raw.has_direct_deposit ?? true;
  const hasBiz = raw.has_business ?? false;
  const includeCards = raw.include_credit_cards ?? true;
  const maxOffers = Math.max(1, Math.min(10, Math.round(Number(raw.max_offers ?? 5) || 5)));

  const candidates = listAll()
    .filter((b) => b.status !== "expired" && b.bonus_amount_usd > 0)
    .filter((b) => {
      if (!includeCards && b.bonus_type === "credit_card") return false;
      if (!hasBiz && /business/i.test(b.product_name)) return false;
      if (!hasDd && b.direct_deposit_required) return false;
      if (state && b.states_available !== "nationwide") {
        if (!Array.isArray(b.states_available) || !b.states_available.includes(state)) return false;
      }
      // For non-cards with a stated minimum deposit, ensure user has enough cash to even start it.
      if (b.bonus_type !== "credit_card" && b.min_deposit_usd && b.min_deposit_usd > availableCash) return false;
      return true;
    })
    .map(enrichBonus);

  // Score each offer: prioritize net first-year USD value, with a mild tie-break boost for higher capital efficiency.
  const scored = candidates.sort((a, b) => {
    const scoreA = a.analytics.net_first_year_value_usd + (a.analytics.return_on_deposit_pct ? Math.min(200, a.analytics.return_on_deposit_pct * 5) : 0);
    const scoreB = b.analytics.net_first_year_value_usd + (b.analytics.return_on_deposit_pct ? Math.min(200, b.analytics.return_on_deposit_pct * 5) : 0);
    return scoreB - scoreA || a.id.localeCompare(b.id);
  });

  const selected: OptimizedOffer[] = [];
  const usedIssuerType = new Set<string>();
  let remainingCash = availableCash;
  let remainingQuarterlySpend = monthlySpend * 3;

  for (const item of scored) {
    if (selected.length >= maxOffers) break;
    const issuerKey = `${item.bank_or_issuer.toLowerCase()}::${item.bonus_type}::${item.analytics.is_business ? "biz" : "pers"}`;
    if (usedIssuerType.has(issuerKey)) continue; // Avoid same-issuer same-product-family conflicts

    let cashNeeded = 0;
    if (item.bonus_type === "credit_card") {
      // Estimate rough 3-month spend capacity; skip cards clearly above user's 3-month spend if spend is low.
      const spendMatch = item.requirements.join(" ").match(/spend\s+\$?([\d,]+)/i);
      const reqSpend = spendMatch ? Number(spendMatch[1].replace(/,/g, "")) : 0;
      if (reqSpend > 0 && reqSpend > remainingQuarterlySpend) continue;
      if (reqSpend > 0) remainingQuarterlySpend -= reqSpend;
    } else {
      cashNeeded = item.min_deposit_usd ?? 0;
      if (cashNeeded > remainingCash) continue;
      remainingCash -= cashNeeded;
    }

    usedIssuerType.add(issuerKey);
    const parts: string[] = [];
    parts.push(`$${item.analytics.net_first_year_value_usd.toLocaleString("en-US")} net first-year value`);
    if (cashNeeded > 0) {
      parts.push(`uses $${cashNeeded.toLocaleString("en-US")} deposit (${item.analytics.return_on_deposit_pct ?? 0}% return)`);
    } else if (item.direct_deposit_required) {
      parts.push("funded via direct deposit (no locked cash)");
    } else if (item.bonus_type === "credit_card") {
      parts.push("fits estimated 3-month card spend");
    }
    if (item.expiry_date) parts.push(`expires ${item.expiry_date}`);

    selected.push({
      id: item.id,
      bank_or_issuer: item.bank_or_issuer,
      product_name: item.product_name,
      bonus_type: item.bonus_type,
      bonus_amount_usd: item.bonus_amount_usd,
      net_first_year_value_usd: item.analytics.net_first_year_value_usd,
      required_cash_usd: cashNeeded,
      return_on_deposit_pct: item.analytics.return_on_deposit_pct,
      expiry_date: item.expiry_date,
      apply_url: item.apply_url,
      rationale: parts.join(" · "),
    });
  }

  return {
    generated_at: new Date().toISOString(),
    inputs: {
      state,
      available_cash_usd: availableCash,
      monthly_spend_usd: monthlySpend,
      has_direct_deposit: hasDd,
      has_business: hasBiz,
      include_credit_cards: includeCards,
      max_offers: maxOffers,
    },
    total_estimated_usd: selected.reduce((s, o) => s + o.net_first_year_value_usd, 0),
    total_cash_allocated_usd: availableCash - remainingCash,
    remaining_cash_usd: remainingCash,
    selected_count: selected.length,
    offers: selected,
    methodology:
      "Greedy capital- and spend-constrained ranking by net first-year USD value (bonus minus annual fee), deduplicated by issuer + product family. Commission is never an input.",
    disclaimer:
      "Information only, not financial or tax advice. Issuer eligibility rules (e.g. Chase 5/24, ChexSystems, lifetime language) govern approval.",
  };
}

/* ----------------------------------------------------- delta feed */

export function catalogDelta(since?: string) {
  const cutoff = since && /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : null;
  const all = listAll().filter((b) => b.status !== "expired");
  const updated = cutoff
    ? all.filter((b) => (b.last_verified_date ?? "") >= cutoff)
    : all.slice(0, 25);
  const changes = cutoff
    ? changelog().filter((c) => c.date >= cutoff)
    : changelog().slice(0, 20);
  return {
    generated_at: new Date().toISOString(),
    since: cutoff,
    updated_offers_count: updated.length,
    updated_offers: updated.map(toPublic),
    changelog_entries: changes,
  };
}
