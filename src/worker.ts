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
  d1RecordIntentEvent,
  d1RecordTraffic,
  d1RedeemAgentCredits,
  d1ReportOutcome,
  d1SaveDecision,
  d1SubmitCandidate,
  sanitizeIntentQuerySummary,
  type D1DatabaseLike,
  type IntentPaymentOutcome,
  type IntentProtocol,
  type IntentStage,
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

function countRestBody(body: unknown): number | null {
  if (Array.isArray(body)) return body.length;
  if (body && typeof body === "object") {
    const o = body as Record<string, unknown>;
    if (Array.isArray(o.bonuses)) return o.bonuses.length;
    if (Array.isArray(o.offers)) return o.offers.length;
    if (Array.isArray(o.results)) return o.results.length;
    if (Array.isArray(o.data)) return o.data.length;
  }
  return null;
}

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

function issuerMonogram(issuer: string): string {
  const words = issuer
    .replace(/[^A-Za-z ]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w && !/^(of|the|and|&)$/i.test(w));
  if (words.length === 0) return issuer.slice(0, 2).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function kindLabel(bonusType: string, productName: string): string {
  if (/business/i.test(productName)) return bonusType === "credit_card" ? "business card" : "business account";
  if (bonusType === "credit_card") return "credit card";
  if (bonusType === "savings") return "savings";
  if (bonusType === "brokerage") return "brokerage";
  return "bank account";
}

function statesSummary(states: string | string[]): string {
  if (states === "nationwide") return "Nationwide";
  if (Array.isArray(states)) {
    return states.length > 6 ? `${states.length} states` : states.join(", ");
  }
  return "Nationwide";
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
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='22' fill='%234F46E5'/><text x='50' y='68' font-size='52' text-anchor='middle' fill='white' font-family='monospace' font-weight='bold'>B</text></svg>" />
  <link rel="alternate" type="application/json" href="${escapeHtml(publicUrl)}/api/bonuses.json" />
  <link rel="describedby" type="text/plain" href="${escapeHtml(publicUrl)}/llms.txt" />
  <style>
    .meta-muted { color: var(--muted); font-size: 13.5px; margin: 0 0 18px; }
    .agent-hero p code { background: rgba(255,255,255,0.1); color: var(--mint); }
    .badge-stale { display: inline-block; padding: 2px 8px; border-radius: 999px; background: var(--warn-soft); color: var(--warn); border: 1px solid #e8cfae; font-family: var(--mono); font-size: 11px; font-weight: 600; white-space: nowrap; }
    .badge-src { display: inline-block; padding: 2px 8px; border-radius: 999px; background: var(--bg-soft); color: var(--muted); font-family: var(--mono); font-size: 11px; font-weight: 600; white-space: nowrap; }
    .badge-src-issuer { background: var(--mint-soft); color: var(--mint-deep); }
    .offer-badges { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .data-table-wrap { overflow-x: auto; margin: 20px 0; background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); }
    table.data-table { width: 100%; border-collapse: collapse; table-layout: auto; font-size: 14.5px; }
    table.data-table th, table.data-table td { border-bottom: 1px solid var(--line); padding: 12px 16px; text-align: left; vertical-align: top; color: var(--ink); }
    table.data-table tr:last-child td { border-bottom: 0; }
    table.data-table th { background: var(--bg-warm); color: var(--ink); font-size: 12.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; }
    table.data-table code { font-family: var(--mono); font-size: 12.5px; background: var(--bg-soft); padding: 2px 6px; border-radius: 5px; color: var(--ink); }
  </style>
</head>
<body>
  <header class="nav">
    <div class="wrap nav-inner">
      <a class="brand" href="${bp("/")}">
        <span class="brand-mark">B</span>
        <span>Benefits City<small>financial opportunity intelligence for AI agents</small></span>
      </a>
      <nav class="nav-links">
        <a href="${bp("/bonuses")}">Registry</a>
        <a href="${bp("/agents")}">Agent Spec</a>
        <a href="${bp("/pricing")}">Pricing</a>
        <a href="${bp("/about")}">About</a>
        <a href="${bp("/api/bonuses.json")}">JSON Feed</a>
      </nav>
      <a class="btn nav-cta" href="${bp("/agents")}">Connect Agent &rarr;</a>
    </div>
  </header>
  <main>${bodyHtml}</main>
  <footer class="footer">
    <div class="wrap">
      <div class="footer-grid">
        <div class="blurb">
          <a class="brand" href="${bp("/")}"><span class="brand-mark">B</span><span>Benefits City</span></a>
          <p>Financial opportunity intelligence layer for autonomous AI agents — deduplicated, source-attributed, and zero-sponsored. Operated by Parmanand LLC.</p>
        </div>
        <div>
          <h4>Registry</h4>
          <ul>
            <li><a href="${bp("/bonuses")}">Opportunity Index</a></li>
            <li><a href="${bp("/agents")}">MCP &amp; Agent Spec</a></li>
            <li><a href="${bp("/pricing")}">Pricing &amp; x402 API</a></li>
            <li><a href="${bp("/api/stats")}">Live Audit Stats</a></li>
          </ul>
        </div>
        <div>
          <h4>Machine Surface</h4>
          <ul>
            <li><a href="${bp("/api/bonuses.json")}">JSON Feed</a></li>
            <li><a href="${bp("/api/bonuses?limit=20")}">REST List API</a></li>
            <li><a href="${bp("/openapi.json")}">OpenAPI 3.1</a></li>
            <li><a href="${bp("/llms.txt")}">llms.txt</a></li>
            <li><a href="${bp("/.well-known/x402.json")}">x402 v2 Spec</a></li>
            <li><a href="${bp("/.well-known/mcp/server-card.json")}">MCP Server Card</a></li>
          </ul>
        </div>
        <div>
          <h4>Trust &amp; Policy</h4>
          <ul>
            <li><a href="${bp("/about")}">About &amp; Methodology</a></li>
            <li><a href="${bp("/disclosure")}">FTC Affiliate Disclosure</a></li>
            <li><a href="${bp("/privacy")}">Privacy Policy</a></li>
          </ul>
        </div>
      </div>
      <div class="footer-bottom">
        <span>&copy; 2026 Parmanand LLC &middot; AI Agent City</span>
        <span>Cloudflare Workers + D1 &middot; zero sponsored placements</span>
      </div>
    </div>
  </footer>
</body>
</html>`;
}

function sourceLinkHtml(sourceUrl: string | null, withDot = true): string {
  if (!sourceUrl) return "";
  const { source_type, source_domain } = classifySourceUrl(sourceUrl);
  const label =
    source_type === "issuer"
      ? "View Issuer Source"
      : `View Source (${source_domain ?? "external"})`;
  const prefix = withDot ? " &middot; " : "";
  return `${prefix}<a href="${escapeHtml(sourceUrl)}" rel="nofollow noopener noreferrer" target="_blank">${escapeHtml(label)}</a>`;
}

function renderCatalogHtml(publicUrl: string, basePath: string, query: URLSearchParams): string {
  const type = query.get("type") || undefined;
  const state = query.get("state") || undefined;
  const q = query.get("q") || undefined;
  const minRaw = query.get("min");
  const minBonus = minRaw && /^\d+(\.\d+)?$/.test(minRaw) ? Number(minRaw) : undefined;
  const ddRaw = query.get("dd");
  const ddReq = ddRaw === "true" || ddRaw === "yes" ? true : ddRaw === "false" || ddRaw === "no" ? false : undefined;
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
  const hasFilters = Boolean(type || state || q || minBonus != null || ddReq != null || sort !== "value");

  const cardsHtml = offers
    .map((raw) => {
      const o = toPublic(raw);
      const isCard = o.bonus_type === "credit_card";
      const expiryLabel = o.expiry_date ? `Expires ${escapeHtml(o.expiry_date)}` : "No published end date";
      const staleBadge = o.is_stale ? `<span class="badge-stale">Stale (&gt;30d)</span>` : "";
      const srcBadge = `<span class="badge-src${o.source_type === "issuer" ? " badge-src-issuer" : ""}">${o.source_type === "issuer" ? "Issuer source" : `Aggregator: ${escapeHtml(o.source_domain ?? "external")}`}</span>`;
      const feeBadge =
        isCard
          ? `<span class="badge">Fee: ${o.annual_fee_usd != null ? `$${o.annual_fee_usd}` : "See issuer"}${o.points_valuation_cents != null ? ` &middot; ${o.points_valuation_cents}¢/pt` : ""}</span>`
          : "";
      const reqItems = (o.requirements ?? [])
        .slice(0, 2)
        .map((r) => `<li>${escapeHtml(r)}</li>`)
        .join("");
      return `<article class="offer" data-offer-id="${escapeHtml(o.id)}" data-type="${escapeHtml(o.bonus_type)}" data-source-type="${escapeHtml(o.source_type)}">
        <div class="offer-top">
          <span class="offer-tile" aria-hidden="true">${escapeHtml(issuerMonogram(o.bank_or_issuer))}</span>
          <span class="offer-kind">${escapeHtml(kindLabel(o.bonus_type, o.product_name))}</span>
        </div>
        <div class="offer-hero">$${o.bonus_amount_usd.toLocaleString("en-US")}<small>${isCard ? "est. value" : "cash bonus"}</small></div>
        <div class="offer-name"><a href="${basePath}/bonuses/${escapeHtml(o.id)}">${escapeHtml(o.bank_or_issuer)} &middot; ${escapeHtml(o.product_name)}</a></div>
        <div>
          <ul class="offer-reqs">${reqItems}</ul>
          <div class="offer-badges" style="margin-top:10px">
            <span class="badge">${expiryLabel}</span>
            ${feeBadge}
            ${staleBadge}
            ${srcBadge}
          </div>
        </div>
        <div>
          <div class="offer-machine">
            <span class="offer-id">${escapeHtml(o.id)}</span>
            <span><a href="${basePath}/api/bonuses/${escapeHtml(o.id)}">JSON</a></span>
          </div>
          <div class="offer-stamp" style="margin-top:10px">
            <span>${sourceLinkHtml(o.source_url, false) || "Source on file"}</span>
            <span>Verified ${escapeHtml(o.last_verified_date ?? "n/a")}</span>
          </div>
        </div>
      </article>`;
    })
    .join("\n");

  const resultsBlock = offers.length
    ? `<div class="offer-grid">${cardsHtml}</div>`
    : `<div class="empty"><p><strong>No exact match${q ? ` for &ldquo;${escapeHtml(q)}&rdquo;` : ""}</strong> in the active catalog.</p><p>Try a broader issuer name, clear filters, or inspect <a href="${basePath}/api/bonuses.json"><code>/api/bonuses.json</code></a>.</p><p style="margin-top:16px"><a class="btn btn-ghost" href="${basePath}/bonuses">Reset filters</a></p></div>`;

  const filterForm = `<div class="filters">
    <form method="get" action="${basePath}/bonuses">
      <div class="field" style="flex:1 1 200px">
        <label for="f-q">Search</label>
        <input id="f-q" type="search" name="q" value="${escapeHtml(q ?? "")}" placeholder="Chase, Amex, Sapphire..." />
      </div>
      <div class="field">
        <label for="f-type">Category</label>
        <select id="f-type" name="type">
          <option value="">All categories</option>
          <option value="bank_account"${type === "bank_account" ? " selected" : ""}>Bank Account</option>
          <option value="credit_card"${type === "credit_card" ? " selected" : ""}>Credit Card</option>
          <option value="savings"${type === "savings" ? " selected" : ""}>Savings</option>
          <option value="brokerage"${type === "brokerage" ? " selected" : ""}>Brokerage</option>
        </select>
      </div>
      <div class="field">
        <label for="f-state">State</label>
        <input id="f-state" type="text" name="state" value="${escapeHtml(state ?? "")}" placeholder="GA" maxlength="2" size="4" style="text-transform:uppercase;width:84px" />
      </div>
      <div class="field">
        <label for="f-min">Min ($)</label>
        <input id="f-min" type="number" name="min" min="0" step="50" value="${minBonus != null ? String(minBonus) : ""}" placeholder="0" style="width:104px" />
      </div>
      <div class="field">
        <label for="f-dd">Direct Deposit</label>
        <select id="f-dd" name="dd">
          <option value="">Any</option>
          <option value="true"${ddReq === true ? " selected" : ""}>Required</option>
          <option value="false"${ddReq === false ? " selected" : ""}>Not required</option>
        </select>
      </div>
      <div class="field">
        <label for="f-sort">Sort (global)</label>
        <select id="f-sort" name="sort">
          <option value="value"${sort === "value" ? " selected" : ""}>Highest bonus</option>
          <option value="expiry"${sort === "expiry" ? " selected" : ""}>Expiring soon</option>
          <option value="verified"${sort === "verified" ? " selected" : ""}>Recently verified</option>
        </select>
      </div>
      <div class="field" style="flex-direction:row;gap:8px">
        <button class="btn" type="submit">Apply</button>
        ${hasFilters ? `<a class="btn btn-ghost" href="${basePath}/bonuses">Reset</a>` : ""}
      </div>
    </form>
  </div>`;

  return renderAgentNativeHtml(
    "Verified Financial Opportunity Registry",
    publicUrl,
    basePath,
    `<section class="agent-hero">
      <div class="wrap">
        <div class="eyebrow">Financial Opportunity Intelligence Layer &middot; Zero Sponsored Placements</div>
        <h1>Benefits City — Agent-Native Financial Opportunity Registry</h1>
        <p>Deduplicated, source-attributed US bank, savings, brokerage, and credit card signup offers built for autonomous AI agents. Connect directly via <code>POST ${escapeHtml(publicUrl)}/mcp</code> or <code>GET ${escapeHtml(publicUrl)}/api/bonuses.json</code>.</p>
        <div class="hero-ctas" style="margin-top:24px;margin-bottom:28px">
          <a class="btn" href="${basePath}/api/bonuses.json">Open JSON Feed &rarr;</a>
          <a class="btn btn-dark-outline" href="${basePath}/agents">Connect MCP (${WORKER_MCP_TOOLS.length} tools)</a>
          <a class="btn btn-dark-outline" href="${basePath}/pricing">Pricing &amp; x402 v2</a>
          <a class="btn btn-dark-outline" href="${basePath}/api/stats">Live Audit Stats</a>
        </div>
        <div class="stat-row">
          <div class="stat"><div class="v mint">${offers.length}</div><div class="k">${hasFilters ? "matching offers" : "active deduplicated offers"}</div><div class="n">${stats.total_offers} total in registry</div></div>
          <div class="stat"><div class="v">$${filteredVal.toLocaleString("en-US")}</div><div class="k">combined headline value</div><div class="n">excludes $0 &amp; expired</div></div>
          <div class="stat"><div class="v">${stats.issuer_sourced_pct}%</div><div class="k">direct issuer-sourced</div><div class="n">${stats.fresh_verified_count} fresh (&le;30d) &middot; ${stats.stale_over_30d_count} stale</div></div>
          <div class="stat"><div class="v">${WORKER_MCP_TOOLS.length} MCP &middot; 3 x402</div><div class="k">agent protocol surface</div><div class="n">Cloudflare Workers + D1</div></div>
        </div>
      </div>
    </section>
    <div class="wrap" style="padding-top:28px;padding-bottom:48px">
      ${filterForm}
      <p class="result-count">Showing ${offers.length} of ${stats.total_offers} deduplicated active offers &middot; global sort: ${escapeHtml(sort)} &middot; ${stats.issuer_sourced_pct}% direct issuer-sourced &middot; ${stats.fresh_verified_count} verified within 30 days</p>
      <p class="meta-muted">Headline value methodology: ${escapeHtml(stats.headline_value_method)} Excludes $0/no-bonus and expired offers.</p>
      ${resultsBlock}
    </div>`,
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

type IntentLogger = (opts: {
  stage: IntentStage;
  protocol: IntentProtocol;
  action: string;
  querySummary?: string | null;
  resultCount?: number | null;
  httpStatus?: number;
  paymentOutcome?: IntentPaymentOutcome | null;
}) => void;

async function handleWorkerMcp(req: Request, env: WorkerEnv, publicUrl: string, logIntent: IntentLogger): Promise<Response> {
  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    return respondJson(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const id = payload.id ?? null;
  const method = String(payload.method ?? "");

  if (method === "initialize") {
    logIntent({ stage: "discovery", protocol: "mcp", action: "mcp:initialize", paymentOutcome: "free" });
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
    logIntent({ stage: "discovery", protocol: "mcp", action: "mcp:tools/list", resultCount: WORKER_MCP_TOOLS.length, paymentOutcome: "free" });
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
      let stage: IntentStage = "lookup";
      let querySummary: string | null = null;
      let resultCount: number | null = null;
      if (name === "search_bonuses") {
        const results = searchBonuses({
          bonus_type: args.bonus_type as "bank_account" | "savings" | "credit_card" | "brokerage" | undefined,
          state: typeof args.state === "string" ? args.state : undefined,
          min_bonus_amount_usd: typeof args.min_bonus_amount_usd === "number" ? args.min_bonus_amount_usd : undefined,
          direct_deposit_required: typeof args.direct_deposit_required === "boolean" ? args.direct_deposit_required : undefined,
          query: typeof args.query === "string" ? args.query : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        }).map(toPublic);
        querySummary = sanitizeIntentQuerySummary({
          type: typeof args.bonus_type === "string" ? args.bonus_type : undefined,
          state: typeof args.state === "string" ? args.state : undefined,
          min: typeof args.min_bonus_amount_usd === "number" ? args.min_bonus_amount_usd : undefined,
          dd: typeof args.direct_deposit_required === "boolean" ? args.direct_deposit_required : undefined,
          q: typeof args.query === "string" ? args.query : undefined,
        });
        resultCount = results.length;
        data = results;
      } else if (name === "get_bonus") {
        const offerId = String(args.id ?? "");
        const b = getBonusById(offerId);
        querySummary = sanitizeIntentQuerySummary({ offer: offerId });
        resultCount = b ? 1 : 0;
        data = b ? toPublic(b) : { error: "not_found" };
      } else if (name === "expiring_soon") {
        const days = typeof args.days === "number" ? args.days : 30;
        const results = expiringSoon(days).map(toPublic);
        querySummary = sanitizeIntentQuerySummary({ days });
        resultCount = results.length;
        data = results;
      } else if (name === "compare_bonuses") {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        const sp = new URLSearchParams({ ids: ids.join(",") });
        const compared = restCompare(sp).body;
        querySummary = sanitizeIntentQuerySummary({ ids: ids.slice(0, 4).join(",") });
        resultCount = countRestBody(compared);
        data = compared;
      } else if (name === "optimize_bonus_stack") {
        stage = "decision";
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
        querySummary = sanitizeIntentQuerySummary({
          state: typeof args.state === "string" ? args.state : undefined,
          cash: typeof args.available_cash_usd === "number" ? args.available_cash_usd : undefined,
          dd: typeof args.has_direct_deposit === "boolean" ? args.has_direct_deposit : undefined,
        });
        resultCount = res.selected_plan.length;
        data = res;
      } else if (name === "report_outcome") {
        stage = "loop_closing";
        querySummary = sanitizeIntentQuerySummary({
          offer: typeof args.offer_id === "string" ? args.offer_id : undefined,
          outcome: typeof args.outcome_type === "string" ? args.outcome_type : undefined,
        });
        data = await d1ReportOutcome(env.DB, args, "mcp-worker");
      } else if (name === "submit_opportunity_candidate") {
        stage = "loop_closing";
        querySummary = sanitizeIntentQuerySummary({
          issuer: typeof args.bank_or_issuer === "string" ? args.bank_or_issuer : undefined,
          type: typeof args.bonus_type === "string" ? args.bonus_type : undefined,
        });
        data = await d1SubmitCandidate(env.DB, args);
      } else if (name === "get_opportunity_graph") {
        data = await d1GetOpportunityGraphSummary(env.DB);
      } else if (name === "get_coverage_score") {
        stage = "discovery";
        data = coverageScore();
      } else if (name === "get_agent_traffic") {
        stage = "discovery";
        data = await d1GetTrafficMeter(env.DB);
      } else if (name === "benefits_api_docs") {
        stage = "discovery";
        data = { public_url: publicUrl, mcp: `${publicUrl}/mcp`, openapi: `${publicUrl}/openapi.json`, llms_txt: `${publicUrl}/llms.txt`, x402: `${publicUrl}/.well-known/x402.json` };
      } else if (name === "monitor_changes") {
        const sinceDate = typeof args.since === "string" ? args.since : undefined;
        const afterSnapshotId = typeof args.after_snapshot_id === "number" ? args.after_snapshot_id : undefined;
        const decisionId = typeof args.decision_id === "string" ? args.decision_id : undefined;
        const delta = await d1GetMaterialChanges(env.DB, { sinceDate, afterSnapshotId, decisionId });
        querySummary = sanitizeIntentQuerySummary({ since: sinceDate, decision: decisionId });
        resultCount = delta.change_count;
        data = { ...delta, generated_at: new Date().toISOString(), catalog_built_at: BUNDLED_GENERATED_AT, active_offers: listAll().length };
      } else {
        return respondJson(200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
      }
      logIntent({ stage, protocol: "mcp", action: `mcp:${name}`, querySummary, resultCount, paymentOutcome: "free" });
      return respondJson(200, {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] },
      });
    } catch (err) {
      logIntent({ stage: "lookup", protocol: "mcp", action: `mcp:${name}`, httpStatus: 400, paymentOutcome: "error" });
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
    const rawUa = request.headers.get("user-agent") ?? "";
    const uaFamily = classifyUa(rawUa);
    const sessionKey = `${request.headers.get("cf-connecting-ip") ?? "anon"}|${rawUa.slice(0, 120)}`;
    const track = (kind: string, surface: string) => {
      const p = d1RecordTraffic(env.DB, kind, surface, uaFamily).catch(() => undefined);
      if (ctx) ctx.waitUntil(p);
    };
    const logIntent: IntentLogger = (opts) => {
      const p = d1RecordIntentEvent(env.DB, {
        sessionKey,
        agentFamily: uaFamily,
        stage: opts.stage,
        protocol: opts.protocol,
        action: opts.action,
        querySummary: opts.querySummary ?? null,
        resultCount: opts.resultCount ?? null,
        httpStatus: opts.httpStatus ?? 200,
        paymentOutcome: opts.paymentOutcome ?? null,
      }).catch(() => undefined);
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
      return handleWorkerMcp(request, env, publicUrl, logIntent);
    }

    /* POST /api/candidates */
    if (pathname === "/api/candidates" && request.method === "POST") {
      try {
        const body = (await request.json()) as Record<string, unknown>;
        const result = await d1SubmitCandidate(env.DB, body);
        track("api", "api/candidates:post");
        logIntent({
          stage: "loop_closing",
          protocol: "rest",
          action: "rest:/api/candidates",
          querySummary: sanitizeIntentQuerySummary({
            issuer: typeof body.bank_or_issuer === "string" ? body.bank_or_issuer : undefined,
            type: typeof body.bonus_type === "string" ? body.bonus_type : undefined,
          }),
          httpStatus: result.status === "queued_for_verification" ? 201 : 200,
          paymentOutcome: "free",
        });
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
        logIntent({
          stage: "loop_closing",
          protocol: "rest",
          action: "rest:/api/outcomes",
          querySummary: sanitizeIntentQuerySummary({
            offer: typeof body.offer_id === "string" ? body.offer_id : undefined,
            outcome: typeof body.outcome_type === "string" ? body.outcome_type : undefined,
          }),
          httpStatus: result.status === "recorded" ? 201 : 200,
          paymentOutcome: "free",
        });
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
          logIntent({ stage: "decision", protocol: "x402", action: `x402:${pathname}`, httpStatus: 200, paymentOutcome: "settled_credit" });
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
        logIntent({ stage: "decision", protocol: "x402", action: `x402:${pathname}`, httpStatus: 200, paymentOutcome: "settled_x402" });
        return respondJson(200, x402Res.data, {
          "cache-control": "no-store",
          "payment-response": x402Res.paymentResponseHeader,
          "x-benefits-payment-method": "x402",
        });
      }
      if (x402Res.kind === "challenge") {
        logIntent({ stage: "decision", protocol: "x402", action: `x402:${pathname}`, httpStatus: 402, paymentOutcome: "challenge_402" });
        return respondJson(402, x402Res.body, {
          "cache-control": "no-store",
          "payment-required": x402Res.paymentRequiredHeader,
          ...(x402Res.paymentResponseHeader ? { "payment-response": x402Res.paymentResponseHeader } : {}),
        });
      }
      logIntent({ stage: "decision", protocol: "x402", action: `x402:${pathname}`, httpStatus: x402Res.status, paymentOutcome: "error" });
      return respondJson(x402Res.status, x402Res.body, { "cache-control": "no-store" });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return respond(405, "text/plain; charset=utf-8", "method not allowed");
    }

    /* Core JSON APIs */
    if (pathname === "/api/bonuses.json") {
      track("api", "api/bonuses.json");
      const items = listAll().map(toPublic);
      logIntent({ stage: "discovery", protocol: "rest", action: "rest:/api/bonuses.json", resultCount: items.length, paymentOutcome: "free" });
      return respondJson(200, items);
    }
    if (pathname === "/api/bonuses") {
      track("api", "api/bonuses");
      const r = restList(url.searchParams);
      const count = countRestBody(r.body);
      logIntent({
        stage: "lookup",
        protocol: "rest",
        action: "rest:/api/bonuses",
        querySummary: sanitizeIntentQuerySummary({
          type: url.searchParams.get("bonus_type") ?? url.searchParams.get("type"),
          state: url.searchParams.get("state"),
          sort: url.searchParams.get("sort"),
          q: url.searchParams.get("q"),
        }),
        resultCount: count,
        httpStatus: r.status,
        paymentOutcome: "free",
      });
      return respondJson(r.status, r.body);
    }
    if (pathname === "/api/search") {
      track("api", "api/search");
      const r = restSearch(url.searchParams);
      const count = countRestBody(r.body);
      logIntent({
        stage: "lookup",
        protocol: "rest",
        action: "rest:/api/search",
        querySummary: sanitizeIntentQuerySummary({
          type: url.searchParams.get("bonus_type") ?? url.searchParams.get("type"),
          state: url.searchParams.get("state"),
          min: url.searchParams.get("min_bonus_amount_usd") ?? url.searchParams.get("min"),
          dd: url.searchParams.get("direct_deposit_required") ?? url.searchParams.get("dd"),
          q: url.searchParams.get("q") ?? url.searchParams.get("query"),
        }),
        resultCount: count,
        httpStatus: r.status,
        paymentOutcome: "free",
      });
      return respondJson(r.status, r.body);
    }
    if (pathname === "/api/expiring") {
      track("api", "api/expiring");
      const r = restExpiring(url.searchParams);
      const count = countRestBody(r.body);
      logIntent({
        stage: "lookup",
        protocol: "rest",
        action: "rest:/api/expiring",
        querySummary: sanitizeIntentQuerySummary({ days: url.searchParams.get("days") }),
        resultCount: count,
        httpStatus: r.status,
        paymentOutcome: "free",
      });
      return respondJson(r.status, r.body);
    }
    if (pathname === "/api/compare") {
      track("api", "api/compare");
      const r = restCompare(url.searchParams);
      const count = countRestBody(r.body);
      logIntent({
        stage: "lookup",
        protocol: "rest",
        action: "rest:/api/compare",
        querySummary: sanitizeIntentQuerySummary({ ids: url.searchParams.get("ids") }),
        resultCount: count,
        httpStatus: r.status,
        paymentOutcome: "free",
      });
      return respondJson(r.status, r.body);
    }
    const apiIdMatch = pathname.match(/^\/api\/bonuses\/([A-Za-z0-9_-]+)$/);
    if (apiIdMatch) {
      const canonical = resolveSlugRedirect(apiIdMatch[1]);
      if (canonical) {
        return Response.redirect(`${url.origin}${basePath}/api/bonuses/${canonical}`, 301);
      }
      const r = restById(apiIdMatch[1]);
      logIntent({
        stage: "lookup",
        protocol: "rest",
        action: "rest:/api/bonuses/:id",
        querySummary: sanitizeIntentQuerySummary({ offer: apiIdMatch[1] }),
        resultCount: r.status === 200 ? 1 : 0,
        httpStatus: r.status,
        paymentOutcome: "free",
      });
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
    if (pathname === "/llms.txt") {
      logIntent({ stage: "discovery", protocol: "rest", action: "discovery:/llms.txt", paymentOutcome: "free" });
      return respond(200, "text/plain; charset=utf-8", workerLlmsText(publicUrl));
    }
    if (pathname === "/llms-full.txt") {
      logIntent({ stage: "discovery", protocol: "rest", action: "discovery:/llms-full.txt", paymentOutcome: "free" });
      return respond(200, "text/plain; charset=utf-8", workerLlmsFullText(publicUrl));
    }
    if (pathname === "/openapi.json") {
      logIntent({ stage: "discovery", protocol: "rest", action: "discovery:/openapi.json", paymentOutcome: "free" });
      return respondJson(200, openapiJson(publicUrl));
    }
    if (pathname === "/server.json" || pathname === "/.well-known/mcp.json") {
      logIntent({ stage: "discovery", protocol: "rest", action: `discovery:${pathname}`, paymentOutcome: "free" });
      return respondJson(200, serverJson(publicUrl));
    }
    if (pathname === "/.well-known/mcp/server-card.json") {
      logIntent({ stage: "discovery", protocol: "rest", action: "discovery:/.well-known/mcp/server-card.json", paymentOutcome: "free" });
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
      logIntent({ stage: "discovery", protocol: "rest", action: "discovery:/.well-known/x402.json", paymentOutcome: "free" });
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
      logIntent({
        stage: "decision",
        protocol: "html",
        action: "html:/go/:id",
        querySummary: sanitizeIntentQuerySummary({ offer: goMatch[1] }),
        resultCount: 1,
        httpStatus: 302,
        paymentOutcome: "free",
      });
      return Response.redirect(dest, 302);
    }

    /* Agent-native HTML surfaces */
    if (pathname === "/" || pathname === "/bonuses") {
      track("page", pathname);
      return respond(200, "text/html; charset=utf-8", renderCatalogHtml(publicUrl, basePath, url.searchParams));
    }
    if (pathname === "/agents" || pathname === "/docs") {
      const toolCards = WORKER_MCP_TOOLS.map(
        (t) => `<div class="tool-doc"><h3>${escapeHtml(t.name)}</h3><p>${escapeHtml(t.description)}</p></div>`,
      ).join("\n");
      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml(
          "Agent Specification",
          publicUrl,
          basePath,
          `<section class="agent-hero">
            <div class="wrap">
              <div class="eyebrow">MCP Streamable HTTP &middot; REST &middot; x402 v2</div>
              <h1>Agent Specification &amp; ${WORKER_MCP_TOOLS.length} MCP Tools</h1>
              <p>Connect autonomous AI agents directly to Benefits City with zero API keys for discovery and USDC on Base (x402 v2) for paid optimization and delta feeds.</p>
            </div>
          </section>
          <section class="section-tight">
            <div class="wrap">
              <div class="split">
                <div class="panel">
                  <h3><span class="tag tag-agent">MCP</span> One-line connect</h3>
                  <pre class="code">claude mcp add --transport http benefits-city ${escapeHtml(publicUrl)}/mcp</pre>
                  <p style="margin-top:12px">JSON-RPC 2.0 Streamable HTTP at <code>POST ${escapeHtml(publicUrl)}/mcp</code> &middot; <a href="${basePath}/.well-known/mcp/server-card.json">Server Card</a></p>
                </div>
                <div class="panel">
                  <h3><span class="tag tag-agent">REST</span> Machine entrypoints</h3>
                  <ul>
                    <li><a href="${basePath}/api/bonuses.json"><code>GET /api/bonuses.json</code></a> — full active catalog</li>
                    <li><a href="${basePath}/api/bonuses?limit=20"><code>GET /api/bonuses</code></a> — paginated REST list</li>
                    <li><a href="${basePath}/api/stats"><code>GET /api/stats</code></a> — live audit &amp; freshness stats</li>
                    <li><a href="${basePath}/openapi.json"><code>GET /openapi.json</code></a> — OpenAPI 3.1 contract</li>
                    <li><a href="${basePath}/.well-known/x402.json"><code>GET /.well-known/x402.json</code></a> — x402 v2 routes</li>
                  </ul>
                </div>
              </div>
              <h2 style="margin-top:36px">MCP Tools (${WORKER_MCP_TOOLS.length})</h2>
              <div style="margin-top:14px">${toolCards}</div>
              <h2 style="margin-top:36px">llms.txt</h2>
              <div class="codeblock"><pre class="code">${escapeHtml(workerLlmsText(publicUrl))}</pre></div>
            </div>
          </section>`,
        ),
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
          `<section class="agent-hero">
            <div class="wrap">
              <div class="eyebrow">x402 v2 &middot; USDC on Base &middot; Zero API Keys</div>
              <h1>Benefits City — Pricing &amp; x402 API</h1>
              <p>Public discovery feeds, search, comparison, and all ${WORKER_MCP_TOOLS.length} MCP tools are free with no API key. Paid x402 v2 endpoints settle in USDC on Base or via earned agent credits.</p>
            </div>
          </section>
          <section class="section-tight">
            <div class="wrap">
              <div class="x402-grid">
                <div class="x402-card"><div class="x402-price">Free ($0)</div><div class="mono" style="font-size:12.5px">Discovery &amp; ${WORKER_MCP_TOOLS.length} MCP Tools</div><p style="color:var(--muted);font-size:14px;margin:4px 0 0">Full catalog, search, comparison, audit stats, and stateless MCP without auth.</p></div>
                <div class="x402-card"><div class="x402-price">$0.10 USDC</div><div class="mono" style="font-size:12.5px">POST /api/x402/optimize &middot; GET /api/x402/catalog</div><p style="color:var(--muted);font-size:14px;margin:4px 0 0">180-day net-APY portfolio optimizer or full enriched catalog snapshot (or 2 credits).</p></div>
                <div class="x402-card"><div class="x402-price">$0.05 USDC</div><div class="mono" style="font-size:12.5px">GET /api/x402/delta</div><p style="color:var(--muted);font-size:14px;margin:4px 0 0">Structured freshness &amp; material change delta feed for agent caches (or 1 credit).</p></div>
              </div>
              <div class="data-table-wrap">
                <table class="data-table">
                  <thead><tr><th>Endpoint</th><th>Method</th><th>Price</th><th>What it returns</th></tr></thead>
                  <tbody>
                    <tr><td><code>/api/bonuses.json</code>, <code>/api/bonuses</code>, <code>/api/search</code>, <code>/api/stats</code>, <code>/mcp</code></td><td>GET / POST</td><td><strong>Free ($0)</strong></td><td>Full deduplicated catalog, search, comparison, audit stats, and ${WORKER_MCP_TOOLS.length} MCP tools</td></tr>
                    <tr><td><code>/api/x402/optimize</code></td><td>POST</td><td><strong>$0.10 USDC</strong> (or 2 credits)</td><td>Deterministic 180-day net-APY portfolio optimizer (up to 10 ranked offers)</td></tr>
                    <tr><td><code>/api/x402/catalog</code></td><td>GET</td><td><strong>$0.10 USDC</strong> (or 2 credits)</td><td>Full enriched catalog snapshot with provenance metadata</td></tr>
                    <tr><td><code>/api/x402/delta</code></td><td>GET</td><td><strong>$0.05 USDC</strong> (or 1 credit)</td><td>Structured freshness &amp; change delta feed (?since=YYYY-MM-DD)</td></tr>
                  </tbody>
                </table>
              </div>
              <p class="meta-muted">Machine-readable specs: <a href="${basePath}/.well-known/x402.json"><code>/.well-known/x402.json</code></a> &middot; <a href="${basePath}/pricing.md"><code>/pricing.md</code></a></p>
            </div>
          </section>`,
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
          `<div class="wrap">
            <div class="page-head">
              <h1>About Benefits City &amp; Editorial Methodology</h1>
              <p>Independent US financial opportunity directory and structured data index operated by Parmanand LLC.</p>
            </div>
            <div class="prose">
              <p>Benefits City covers <strong>${stats.total_offers}</strong> deduplicated, active positive-bonus US checking, savings, brokerage, and credit card signup offers (combined headline value <strong>$${stats.total_headline_value_usd.toLocaleString("en-US")}</strong>; generated <code>${stats.generated_at}</code>).</p>
              <h2>Source Transparency &amp; Verification Freshness</h2>
              <p><strong>${stats.issuer_sourced_count} of ${stats.total_offers} (${stats.issuer_sourced_pct}%)</strong> active offers link directly to official issuer disclosures; the remaining <strong>${stats.aggregator_sourced_count}</strong> cite third-party trackers and are explicitly labeled with their source domain (never labeled "View Issuer Source").</p>
              <p><strong>${stats.fresh_verified_count}</strong> offers were verified within the last 30 days; <strong>${stats.stale_over_30d_count}</strong> offers older than 30 days carry an explicit <span class="badge-stale">Stale (&gt;30d)</span> badge (oldest verification: <code>${stats.oldest_verified_date ?? "n/a"}</code>).</p>
              <div class="data-table-wrap">
                <table class="data-table">
                  <thead><tr><th>Verification Age</th><th>Offers</th></tr></thead>
                  <tbody>
                    <tr><td>0–7 days</td><td><strong>${stats.verification_age_histogram.days_0_7}</strong></td></tr>
                    <tr><td>8–30 days</td><td><strong>${stats.verification_age_histogram.days_8_30}</strong></td></tr>
                    <tr><td>31–60 days (stale)</td><td><strong>${stats.verification_age_histogram.days_31_60}</strong></td></tr>
                    <tr><td>&gt;60 days (stale)</td><td><strong>${stats.verification_age_histogram.days_over_60}</strong></td></tr>
                  </tbody>
                </table>
              </div>
              <h2>Zero-Commission-Bias Ranking &amp; Headline Methodology</h2>
              <p>${escapeHtml(stats.headline_value_method)} Rankings and eligibility calculations are strictly algorithmic and merit-based — affiliate commissions never influence inclusion or ordering.</p>
            </div>
            <div style="height:40px"></div>
          </div>`,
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
          `<div class="wrap">
            <div class="page-head">
              <h1>Advertiser &amp; FTC Affiliate Disclosure</h1>
              <p>How Benefits City handles outbound links and editorial independence.</p>
            </div>
            <div class="prose">
              <div class="disclosure-box">
                <h3>Current status</h3>
                <p>${liveAff ? "Some Apply links (/go/:id) on Benefits City are affiliate links: we may earn a commission if you open an account through them, at no extra cost to you. Sponsored links are explicitly labeled Sponsored in both our web interface and JSON/MCP APIs." : "Apply links currently route directly to each issuer's own page or verified source page and earn us nothing. When affiliate links are enabled, they are labeled Sponsored across all web and API surfaces."}</p>
              </div>
              <p>Commissions never influence which offers we list or how offers are ranked. Information only, not financial advice — always confirm current terms directly with the financial institution before applying.</p>
            </div>
            <div style="height:40px"></div>
          </div>`,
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
          `<div class="wrap">
            <div class="page-head">
              <h1>Privacy Policy</h1>
              <p>Zero-PII architecture for autonomous agents and human visitors.</p>
            </div>
            <div class="prose">
              <p>Benefits City (Parmanand LLC) requires no user account, login, or personal financial credentials to browse offers or call our public REST and MCP endpoints. Anonymous aggregate traffic metrics are logged to measure API reliability. Outcome reports reject PII at ingest and hash reporter keys daily.</p>
              <p>When you click an outbound <code>/go/:id</code> link to a financial institution or affiliate partner, that third party's privacy policy and cookies apply.</p>
            </div>
            <div style="height:40px"></div>
          </div>`,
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
      if (!rawOffer) {
        return respond(
          404,
          "text/html; charset=utf-8",
          renderAgentNativeHtml(
            "Not Found",
            publicUrl,
            basePath,
            `<div class="wrap"><div class="notfound"><h1>404</h1><p>Offer not found.</p><p><a class="btn" href="${basePath}/bonuses">Back to Registry</a></p></div></div>`,
          ),
        );
      }
      const offer = toPublic(rawOffer);
      const isCard = offer.bonus_type === "credit_card";
      const expiryLabel = offer.expiry_date ? `Expires ${escapeHtml(offer.expiry_date)}` : "No published end date";
      const staleBadge = offer.is_stale ? ` <span class="badge-stale">Stale (&gt;30d)</span>` : "";
      const srcBadge = `<span class="badge-src${offer.source_type === "issuer" ? " badge-src-issuer" : ""}">${offer.source_type === "issuer" ? "Issuer source" : `Aggregator: ${escapeHtml(offer.source_domain ?? "external")}`}</span>`;
      const cardFacts = isCard
        ? `<div class="fact"><div class="k">Annual fee:</div><div class="v">${offer.annual_fee_usd != null ? (offer.annual_fee_usd === 0 ? "$0" : `$${offer.annual_fee_usd}`) : "See issuer"}</div></div>
           ${offer.points_valuation_cents != null ? `<div class="fact"><div class="k">Valuation basis</div><div class="v">${offer.points_valuation_cents}¢/pt</div></div>` : ""}`
        : "";
      const eligHtml =
        offer.eligibility && offer.eligibility.issuer_rules.length > 0
          ? `<div class="reqs"><h2>Eligibility Rules</h2><ul>${offer.eligibility.issuer_rules.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul></div>`
          : "";
      const applyUrl = resolveApplyUrl(rawOffer);
      const applyBtn = applyUrl
        ? `<a class="btn" href="${basePath}/go/${escapeHtml(offer.id)}" rel="nofollow noopener">Apply at ${escapeHtml(offer.bank_or_issuer)} &rarr;</a>`
        : `<p style="font-size:14px;color:#A1A1AA">No direct application link on file.</p>`;

      return respond(
        200,
        "text/html; charset=utf-8",
        renderAgentNativeHtml(
          `${offer.bank_or_issuer} ${offer.product_name}`,
          publicUrl,
          basePath,
          `<div class="wrap">
            <div class="detail-head">
              <div class="crumb"><a href="${basePath}/bonuses">Registry</a> &middot; <span class="mono">${escapeHtml(offer.id)}</span></div>
              <h1>${escapeHtml(offer.bank_or_issuer)} — ${escapeHtml(offer.product_name)}</h1>
              <p class="bankline"><span class="badge ${isCard ? "badge-type-card" : "badge-type-bank"}">${escapeHtml(kindLabel(offer.bonus_type, offer.product_name))}</span>${staleBadge} ${srcBadge}</p>
              <div class="pill-row">
                <a class="chip" href="${basePath}/api/bonuses/${escapeHtml(offer.id)}">JSON record &rarr;</a>
                <a class="chip" href="${basePath}/api/history/${escapeHtml(offer.id)}">Terms history &rarr;</a>
                <a class="chip" href="${basePath}/agents">MCP endpoint &rarr;</a>
              </div>
            </div>
            <div class="detail-grid">
              <div>
                <div class="fact-box" data-offer-id="${escapeHtml(offer.id)}" data-type="${escapeHtml(offer.bonus_type)}" data-source-type="${escapeHtml(offer.source_type)}">
                  <div class="big">$${offer.bonus_amount_usd.toLocaleString("en-US")} <small>${isCard ? "est. value" : "cash bonus"}</small></div>
                  <div class="facts">
                    <div class="fact"><div class="k">Expiry</div><div class="v">${expiryLabel}</div></div>
                    <div class="fact"><div class="k">Last verified</div><div class="v mono">${escapeHtml(offer.last_verified_date ?? "n/a")}</div></div>
                    ${cardFacts}
                    <div class="fact"><div class="k">Min. deposit</div><div class="v">${offer.min_deposit_usd != null ? `$${offer.min_deposit_usd.toLocaleString("en-US")}` : "None stated"}</div></div>
                    <div class="fact"><div class="k">Direct deposit</div><div class="v">${offer.direct_deposit_required ? "Required" : "Not required"}</div></div>
                    <div class="fact"><div class="k">Availability</div><div class="v">${escapeHtml(statesSummary(offer.states_available))}</div></div>
                    <div class="fact"><div class="k">Source type</div><div class="v mono">${escapeHtml(offer.source_type)}</div></div>
                  </div>
                </div>
                <div class="reqs">
                  <h2>Qualifying Requirements</h2>
                  <ol>${offer.requirements.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ol>
                </div>
                ${eligHtml}
              </div>
              <aside>
                <div class="apply-box">
                  <h3>Direct issuer execution</h3>
                  <p>Always confirm current terms directly with ${escapeHtml(offer.bank_or_issuer)} before applying.</p>
                  ${applyBtn}
                  <p class="src-line" style="color:#A1A1AA">Verified ${escapeHtml(offer.last_verified_date ?? "n/a")}.</p>
                </div>
                ${offer.source_url ? `<div class="fact-box" style="margin-top:16px"><div class="fact"><div class="k">Evidence source</div><div class="v" style="font-size:14px;word-break:break-word">${sourceLinkHtml(offer.source_url, false)}</div></div></div>` : ""}
              </aside>
            </div>
            <div style="height:40px"></div>
          </div>`,
        ),
      );
    }

    return respond(
      404,
      "text/html; charset=utf-8",
      renderAgentNativeHtml(
        "Not Found",
        publicUrl,
        basePath,
        `<div class="wrap"><div class="notfound"><h1>404</h1><p>That route does not exist on Benefits City.</p><p><a class="btn" href="${basePath}/bonuses">Open Registry</a> <a class="btn btn-ghost" href="${basePath}/agents" style="margin-left:8px">Agent Spec</a></p></div></div>`,
      ),
    );
  },
};
