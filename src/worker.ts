/**
 * Benefits City — Cloudflare Workers Free + D1 Entrypoint ($0/mo).
 *
 * 100% Web Standard `fetch(request, env, ctx)` with zero `better-sqlite3` or `node:http`
 * imports. Runs on Cloudflare Workers Free (100k req/day) + D1 Free (5 GB, 5M reads/day).
 */
import { badgeSvg, trafficBadgeSvg } from "./badge.js";
import { BUNDLED_BONUSES, BUNDLED_GENERATED_AT, BUNDLED_SKILL_MD } from "./bundled-catalog.js";
import { checkRange } from "./checks.js";
import { errorEnvelope } from "./contract.js";
import { coverageScore } from "./coverage-engine.js";
import { expiringSoon, getBonusById, listAll, searchBonuses, setInMemoryBonuses } from "./db.js";
import {
  EligibilityValidationError,
  evaluateEligibility,
  runSampleEligibilityCheck,
  validateEligibilityInput,
  type EligibilityInputRaw,
} from "./eligibility.js";
import { insights } from "./insights.js";
import {
  classifySourceUrl,
  computeCatalogAuditStats,
  resolveApplyUrl,
  resolveSlugRedirect,
  setAffiliateUrlsOverride,
  toPublic,
} from "./links.js";
import {
  API_VERSION,
  SERVER_VERSION,
  agentJson,
  aiPluginManifest,
  ardJson,
  authMd,
  pricingMd,
  serverCard,
  serverJson,
} from "./meta.js";
import { openapiJson } from "./openapi.js";
import { restById, restCompare, restExpiring, restList, restSearch } from "./rest.js";
import {
  WORKER_CANDIDATE_STATUSES,
  WORKER_CREDIT_PRICING_UNITS,
  WorkerValidationError,
  d1GetAgentCreditBalance,
  d1GetMaterialChanges,
  d1GetOfferHistory,
  d1GetOpportunityGraphSummary,
  d1GetTrafficMeter,
  d1ListCandidates,
  d1RecordTraffic,
  d1RedeemAgentCredits,
  d1ReportOutcome,
  d1SaveDecision,
  d1SubmitCandidate,
  type D1DatabaseLike,
} from "./worker-d1.js";
import {
  executeWorkerX402,
  resolveWorkerX402Config,
  type WorkerX402Env,
} from "./worker-x402.js";

// Hydrate the verified in-memory catalog once per Worker isolate.
setInMemoryBonuses(BUNDLED_BONUSES);

export interface WorkerEnv extends WorkerX402Env {
  DB?: D1DatabaseLike;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  BASE_PATH?: string;
  PUBLIC_URL?: string;
  COVERAGE_STATE_CU_TAIL?: string;
  AFFILIATE_URLS?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, HEAD, OPTIONS",
  "access-control-allow-headers":
    "content-type, payment-signature, x-payment, x-x402-bypass, x-benefits-agent-credit, mcp-session-id",
  "access-control-expose-headers":
    "payment-required, payment-response, x-idempotent-replay, x-benefits-payment-method, x-benefits-credit-spent, x-benefits-credit-remaining",
};

function respond(
  status: number,
  contentType: string,
  body: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": contentType,
      "x-api-version": API_VERSION,
      "x-runtime": "cloudflare-workers-free",
      "cache-control": status === 200 ? "public, max-age=300" : "no-store",
      ...CORS_HEADERS,
      ...extra,
    },
  });
}

function respondJson(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return respond(status, "application/json; charset=utf-8", JSON.stringify(data, null, 2), extra);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function classifyUa(ua: string): string {
  const s = ua.toLowerCase();
  if (s.includes("gptbot") || s.includes("chatgpt") || s.includes("openai")) return "openai";
  if (s.includes("claudebot") || s.includes("anthropic")) return "anthropic";
  if (s.includes("google") || s.includes("gemini")) return "google";
  if (s.includes("perplexity")) return "perplexity";
  if (s.includes("mcp") || s.includes("curl") || s.includes("python") || s.includes("node")) return "scripted-agent";
  return "browser-or-other";
}

function renderAgentNativeHtml(title: string, publicUrl: string, basePath: string, bodyHtml: string): string {
  const bp = (p: string) => `${basePath}${p}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Benefits City</title>
  <link rel="stylesheet" href="${bp("/assets/site.css")}" />
  <link rel="alternate" type="application/json" href="${publicUrl}/api/bonuses.json" />
  <link rel="describedby" type="text/plain" href="${publicUrl}/llms.txt" />
  <style>
    .meta-muted { color: #cbd5e1; font-size: 0.9rem; }
    .badge-stale { display: inline-block; padding: 2px 6px; border-radius: 4px; background: #78350f; color: #fef3c7; font-size: 0.78rem; font-weight: 600; }
    .badge-src { display: inline-block; padding: 2px 6px; border-radius: 4px; background: #1e293b; color: #e2e8f0; font-size: 0.78rem; }
    .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0; }
    .filter-bar input, .filter-bar select, .filter-bar button { padding: 8px 10px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
    .filter-bar input::placeholder { color: #94a3b8; opacity: 1; }
    table.data-table { width: 100%; border-collapse: collapse; margin: 16px 0; table-layout: auto; }
    table.data-table th, table.data-table td { border: 1px solid #334155; padding: 10px 12px; text-align: left; vertical-align: top; word-break: break-word; }
    table.data-table th { background: #1e293b; color: #f8fafc; }
  </style>
</head>
<body>
  <header class="site-header">
    <div class="container">
      <a class="brand" href="${bp("/")}">Benefits City</a>
      <nav>
        <a href="${bp("/bonuses")}">Registry</a>
        <a href="${bp("/agents")}">Agent Spec</a>
        <a href="${bp("/pricing")}">Pricing</a>
        <a href="${bp("/about")}">About</a>
        <a href="${bp("/api/bonuses.json")}">JSON Feed</a>
        <a href="${bp("/llms.txt")}">llms.txt</a>
      </nav>
    </div>
  </header>
  <main class="container">${bodyHtml}</main>
  <footer class="site-footer">
    <div class="container">
      <p>Benefits City (operated by Parmanand LLC) — Financial Opportunity Intelligence Layer for Autonomous AI Agents · Hosted on Cloudflare Workers Free + D1.</p>
      <p><a href="${bp("/about")}">About &amp; Editorial Methodology</a> · <a href="${bp("/disclosure")}">FTC Affiliate Disclosure</a> · <a href="${bp("/privacy")}">Privacy Policy</a> · <a href="${bp("/pricing")}">Pricing</a></p>
    </div>
  </footer>
</body>
</html>`;
}

function sourceLinkHtml(sourceUrl: string | null): string {
  if (!sourceUrl) return "";
  const { source_type, source_domain } = classifySourceUrl(sourceUrl);
  const label =
    source_type === "issuer"
      ? "View Issuer Source"
      : `View Source (${source_domain ?? "external"})`;
  return ` · <a href="${escapeHtml(sourceUrl)}" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}

function renderCatalogHtml(publicUrl: string, basePath: string, query: URLSearchParams): string {
  const type = query.get("type") || undefined;
  const state = query.get("state") || undefined;
  const q = query.get("q") || undefined;
  const minRaw = query.get("min");
  const minBonus = minRaw && /^\d+(\.\d+)?$/.test(minRaw) ? Number(minRaw) : undefined;
  const ddRaw = query.get("dd");
  const ddReq = ddRaw === "true" ? true : ddRaw === "false" ? false : undefined;
  const sortRaw = query.get("sort");
  const sort = sortRaw === "expiry" || sortRaw === "verified" || sortRaw === "value" ? sortRaw : "value";

  const allActive = listAll();
  const stats = computeCatalogAuditStats(allActive);
  const offers = searchBonuses({
    bonus_type: type as "bank_account" | "savings" | "credit_card" | "brokerage" | undefined,
    state,
    min_bonus_amount_usd: minBonus,
    direct_deposit_required: ddReq,
    query: q,
    sort,
    unbounded: true,
  });

  const filteredVal = Math.round(offers.reduce((s, o) => s + o.bonus_amount_usd, 0) * 100) / 100;
  const noMatchHint =
    q && offers.length === 0
      ? `<p><strong>No exact match for "${escapeHtml(q)}"</strong> in the active catalog. Try a broader issuer name or inspect <a href="${basePath}/api/bonuses.json">/api/bonuses.json</a>.</p>`
      : "";

  const rows = offers
    .map((raw) => {
      const o = toPublic(raw);
      const expiryLabel = o.expiry_date ? `Expires ${escapeHtml(o.expiry_date)}` : "No published end date";
      const staleBadge = o.is_stale ? ` <span class="badge-stale">Stale (&gt;30d)</span>` : "";
      const srcBadge = `<span class="badge-src">${o.source_type === "issuer" ? "Issuer source" : `Aggregator: ${escapeHtml(o.source_domain ?? "external")}`}</span>`;
      const cardMeta =
        o.bonus_type === "credit_card"
          ? ` · Annual fee: ${o.annual_fee_usd != null ? `$${o.annual_fee_usd}` : "See issuer"}${o.points_valuation_cents != null ? ` · Valuation: ${o.points_valuation_cents}¢/pt` : ""}`
          : "";
      return `<article class="card" data-offer-id="${escapeHtml(o.id)}" data-type="${escapeHtml(o.bonus_type)}" data-source-type="${escapeHtml(o.source_type)}">
        <h3><a href="${basePath}/bonuses/${escapeHtml(o.id)}">${escapeHtml(o.bank_or_issuer)} — ${escapeHtml(o.product_name)}</a></h3>
        <p><strong>$${o.bonus_amount_usd.toLocaleString("en-US")}</strong> · ${escapeHtml(o.bonus_type)} · Verified ${escapeHtml(o.last_verified_date ?? "n/a")}${staleBadge} · ${expiryLabel}${cardMeta} · ${srcBadge}</p>
        <ul>${o.requirements.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
        <p><a href="${basePath}/api/bonuses/${escapeHtml(o.id)}">JSON</a>${sourceLinkHtml(o.source_url)}</p>
      </article>`;
    })
    .join("\n");

  const filterForm = `<form class="filter-bar" method="get" action="${basePath}/bonuses">
    <input type="search" name="q" value="${escapeHtml(q ?? "")}" placeholder="Search issuer or product..." aria-label="Search offers" />
    <select name="type" aria-label="Category">
      <option value="">All categories</option>
      <option value="bank_account"${type === "bank_account" ? " selected" : ""}>Bank Account</option>
      <option value="credit_card"${type === "credit_card" ? " selected" : ""}>Credit Card</option>
      <option value="savings"${type === "savings" ? " selected" : ""}>Savings</option>
      <option value="brokerage"${type === "brokerage" ? " selected" : ""}>Brokerage</option>
    </select>
    <input type="text" name="state" value="${escapeHtml(state ?? "")}" placeholder="All states (e.g. GA)" maxlength="2" aria-label="US State" />
    <select name="sort" aria-label="Global sort">
      <option value="value"${sort === "value" ? " selected" : ""}>Highest bonus (global)</option>
      <option value="expiry"${sort === "expiry" ? " selected" : ""}>Expiring soon (global)</option>
      <option value="verified"${sort === "verified" ? " selected" : ""}>Recently verified (global)</option>
    </select>
    <button type="submit">Apply</button>
  </form>`;

  return renderAgentNativeHtml(
    "Verified Financial Opportunity Registry",
    publicUrl,
    basePath,
    `<section>
      <h1>Benefits City — Agent-Native Financial Opportunity Registry</h1>
      <p><strong>${offers.length}</strong> deduplicated active US offers (combined headline value <strong>$${filteredVal.toLocaleString("en-US")}</strong>; ${stats.issuer_sourced_pct}% direct issuer-sourced, ${stats.fresh_verified_count} verified within 30 days). Connect agents directly via <code>POST ${publicUrl}/mcp</code> or <code>GET ${publicUrl}/api/bonuses.json</code>.</p>
      <p class="meta-muted">Headline value methodology: ${escapeHtml(stats.headline_value_method)} Excludes $0/no-bonus and expired offers.</p>
      ${filterForm}
      ${noMatchHint}
    </section>
    <section>${rows}</section>`,
  );
}

function workerLlmsText(publicUrl: string): string {
  const offers = listAll();
  const stats = computeCatalogAuditStats(offers);
  return `# Benefits City — Financial Opportunity Intelligence Layer for Autonomous AI Agents

> Never leave money unclaimed. Deduplicated US bank, savings, brokerage, and credit-card signup bonuses (${stats.total_offers} active positive-bonus offers; ${stats.issuer_sourced_pct}% direct issuer-sourced; ${stats.fresh_verified_count} verified within 30 days; generated ${stats.generated_at}).

## Primary Agent Endpoints
- MCP Streamable HTTP (JSON-RPC 2.0, ${WORKER_MCP_TOOLS.length} tools, no auth): POST ${publicUrl}/mcp
- Full Verified JSON Feed: GET ${publicUrl}/api/bonuses.json
- Paginated REST List: GET ${publicUrl}/api/bonuses?limit=20&offset=0&sort=value
- Search & Filter: GET ${publicUrl}/api/search?bonus_type=bank_account&state=GA
- Live Audit Stats & Verification Histogram: GET ${publicUrl}/api/stats
- Free Sample Eligibility Check: GET ${publicUrl}/api/eligibility/sample
- Material Changes & Decision Monitor: GET ${publicUrl}/api/changes
- Universal Candidate Submission: POST ${publicUrl}/api/candidates
- Opportunity Graph & Issuer Rules: GET ${publicUrl}/api/graph/summary
- Earned API Credits Balance: GET ${publicUrl}/api/credits/balance
- Offer Terms History: GET ${publicUrl}/api/history/{id}
- Paid x402 v2 Routes (USDC on Base or X-Benefits-Agent-Credit): GET ${publicUrl}/.well-known/x402.json
- MCP Server Card: GET ${publicUrl}/.well-known/mcp/server-card.json
- Full Catalog Markdown: GET ${publicUrl}/llms-full.txt
- OpenAPI 3.1 Spec: GET ${publicUrl}/openapi.json
`;
}

function workerLlmsFullText(publicUrl: string): string {
  const offers = listAll();
  const header = workerLlmsText(publicUrl);
  const rows = offers
    .map(
      (o) =>
        `- **${o.bank_or_issuer} — ${o.product_name}** (\`${o.id}\`): $${o.bonus_amount_usd.toLocaleString("en-US")} | ${o.bonus_type} | States: ${Array.isArray(o.states_available) ? o.states_available.join(",") : o.states_available}${o.expiry_date ? ` | Expires: ${o.expiry_date}` : ""} | Verified: ${o.last_verified_date ?? "n/a"}`,
    )
    .join("\n");
  return `${header}\n## Active Verified Offers (${offers.length})\n${rows}\n`;
}

const WORKER_MCP_TOOLS = [
  { name: "search_bonuses", description: "Search verified US signup bonuses by type, state, minimum bonus, direct deposit, or keyword." },
  { name: "get_bonus", description: "Fetch full issuer-cited details for one offer by id." },
  { name: "expiring_soon", description: "List active offers expiring within N days (default 30)." },
  { name: "compare_bonuses", description: "Compare 2 to 4 offers side-by-side by ids." },
  { name: "optimize_bonus_stack", description: "Layer 3: 180-day net-APY deterministic bonus portfolio optimizer with decision_id." },
  { name: "monitor_changes", description: "Layer 4: Check material offer changes and decision invalidation." },
  { name: "report_outcome", description: "Layer 6: Report privacy-preserving real-world payout/denial outcome and earn API credits." },
  { name: "submit_opportunity_candidate", description: "Universal intake: submit a missing bank/CU/card/brokerage offer for issuer verification." },
  { name: "get_opportunity_graph", description: "Inspect Financial Opportunity Graph stats and 12 issuer cooldown/family/velocity rules." },
  { name: "get_coverage_score", description: "Check live coverage score and freshness health." },
  { name: "get_agent_traffic", description: "Live AI agent traffic telemetry." },
  { name: "benefits_api_docs", description: "Return Benefits City agent integration docs and endpoints." },
];

async function handleWorkerMcp(req: Request, env: WorkerEnv, publicUrl: string): Promise<Response> {
  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    return respondJson(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const id = payload.id ?? null;
  const method = String(payload.method ?? "");

  if (method === "initialize") {
    return respondJson(200, {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "benefits-city", version: SERVER_VERSION },
      },
    });
  }
  if (method === "notifications/initialized") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (method === "tools/list") {
    return respondJson(200, {
      jsonrpc: "2.0",
      id,
      result: {
        tools: WORKER_MCP_TOOLS.map((t) => ({ ...t, inputSchema: { type: "object", properties: {} } })),
      },
    });
  }
  if (method === "tools/call") {
    const params = (payload.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    const name = String(params.name ?? "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    try {
      let data: unknown;
      if (name === "search_bonuses") {
        data = searchBonuses({
          bonus_type: args.bonus_type as "bank_account" | "savings" | "credit_card" | "brokerage" | undefined,
          state: typeof args.state === "string" ? args.state : undefined,
          min_bonus_amount_usd: typeof args.min_bonus_amount_usd === "number" ? args.min_bonus_amount_usd : undefined,
          direct_deposit_required: typeof args.direct_deposit_required === "boolean" ? args.direct_deposit_required : undefined,
          query: typeof args.query === "string" ? args.query : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        }).map(toPublic);
      } else if (name === "get_bonus") {
        const b = getBonusById(String(args.id ?? ""));
        data = b ? toPublic(b) : { error: "not_found" };
      } else if (name === "expiring_soon") {
        const days = typeof args.days === "number" ? args.days : 30;
        data = expiringSoon(days).map(toPublic);
      } else if (name === "compare_bonuses") {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        const sp = new URLSearchParams({ ids: ids.join(",") });
        data = restCompare(sp).body;
      } else if (name === "optimize_bonus_stack") {
        const res = evaluateEligibility(args as EligibilityInputRaw, {
          defaultScope: "personal_bank_savings",
          persistDecision: false,
        });
        const liveCursor = (await d1GetMaterialChanges(env.DB)).cursor;
        res.terms_cursor = liveCursor;
        await d1SaveDecision(env.DB, {
          decision_id: res.decision_id,
          terms_cursor: liveCursor,
          horizon_days: res.summary.horizon_days,
          opportunity_cost_apy_pct: res.summary.opportunity_cost_apy_pct,
          offer_ids: res.selected_plan.map((o) => o.id),
        });
        data = res;
      } else if (name === "report_outcome") {
        data = await d1ReportOutcome(env.DB, args, "mcp-worker");
      } else if (name === "submit_opportunity_candidate") {
        data = await d1SubmitCandidate(env.DB, args);
      } else if (name === "get_opportunity_graph") {
        data = await d1GetOpportunityGraphSummary(env.DB);
      } else if (name === "get_coverage_score") {
        data = coverageScore();
      } else if (name === "get_agent_traffic") {
        data = await d1GetTrafficMeter(env.DB);
      } else if (name === "benefits_api_docs") {
        data = { public_url: publicUrl, mcp: `${publicUrl}/mcp`, openapi: `${publicUrl}/openapi.json`, llms_txt: `${publicUrl}/llms.txt`, x402: `${publicUrl}/.well-known/x402.json` };
      } else if (name === "monitor_changes") {
        const sinceDate = typeof args.since === "string" ? args.since : undefined;
        const afterSnapshotId = typeof args.after_snapshot_id === "number" ? args.after_snapshot_id : undefined;
        const decisionId = typeof args.decision_id === "string" ? args.decision_id : undefined;
        const delta = await d1GetMaterialChanges(env.DB, { sinceDate, afterSnapshotId, decisionId });
        data = { ...delta, generated_at: new Date().toISOString(), catalog_built_at: BUNDLED_GENERATED_AT, active_offers: listAll().length };
      } else {
        return respondJson(200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
      }
      return respondJson(200, {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] },
      });
    } catch (err) {
      return respondJson(200, {
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: String((err as Error).message) }] },
      });
    }
  }

  return respondJson(200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const WORKER_X402_DESCRIPTIONS: Record<string, string> = {
  "/api/x402/optimize": "Deterministic, issuer-cited 180-day net-APY eligibility optimizer for US personal bank and savings signup bonuses.",
  "/api/x402/catalog": "Full enriched US signup bonus catalog with issuer citations and requirements.",
  "/api/x402/delta": "Structured freshness and change delta feed (?since=YYYY-MM-DD) for agent caches.",
};

export default {
  async fetch(request: Request, env: WorkerEnv = {}, ctx?: ExecutionContextLike): Promise<Response> {
    setAffiliateUrlsOverride(env.AFFILIATE_URLS);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const basePath = (env.BASE_PATH ?? "").replace(/\/+$/, "");
    let pathname = url.pathname;
    if (basePath && pathname === basePath) {
      return Response.redirect(`${url.origin}${basePath}/`, 302);
    }
    if (basePath && pathname.startsWith(`${basePath}/`)) {
      pathname = pathname.slice(basePath.length) || "/";
    }

    const publicUrl = (env.PUBLIC_URL ?? `${url.origin}${basePath}`).replace(/\/+$/, "");
    const uaFamily = classifyUa(request.headers.get("user-agent") ?? "");
    const track = (kind: string, surface: string) => {
      const p = d1RecordTraffic(env.DB, kind, surface, uaFamily).catch(() => undefined);
      if (ctx) ctx.waitUntil(p);
    };

    /* Static assets via Cloudflare Workers Assets binding */
    if (pathname.startsWith("/assets/") && env.ASSETS) {
      const assetUrl = new URL(pathname, url.origin);
      return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
    }

    /* Health */
    if (pathname === "/healthz") {
      return respondJson(200, {
        status: "ok",
        service: "benefits-city",
        runtime: "cloudflare-workers-free",
        d1_bound: Boolean(env.DB),
        version: SERVER_VERSION,
        offers: listAll().length,
        time: new Date().toISOString(),
      });
    }

    /* Stateless MCP over HTTP */
    if (pathname === "/mcp") {
      if (request.method !== "POST") return respond(405, "text/plain; charset=utf-8", "POST required", { allow: "POST" });
      track("mcp", "mcp");
      return handleWorkerMcp(request, env, publicUrl);
    }

    /* POST /api/candidates */
    if (pathname === "/api/candidates" && request.method === "POST") {
      try {
        const body = (await request.json()) as Record<string, unknown>;
        const result = await d1SubmitCandidate(env.DB, body);
        track("api", "api/candidates:post");
        return respondJson(result.status === "queued_for_verification" ? 201 : 200, result, { "cache-control": "no-store" });
      } catch (err) {
        if (err instanceof WorkerValidationError) {
          return respondJson(err.status, errorEnvelope("invalid_param", err.message, err.param, err.code), { "cache-control": "no-store" });
        }
        return respondJson(400, errorEnvelope("invalid_param", "Request body must be a valid JSON object"), { "cache-control": "no-store" });
      }
    }

    /* POST /api/outcomes */
    if (pathname === "/api/outcomes" && request.method === "POST") {
      try {
        const body = (await request.json()) as Record<string, unknown>;
        const ip = request.headers.get("cf-connecting-ip") ?? "anonymous";
        const result = await d1ReportOutcome(env.DB, body, ip);
        track("api", "api/outcomes:post");
        return respondJson(result.status === "recorded" ? 201 : 200, result, { "cache-control": "no-store" });
      } catch (err) {
        if (err instanceof WorkerValidationError) {
          const t = err.status === 404 ? "not_found" : "invalid_param";
          return respondJson(err.status, errorEnvelope(t, err.message, err.param, err.code), { "cache-control": "no-store" });
        }
        return respondJson(400, errorEnvelope("invalid_param", "Request body must be a valid JSON object"), { "cache-control": "no-store" });
      }
    }

    /* x402 v2 Paid Routes (with atomic D1 credit redemption via X-Benefits-Agent-Credit) */
    if (pathname === "/api/x402/delta" || pathname === "/api/x402/catalog" || pathname === "/api/x402/optimize") {
      const price = pathname === "/api/x402/delta" ? "0.05" : "0.10";
      const requiredMethod = pathname === "/api/x402/optimize" ? "POST" : "GET";
      if (request.method !== requiredMethod) {
        return respond(405, "text/plain; charset=utf-8", `${requiredMethod} required`, { allow: requiredMethod });
      }

      // Validate BEFORE charging or redeeming credits
      let compute: () => Promise<Record<string, unknown>>;
      if (pathname === "/api/x402/optimize") {
        let body: EligibilityInputRaw;
        try {
          body = (await request.json()) as EligibilityInputRaw;
        } catch {
          return respondJson(400, errorEnvelope("invalid_param", "Request body must be a valid JSON object"), { "cache-control": "no-store" });
        }
        try {
          validateEligibilityInput(body, "personal_bank_savings");
        } catch (err) {
          if (err instanceof EligibilityValidationError) {
            return respondJson(400, errorEnvelope("invalid_param", err.message, err.param, err.code), { "cache-control": "no-store" });
          }
          throw err;
        }
        compute = async () => {
          const res = evaluateEligibility(body, { defaultScope: "personal_bank_savings", persistDecision: false });
          const liveCursor = (await d1GetMaterialChanges(env.DB)).cursor;
          res.terms_cursor = liveCursor;
          await d1SaveDecision(env.DB, {
            decision_id: res.decision_id,
            terms_cursor: liveCursor,
            horizon_days: res.summary.horizon_days,
            opportunity_cost_apy_pct: res.summary.opportunity_cost_apy_pct,
            offer_ids: res.selected_plan.map((o) => o.id),
          });
          return res as unknown as Record<string, unknown>;
        };
      } else if (pathname === "/api/x402/catalog") {
        compute = async () => ({
          generated_at: new Date().toISOString(),
          count: listAll().length,
          offers: listAll().map(toPublic),
        });
      } else {
        const since = url.searchParams.get("since") ?? undefined;
        if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
          return respondJson(400, errorEnvelope("invalid_param", "since must be YYYY-MM-DD", "since"), { "cache-control": "no-store" });
        }
        const afterRaw = url.searchParams.get("after_snapshot_id");
        const afterSnapshotId = afterRaw && /^\d+$/.test(afterRaw) ? Number(afterRaw) : undefined;
        const decisionId = url.searchParams.get("decision_id") ?? undefined;
        compute = async () => {
          const delta = await d1GetMaterialChanges(env.DB, { sinceDate: since, afterSnapshotId, decisionId });
          return {
            generated_at: new Date().toISOString(),
            since_date: since ?? null,
            active_offers: listAll().length,
            catalog_built_at: BUNDLED_GENERATED_AT,
            ...delta,
          };
        };
      }

      // Path A: Atomic credit redemption via X-Benefits-Agent-Credit
      const creditHeader = (request.headers.get("x-benefits-agent-credit") ?? "").trim();
      const neededUnits = price === "0.05" ? WORKER_CREDIT_PRICING_UNITS["0.05"] : WORKER_CREDIT_PRICING_UNITS["0.10"];
      if (creditHeader) {
        const data = await compute();
        const redeemed = await d1RedeemAgentCredits(env.DB, creditHeader, neededUnits);
        if (redeemed.redeemed) {
          track("x402", `credit:${pathname}`);
          return respondJson(200, data, {
            "cache-control": "no-store",
            "x-benefits-payment-method": "agent_credit",
            "x-benefits-credit-spent": String(redeemed.spent_units),
            "x-benefits-credit-remaining": String(redeemed.remaining_units),
          });
        }
      }

      // Path B: Full x402 v2 verify -> compute -> settle via facilitator
      const x402Res = await executeWorkerX402({
        request,
        env,
        publicUrl,
        routePath: pathname,
        description: WORKER_X402_DESCRIPTIONS[pathname] ?? "Benefits City Pro Agent API",
        priceUsd: price,
        creditUnits: neededUnits,
        compute,
      });
      if (x402Res.kind === "ok") {
        track("x402", `x402:${pathname}`);
        return respondJson(200, x402Res.data, {
          "cache-control": "no-store",
          "payment-response": x402Res.paymentResponseHeader,
          "x-benefits-payment-method": "x402",
        });
      }
      if (x402Res.kind === "challenge") {
        return respondJson(402, x402Res.body, {
          "cache-control": "no-store",
          "payment-required": x402Res.paymentRequiredHeader,
          ...(x402Res.paymentResponseHeader ? { "payment-response": x402Res.paymentResponseHeader } : {}),
        });
      }
      return respondJson(x402Res.status, x402Res.body, { "cache-control": "no-store" });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return respond(405, "text/plain; charset=utf-8", "method not allowed");
    }

    /* Core JSON APIs */
    if (pathname === "/api/bonuses.json") {
      track("api", "api/bonuses.json");
      return respondJson(200, listAll().map(toPublic));
    }
    if (pathname === "/api/bonuses") {
      track("api", "api/bonuses");
      const r = restList(url.searchParams);
      return respondJson(r.status, r.body);
    }
    if (pathname === "/api/search") {
      track("api", "api/search");
      const r = restSearch(url.searchParams);
      return respondJson(r.status, r.body);
    }
    if (pathname === "/api/expiring") {
      track("api", "api/expiring");
      const r = restExpiring(url.searchParams);
      return respondJson(r.status, r.body);
    }
    if (pathname === "/api/compare") {
      track("api", "api/compare");
      const r = restCompare(url.searchParams);
      return respondJson(r.status, r.body);
    }
    const apiIdMatch = pathname.match(/^\/api\/bonuses\/([A-Za-z0-9_-]+)$/);
    if (apiIdMatch) {
      const canonical = resolveSlugRedirect(apiIdMatch[1]);
      if (canonical) {
        return Response.redirect(`${url.origin}${basePath}/api/bonuses/${canonical}`, 301);
      }
      const r = restById(apiIdMatch[1]);
      return respondJson(r.status, r.body);
    }
    if (pathname === "/api/stats") {
      const all = listAll();
      const stats = computeCatalogAuditStats(all);
      return respondJson(200, {
        ...stats,
        expiring_within_30_days: expiringSoon(30).length,
        mcp_tool_count: WORKER_MCP_TOOLS.length,
        runtime: "cloudflare-workers-free",
      });
    }
    if (pathname === "/api/insights") return respondJson(200, insights(listAll(), publicUrl));
    if (pathname === "/api/coverage") return respondJson(200, coverageScore());
    if (pathname === "/api/eligibility/sample") {
      return respondJson(200, runSampleEligibilityCheck({ persistDecision: false }), { "cache-control": "public, max-age=60" });
    }
    if (pathname === "/api/candidates") {
      const st = url.searchParams.get("status") ?? undefined;
      if (st && !(WORKER_CANDIDATE_STATUSES as readonly string[]).includes(st)) {
        return respondJson(400, errorEnvelope("invalid_param", `status must be one of: ${WORKER_CANDIDATE_STATUSES.join(", ")}`, "status"));
      }
      return respondJson(200, await d1ListCandidates(env.DB, st), { "cache-control": "no-store" });
    }
    if (pathname === "/api/credits/balance") {
      const fp = (request.headers.get("x-benefits-agent-credit") ?? url.searchParams.get("agent_fingerprint") ?? "").trim();
      const bal = await d1GetAgentCreditBalance(env.DB, fp);
      return respondJson(200, { ...bal, pricing_units: WORKER_CREDIT_PRICING_UNITS }, { "cache-control": "no-store" });
    }
    if (pathname === "/api/graph/summary") return respondJson(200, await d1GetOpportunityGraphSummary(env.DB));
    if (pathname === "/api/traffic") return respondJson(200, await d1GetTrafficMeter(env.DB), { "cache-control": "public, max-age=30" });
    if (pathname === "/api/changes" || pathname === "/changelog.json") {
      const since = url.searchParams.get("since") ?? undefined;
      if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
        return respondJson(400, errorEnvelope("invalid_param", "since must be YYYY-MM-DD", "since"));
      }
      const afterRaw = url.searchParams.get("after_snapshot_id");
      const afterSnapshotId = afterRaw && /^\d+$/.test(afterRaw) ? Number(afterRaw) : undefined;
      const decisionId = url.searchParams.get("decision_id") ?? undefined;
      const delta = await d1GetMaterialChanges(env.DB, { sinceDate: since, afterSnapshotId, decisionId });
      return respondJson(200, {
        generated_at: new Date().toISOString(),
        catalog_built_at: BUNDLED_GENERATED_AT,
        active_offers: listAll().length,
        ...delta,
      }, { "cache-control": "no-store" });
    }
    const historyMatch = pathname.match(/^\/api\/history\/([A-Za-z0-9_-]+)$/);
    if (historyMatch) {
      const offerId = historyMatch[1];
      const hist = await d1GetOfferHistory(env.DB, offerId);
      if (!getBonusById(offerId) && hist.snapshot_count === 0) {
        return respondJson(404, errorEnvelope("not_found", `Unknown offer_id: ${offerId}`, "id"));
      }
      return respondJson(200, hist, { "cache-control": "no-store" });
    }

    /* Discovery manifests & markdown */
    if (pathname === "/llms.txt") return respond(200, "text/plain; charset=utf-8", workerLlmsText(publicUrl));
    if (pathname === "/llms-full.txt") return respond(200, "text/plain; charset=utf-8", workerLlmsFullText(publicUrl));
    if (pathname === "/openapi.json") return respondJson(200, openapiJson(publicUrl));
    if (pathname === "/server.json" || pathname === "/.well-known/mcp.json") return respondJson(200, serverJson(publicUrl));
    if (pathname === "/.well-known/mcp/server-card.json") {
      return respondJson(
        200,
        serverCard(
          publicUrl,
          WORKER_MCP_TOOLS.map((t) => ({ ...t, inputSchema: { type: "object", properties: {} } })),
        ),
      );
    }
    if (pathname === "/.well-known/agent.json" || pathname === "/.well-known/agent-card.json") return respondJson(200, agentJson(publicUrl));
    if (pathname === "/.well-known/ard.json" || pathname === "/ai-catalog.json") return respondJson(200, ardJson(publicUrl));
    if (pathname === "/.well-known/ai-plugin-manifest.json") return respondJson(200, aiPluginManifest(publicUrl));
    if (pathname === "/.well-known/x402.json" || pathname === "/.well-known/x402") {
      const cfg = resolveWorkerX402Config(env);
      return respondJson(200, {
        x402Version: 2,
        status: cfg.status,
        enabled: cfg.enabled,
        configured: cfg.configured,
        network: cfg.network,
        asset: cfg.asset,
        asset_symbol: "USDC",
        payTo: cfg.configured ? cfg.payTo : null,
        facilitator: cfg.facilitator,
        facilitator_mode: cfg.facilitatorMode,
        runtime: "cloudflare-workers-free",
        verified_routes: cfg.verifiedRoutes,
        routes: [
          { path: "/api/x402/optimize", method: "POST", price_usd: "0.10", credit_units: WORKER_CREDIT_PRICING_UNITS["0.10"] },
          { path: "/api/x402/catalog", method: "GET", price_usd: "0.10", credit_units: WORKER_CREDIT_PRICING_UNITS["0.10"] },
          { path: "/api/x402/delta", method: "GET", price_usd: "0.05", credit_units: WORKER_CREDIT_PRICING_UNITS["0.05"] },
        ],
      });
    }
    if (pathname === "/auth.md") return respond(200, "text/markdown; charset=utf-8", authMd(publicUrl));
    if (pathname === "/pricing.md") return respond(200, "text/markdown; charset=utf-8", pricingMd(publicUrl));
    if (pathname === "/skill.md") return respond(200, "text/markdown; charset=utf-8", BUNDLED_SKILL_MD);
    if (pathname === "/robots.txt") return respond(200, "text/plain; charset=utf-8", "User-agent: *\nAllow: /\n");
    if (pathname === "/badge.svg") {
      const all = listAll();
      return respond(200, "image/svg+xml; charset=utf-8", badgeSvg(all.length, checkRange(all).newest));
    }
    if (pathname === "/traffic-badge.svg") {
      const meter = await d1GetTrafficMeter(env.DB);
      return respond(200, "image/svg+xml; charset=utf-8", trafficBadgeSvg(meter.agent_hits_24h, meter.mcp_calls_24h, true));
    }

    /* Apply redirect */
    const goMatch = pathname.match(/^\/go\/([A-Za-z0-9_-]+)$/);
    if (goMatch) {
      const offer = getBonusById(goMatch[1]);
      const dest = offer ? resolveApplyUrl(offer) : null;
      if (!dest) return respond(404, "text/plain; charset=utf-8", "not found");
      return Response.redirect(dest, 302);
    }

    /* Agent-native HTML surfaces */
    if (pathname === "/" || pathname === "/bonuses") {
      track("page", pathname);
      return respond(200, "text/html; charset=utf-8", renderCatalogHtml(publicUrl, basePath, url.searchParams));
    }
    if (pathname === "/agents" || pathname === "/docs") {
      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml("Agent Specification", publicUrl, basePath, `<pre>${escapeHtml(workerLlmsText(publicUrl))}</pre>`),
      );
    }
    if (pathname === "/pricing") {
      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml(
          "Pricing & x402 API",
          publicUrl,
          basePath,
          `<h1>Benefits City — Pricing &amp; x402 API</h1>
           <p>Public discovery feeds, search, comparison, and all ${WORKER_MCP_TOOLS.length} MCP tools are free with no API key. Paid x402 v2 endpoints settle in USDC on Base or via earned agent credits.</p>
           <table class="data-table">
             <thead><tr><th>Endpoint</th><th>Method</th><th>Price</th><th>What it returns</th></tr></thead>
             <tbody>
               <tr><td><code>/api/bonuses.json</code>, <code>/api/bonuses</code>, <code>/api/search</code>, <code>/api/stats</code>, <code>/mcp</code></td><td>GET / POST</td><td><strong>Free ($0)</strong></td><td>Full deduplicated catalog, search, comparison, audit stats, and ${WORKER_MCP_TOOLS.length} MCP tools</td></tr>
               <tr><td><code>/api/x402/optimize</code></td><td>POST</td><td><strong>$0.10 USDC</strong> (or 2 credits)</td><td>Deterministic 180-day net-APY portfolio optimizer (up to 10 ranked offers)</td></tr>
               <tr><td><code>/api/x402/catalog</code></td><td>GET</td><td><strong>$0.10 USDC</strong> (or 2 credits)</td><td>Full enriched catalog snapshot with provenance metadata</td></tr>
               <tr><td><code>/api/x402/delta</code></td><td>GET</td><td><strong>$0.05 USDC</strong> (or 1 credit)</td><td>Structured freshness &amp; change delta feed (?since=YYYY-MM-DD)</td></tr>
             </tbody>
           </table>
           <p class="meta-muted">Machine-readable specs: <a href="${basePath}/.well-known/x402.json"><code>/.well-known/x402.json</code></a> · <a href="${basePath}/pricing.md"><code>/pricing.md</code></a></p>`,
        ),
      );
    }
    if (pathname === "/about") {
      const stats = computeCatalogAuditStats(listAll());
      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml(
          "About & Editorial Methodology",
          publicUrl,
          basePath,
          `<h1>About Benefits City &amp; Editorial Methodology</h1>
           <p>Benefits City (operated by Parmanand LLC) is an independent US financial opportunity directory and structured data index covering <strong>${stats.total_offers}</strong> deduplicated, active positive-bonus US checking, savings, brokerage, and credit card signup offers (combined headline value <strong>$${stats.total_headline_value_usd.toLocaleString("en-US")}</strong>; generated <code>${stats.generated_at}</code>).</p>
           <h2>Source Transparency &amp; Verification Freshness</h2>
           <p><strong>${stats.issuer_sourced_count} of ${stats.total_offers} (${stats.issuer_sourced_pct}%)</strong> active offers link directly to official issuer disclosures; the remaining <strong>${stats.aggregator_sourced_count}</strong> cite third-party trackers and are explicitly labeled with their source domain (never labeled "View Issuer Source").</p>
           <p><strong>${stats.fresh_verified_count}</strong> offers were verified within the last 30 days; <strong>${stats.stale_over_30d_count}</strong> offers older than 30 days carry an explicit <code>Stale (&gt;30d)</code> badge (oldest verification: <code>${stats.oldest_verified_date ?? "n/a"}</code>). Live verification age breakdown: 0–7d: ${stats.verification_age_histogram.days_0_7}, 8–30d: ${stats.verification_age_histogram.days_8_30}, 31–60d: ${stats.verification_age_histogram.days_31_60}, &gt;60d: ${stats.verification_age_histogram.days_over_60}.</p>
           <h2>Zero-Commission-Bias Ranking &amp; Headline Methodology</h2>
           <p>${escapeHtml(stats.headline_value_method)} Rankings and eligibility calculations are strictly algorithmic and merit-based — affiliate commissions never influence inclusion or ordering.</p>`,
        ),
      );
    }
    if (pathname === "/disclosure") {
      const liveAff = listAll().some((o) => Boolean(o.affiliate_url) || Boolean(env.AFFILIATE_URLS));
      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml(
          "FTC Affiliate Disclosure",
          publicUrl,
          basePath,
          `<h1>Advertiser &amp; FTC Affiliate Disclosure</h1>
           <p>${liveAff ? "Some Apply links (/go/:id) on Benefits City are affiliate links: we may earn a commission if you open an account through them, at no extra cost to you. Sponsored links are explicitly labeled Sponsored in both our web interface and JSON/MCP APIs." : "Apply links currently route directly to each issuer's own page or verified source page and earn us nothing. When affiliate links are enabled, they are labeled Sponsored across all web and API surfaces."}</p>
           <p>Commissions never influence which offers we list or how offers are ranked. Information only, not financial advice — always confirm current terms directly with the financial institution before applying.</p>`,
        ),
      );
    }
    if (pathname === "/privacy") {
      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml(
          "Privacy Policy",
          publicUrl,
          basePath,
          `<h1>Privacy Policy</h1>
           <p>Benefits City (Parmanand LLC) requires no user account, login, or personal financial credentials to browse offers or call our public REST and MCP endpoints. Anonymous aggregate traffic metrics are logged to measure API reliability. Outcome reports reject PII at ingest and hash reporter keys daily.</p>
           <p>When you click an outbound /go/:id link to a financial institution or affiliate partner, that third party's privacy policy and cookies apply.</p>`,
        ),
      );
    }
    const detailMatch = pathname.match(/^\/bonuses\/([A-Za-z0-9_-]+)$/);
    if (detailMatch) {
      const canonical = resolveSlugRedirect(detailMatch[1]);
      if (canonical) {
        return Response.redirect(`${url.origin}${basePath}/bonuses/${canonical}`, 301);
      }
      const rawOffer = getBonusById(detailMatch[1]);
      if (!rawOffer) return respond(404, "text/html; charset=utf-8", renderAgentNativeHtml("Not Found", publicUrl, basePath, "<h1>404 Not Found</h1>"));
      const offer = toPublic(rawOffer);
      const expiryLabel = offer.expiry_date ? `Expires ${escapeHtml(offer.expiry_date)}` : "No published end date";
      const staleBadge = offer.is_stale ? ` <span class="badge-stale">Stale (&gt;30d)</span>` : "";
      const cardDetails =
        offer.bonus_type === "credit_card"
          ? `<p><strong>Annual fee:</strong> ${offer.annual_fee_usd != null ? `$${offer.annual_fee_usd}` : "See issuer"}${offer.points_valuation_cents != null ? ` · <strong>Valuation basis:</strong> ${offer.points_valuation_cents}¢/pt` : ""}</p>`
          : "";
      const eligHtml =
        offer.eligibility && offer.eligibility.issuer_rules.length > 0
          ? `<h2>Eligibility Rules</h2><ul>${offer.eligibility.issuer_rules.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>`
          : "";
      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml(
          `${offer.bank_or_issuer} ${offer.product_name}`,
          publicUrl,
          basePath,
          `<h1>${escapeHtml(offer.bank_or_issuer)} — ${escapeHtml(offer.product_name)}</h1>
           <p><strong>$${offer.bonus_amount_usd.toLocaleString("en-US")}</strong> · Verified ${escapeHtml(offer.last_verified_date ?? "n/a")}${staleBadge} · ${expiryLabel} · Source type: <code>${escapeHtml(offer.source_type)}</code></p>
           ${cardDetails}
           <h2>Requirements</h2>
           <ul>${offer.requirements.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
           ${eligHtml}
           <p><a href="${basePath}/api/bonuses/${escapeHtml(offer.id)}">Raw JSON</a>${sourceLinkHtml(offer.source_url)}</p>`,
        ),
      );
    }

    return respond(404, "text/html; charset=utf-8", renderAgentNativeHtml("Not Found", publicUrl, basePath, "<h1>404 Not Found</h1>"));
  },
};
