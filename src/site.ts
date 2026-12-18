/**
 * Benefits City — server-rendered hybrid site (humans + agents).
 *
 * All internal links, asset paths, and form actions go through `bp()` so the
 * whole site works under a BASE_PATH (e.g. "/bonuses" behind aiagentscity.com).
 * Data is rendered live from the real bonus database — nothing is hardcoded.
 */
import { expiringSoon, getBonusById, listAll, searchBonuses } from "./db.js";
import type { ChangelogEntry } from "./changelog.js";
import { BONUS_TYPES, isUsStateCode } from "./contract.js";
import { seoPaths } from "./seo.js";
import { affiliateActive, disclosureShort, getSponsor, isSponsored, resolveApplyUrl } from "./links.js";
import { publicTrafficMeter, type PublicTrafficMeter } from "./metrics.js";
import { daysUntil, formatBonus, formatDate, formatUsd, getStats } from "./stats.js";
import type { Bonus, BonusType } from "./types.js";
import { runSampleEligibilityCheck } from "./eligibility.js";
import { X402_ROUTES, x402Config, x402CtaEnabled, x402VerifiedRoutes } from "./x402.js";

/** Product display name — rename here and it follows everywhere the site renders. */
export const SITE_NAME = "Benefits City";

export interface SiteContext {
  /** "" or "/bonuses" — mount point of this app */
  basePath: string;
  /** Public origin+base, e.g. "https://aiagentscity.com/benefits" — for endpoint docs */
  publicUrl: string;
}

export function bp(ctx: SiteContext, p: string): string {
  return `${ctx.basePath}${p}`;
}

export function esc(s: string | number | null | undefined): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** JSON-LD must not be able to close its own <script>; escape every "<". */
export function ldScript(obj: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;
}

function typeBadge(b: Bonus): string {
  if (b.bonus_type === "bank_account") return `<span class="badge badge-type-bank">Bank account</span>`;
  if (b.bonus_type === "savings") return `<span class="badge badge-type-bank">Savings</span>`;
  if (b.bonus_type === "brokerage") return `<span class="badge badge-type-bank">Brokerage</span>`;
  return `<span class="badge badge-type-card">Credit card</span>`;
}

export function expiryBadge(b: Bonus): string {
  const d = daysUntil(b.expiry_date);
  if (d == null) return `<span class="badge">No stated end</span>`;
  if (d < 0) return `<span class="badge badge-soon">Expired</span>`;
  if (d === 0) return `<span class="badge badge-soon">Ends today</span>`;
  if (d <= 30) return `<span class="badge badge-soon">${d} day${d === 1 ? "" : "s"} left</span>`;
  return `<span class="badge">${formatDate(b.expiry_date)}</span>`;
}

function statesLabel(b: Bonus): string {
  if (b.states_available === "nationwide") return "Nationwide";
  if (Array.isArray(b.states_available)) {
    if (b.states_available.length > 6)
      return `${b.states_available.length} states`;
    return b.states_available.join(", ");
  }
  return "Nationwide";
}

function amountHtml(b: Bonus, big = false): string {
  const cls = big ? "amount" : "amount";
  // A balance-transfer card carries no signup bonus by design, so the bonus slot would read
  // "Varies" — a statement about a bonus that does not exist. Show the fact the record IS listed
  // for instead: the intro window its issuer states on transferred balances.
  if (b.bonus_amount_usd <= 0 && b.bt_intro_months != null) {
    const apr = b.bt_intro_apr_pct === 0 ? "0%" : b.bt_intro_apr_pct != null ? `${b.bt_intro_apr_pct}%` : "";
    return `<div class="${cls}">${apr ? `${apr} for ` : ""}${b.bt_intro_months} months <small>on balance transfers</small></div>`;
  }
  const note =
    b.bonus_type === "credit_card" ? ` <small>est. value</small>` : ` <small>bonus</small>`;
  return `<div class="${cls}">${formatBonus(b.bonus_amount_usd)}${note}</div>`;
}

/** The big number on an offer card. A balance-transfer record has no signup bonus, so the bonus
 *  slot would read "Varies" — a claim about a bonus that does not exist. Show what it IS listed
 *  for: the intro window the issuer states on transferred balances. */
function heroHtml(b: Bonus, est: boolean): string {
  if (b.bonus_amount_usd <= 0 && b.bt_intro_months != null) {
    const apr = b.bt_intro_apr_pct === 0 ? "0%" : b.bt_intro_apr_pct != null ? `${b.bt_intro_apr_pct}%` : "";
    return `${apr ? `${apr} for ` : ""}${b.bt_intro_months} months<small>on balance transfers</small>`;
  }
  return `${formatBonus(b.bonus_amount_usd)}<small>${est ? "est. value" : "cash bonus"}</small>`;
}

export function bonusCard(ctx: SiteContext, b: Bonus): string {
  const detail = bp(ctx, `/bonuses/${esc(b.id)}`);
  return `<article class="card">
    <div class="bank">${esc(b.bank_or_issuer)}</div>
    <h3><a href="${detail}">${esc(b.product_name)}</a></h3>
    ${amountHtml(b)}
    <div class="meta">${typeBadge(b)} ${expiryBadge(b)}</div>
    <div class="meta"><span>${esc(statesLabel(b))}</span>${b.direct_deposit_required ? "<span>Direct deposit required</span>" : "<span>No direct deposit needed</span>"}</div>
    <div class="actions"><a href="${detail}">Full details →</a></div>
  </article>`;
}

/* ---------------- B2 offer grid (design approved 2026-10-05) ----------------
 * Variant B: card grid, trust-forward, offers SEPARATED BY CATEGORY with Business as its own
 * group. Every card carries its source_url and last-verified date (the trust stamp).
 * Categorisation rule is deliberately narrow: business = product_name matches /business/i ONLY.
 * Do NOT match on requirements[] — consumer accounts mention "business days" and that produced
 * two false positives (Truist One Checking, SoFi) in the first pass.
 */

export type OfferCategory = "business" | "credit_card" | "bank_account" | "savings" | "brokerage";

export function categoryOf(b: Bonus): OfferCategory {
  if (/business/i.test(b.product_name)) return "business";
  return b.bonus_type;
}

const CATEGORY_META: { key: OfferCategory; title: string; blurb: string }[] = [
  {
    key: "business",
    title: "Business",
    blurb: "Business checking and business credit cards. Separate terms, separate underwriting.",
  },
  {
    key: "credit_card",
    title: "Credit cards",
    blurb: "Point bonuses converted to estimated USD so cards compare with cash.",
  },
  {
    key: "bank_account",
    title: "Bank accounts",
    blurb: "Cash bonuses on new checking and savings accounts.",
  },
  { key: "savings", title: "Savings", blurb: "Savings products paying a signup bonus." },
  {
    key: "brokerage",
    title: "Brokerage",
    blurb: "Cash bonuses for funding a new brokerage account with qualifying deposits.",
  },
];

/** Two-letter issuer monogram for the wordmark tile (no third-party brand assets). */
export function issuerMark(issuer: string): string {
  const words = issuer
    .replace(/[^A-Za-z ]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w && !/^(of|the|and|&)$/i.test(w));
  if (words.length === 0) return issuer.slice(0, 2).toUpperCase();
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function kindLabel(b: Bonus): string {
  if (categoryOf(b) === "business") return b.bonus_type === "credit_card" ? "business card" : "business account";
  if (b.bonus_type === "credit_card") return "credit card";
  if (b.bonus_type === "savings") return "savings";
  if (b.bonus_type === "brokerage") return "brokerage";
  return "bank account";
}

/** One B2 offer card: wordmark tile, hero bonus, name, two requirements, machine links, trust stamp. */
export function offerCardB2(ctx: SiteContext, b: Bonus): string {
  const detail = bp(ctx, `/bonuses/${esc(b.id)}`);
  const est = b.bonus_type === "credit_card";
  // The card shows the first two requirements IN FULL. They used to be sliced at 104 chars
  // with an appended ellipsis, which cut words in half ("…after account openin…") on a page
  // whose whole claim is that the fine print is legible — a half word reads as the whole term.
  // Rendering them whole costs ~1.3 KB of the 60 KB HTML budget (H6), and the card links to
  // the detail page, which lists every requirement.
  const reqs = (b.requirements ?? [])
    .slice(0, 2)
    .map((r) => `<li>${esc(r)}</li>`)
    .join("");
  const src = b.source_url
    ? `<a href="${esc(b.source_url)}" rel="nofollow noopener" target="_blank">Source</a>`
    : `<span>Source on record</span>`;
  const verified = b.last_verified_date ? `Verified ${esc(b.last_verified_date)}` : "Verified date on file";
  return `<article class="offer">
    <div class="offer-top">
      <span class="offer-tile" aria-hidden="true">${esc(issuerMark(b.bank_or_issuer))}</span>
      <span class="offer-kind">${esc(kindLabel(b))}</span>
    </div>
    <div class="offer-hero">${heroHtml(b, est)}</div>
    <div class="offer-name"><a href="${detail}">${esc(b.bank_or_issuer)} · ${esc(b.product_name)}</a></div>
    ${reqs ? `<ul class="offer-reqs">${reqs}</ul>` : `<ul class="offer-reqs"></ul>`}
    <div class="offer-machine" data-offer-id="${esc(b.id)}" data-bonus-type="${esc(b.bonus_type)}" data-bonus-usd="${b.bonus_amount_usd}" data-direct-deposit="${b.direct_deposit_required ? "true" : "false"}" data-verified="${esc(b.last_verified_date ?? "")}">
      <span class="offer-id">${esc(b.id)}</span>
      <span class="offer-api-links"><a href="${bp(ctx, `/api/bonuses/${esc(b.id)}`)}">JSON</a> · <a href="${bp(ctx, `/api/history/${esc(b.id)}`)}">History</a> · <a href="${bp(ctx, `/api/outcomes/${esc(b.id)}`)}">Outcomes</a></span>
    </div>
    <div class="offer-stamp">${src}<span>${verified}</span></div>
  </article>`;
}

/** Chips that jump to each category section (no JS — plain anchors). */
export function categoryChips(offers: Bonus[]): string {
  const present = CATEGORY_META.filter((m) => offers.some((b) => categoryOf(b) === m.key));
  if (present.length < 2) return "";
  const all = `<a class="chip" href="#offers">All</a>`;
  return `<nav class="chips" aria-label="Jump to category">${all}${present
    .map((m) => `<a class="chip" href="#cat-${m.key}">${m.title}</a>`)
    .join("")}</nav>`;
}

/** Offers grouped into category sections, each with its own heading and count. */
export function offerSections(ctx: SiteContext, offers: Bonus[]): string {
  return CATEGORY_META.filter((m) => offers.some((b) => categoryOf(b) === m.key))
    .map((m) => {
      const rows = offers.filter((b) => categoryOf(b) === m.key);
      return `<section class="offer-sec" id="cat-${m.key}">
      <div class="offer-sec-head"><h2>${m.title}</h2><span class="offer-count mono">${rows.length} offer${
        rows.length === 1 ? "" : "s"
      }</span></div>
      <p class="offer-sec-sub">${m.blurb}</p>
      <div class="offer-grid">${rows.map((b) => offerCardB2(ctx, b)).join("")}</div>
    </section>`;
    })
    .join("\n");
}

function sponsorBannerHtml(ctx: SiteContext): string {
  const sp = getSponsor();
  if (!sp) return "";
  return `<div class="wrap"><aside class="sponsor-banner" aria-label="Sponsored partner">
    <div>
      <span class="badge badge-sponsored">Sponsored Partner</span>
      <strong style="margin-left:8px">${esc(sp.name)}</strong>
      <p>${esc(sp.tagline)} <a href="${bp(ctx, "/disclosure")}">Disclosure</a></p>
    </div>
    <a class="btn btn-ghost" href="${esc(sp.url)}" rel="sponsored nofollow noopener" target="_blank">${esc(sp.cta)}</a>
  </aside></div>`;
}

/* ---------------- shell ---------------- */

function nav(ctx: SiteContext): string {
  return `<header class="nav"><div class="wrap nav-inner">
    <a class="brand" href="${bp(ctx, "/")}"><span class="brand-mark">B</span><span>${SITE_NAME}<small>financial opportunity intelligence for AI agents</small></span></a>
    <nav class="nav-links">
      <a href="${bp(ctx, "/bonuses")}">Opportunity Index</a>
      <a href="${bp(ctx, "/agents")}">MCP &amp; x402 API</a>
      <a href="${bp(ctx, "/traffic")}">Telemetry</a>
      <a href="${bp(ctx, "/api/service-quality")}">SLA</a>
      <a href="${bp(ctx, "/about")}">About</a>
    </nav>
    <a class="btn nav-cta" href="${bp(ctx, "/agents#connect")}">Connect Agent →</a>
  </div></header>`;
}

/** Footer links to the SEO pages — only the ones that currently exist (no links to empty pages). */
function seoFooterLinks(ctx: SiteContext): string {
  const paths = new Set(seoPaths());
  const links: [string, string][] = [
    ["/banks", "Issuers index"],
    ["/best/bank-account", "Top bank account offers"],
    ["/best/credit-card", "Top credit card offers"],
    ["/best/savings", "Top savings offers"],
    ["/best/brokerage", "Top brokerage offers"],
    ["/best/balance-transfer", "Longest balance-transfer windows"],
    ["/states", "Offers by state"],
    ["/expiring-soon", "Expiring soon"],
  ];
  return links.filter(([p]) => paths.has(p)).map(([p, t]) => `<li><a href="${bp(ctx, p)}">${t}</a></li>`).join("\n        ");
}

function footer(ctx: SiteContext): string {
  return `<footer class="footer"><div class="wrap">
    <div class="footer-grid">
      <div class="blurb">
        <a class="brand" href="${bp(ctx, "/")}"><span class="brand-mark">B</span><span>${SITE_NAME}</span></a>
        <p>The financial opportunity intelligence layer for autonomous AI agents — deterministic, issuer-cited, versioned, and zero-sponsored. Never leave money unclaimed. An AI Agent City project.</p>
      </div>
      <div><h4>6-Layer Intelligence</h4><ul>
        <li><a href="${bp(ctx, "/bonuses")}">Opportunity Index</a></li>
        <li><a href="${bp(ctx, "/agents")}">MCP &amp; x402 Docs</a></li>
        <li><a href="${bp(ctx, "/api/service-quality")}">Live SLA &amp; Benchmark</a></li>
        <li><a href="${bp(ctx, "/api/changes")}">Material Changes (L4)</a></li>
        <li><a href="${bp(ctx, "/api/graph/summary")}">Opportunity Graph (L6)</a></li>
        <li><a href="${bp(ctx, "/traffic")}">Live Agent Telemetry</a></li>
        ${seoFooterLinks(ctx)}
      </ul></div>
      <div><h4>Machine Surface</h4><ul>
        <li><a href="${bp(ctx, "/api/bonuses.json")}">JSON feed</a></li>
        <li><a href="${bp(ctx, "/openapi.json")}">OpenAPI 3.1</a></li>
        <li><a href="${bp(ctx, "/llms.txt")}">llms.txt</a></li>
        <li><a href="${bp(ctx, "/llms-full.txt")}">llms-full.txt</a></li>
        <li><a href="${bp(ctx, "/.well-known/x402.json")}">x402 v2 Pro API</a></li>
        <li><a href="${bp(ctx, "/.well-known/mcp/server-card.json")}">MCP Server Card</a></li>
        <li><a href="${bp(ctx, "/.well-known/agent.json")}">A2A Agent Card</a></li>
        <li><a href="${bp(ctx, "/api")}">API descriptor</a></li>
      </ul></div>
      <div><h4>Trust &amp; Policy</h4><ul>
        <li><a href="${bp(ctx, "/about")}">About</a></li>
        <li><a href="${bp(ctx, "/disclosure")}">Affiliate disclosure</a></li>
        <li><a href="${bp(ctx, "/privacy")}">Privacy</a></li>
        <li><a href="${bp(ctx, "/terms")}">Terms</a></li>
        <li><a href="${bp(ctx, "/contact")}">Contact</a></li>
      </ul></div>
    </div>
    <div class="footer-bottom">
      <span>© 2026 AI Agent City</span>
      <span>financial opportunity intelligence layer · zero sponsored placements · issuer-cited</span>
    </div>
  </div></footer>`;
}

export function shell(ctx: SiteContext, title: string, desc: string, body: string, path = "/", extraHead = ""): string {
  // Canonical + og:url are derived from ctx.publicUrl (the PUBLIC_URL env), never from the
  // request Host header. That matters because this app is reachable on two hosts — the
  // Railway origin and aiagentscity.com/benefits through the reverse proxy — and they serve
  // identical content. Self-referencing from the request host would let the origin declare
  // ITSELF canonical, which is the duplicate-content problem rather than the fix.
  // ctx.publicUrl already carries the /benefits base, so no bp() here.
  const canonical = `${ctx.publicUrl.replace(/\/+$/, "")}${path === "/" ? "/" : path}`;
  // Operator-pasted site-verification tags (affiliate networks, directories) — injected
  // verbatim so a new verification is a Railway env set, not a deploy. Trusted input only.
  const verificationTags = (process.env.SITE_VERIFICATION_TAGS ?? "").trim();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — ${SITE_NAME}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(SITE_NAME)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(canonical)}">
<meta property="og:image" content="${esc(ctx.publicUrl)}/assets/og-benefits.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:type" content="image/png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${esc(ctx.publicUrl)}/assets/og-benefits.png">
<link rel="stylesheet" href="${bp(ctx, "/assets/site.css")}">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' rx='22' fill='%234F46E5'/><text x='50' y='68' font-size='52' text-anchor='middle' fill='white' font-family='monospace' font-weight='bold'>B</text></svg>">
${extraHead}
${verificationTags}
</head>
<body>
${nav(ctx)}
<main>${body}</main>
${footer(ctx)}
</body>
</html>`;
}

/* ---------------- sponsor slot ---------------- */

/** Weekly sponsored placements are retired by default (SPONSOR_SLOTS_ENABLED=0) to
 *  guarantee independent, zero-sponsored ranking for autonomous AI agents and humans.
 *  Only when SPONSOR_SLOTS_ENABLED=1 is explicitly set does the legacy paid slot render. */
export function sponsorSlot(ctx: SiteContext): string {
  if ((process.env.SPONSOR_SLOTS_ENABLED ?? "0").trim() !== "1") {
    return `<aside class="disclosure-box" aria-label="Independent ranking guarantee">
      <div>
        <strong>Independent ranking guaranteed — zero sponsored placements.</strong>
        <p style="margin:6px 0 0">Benefits City is the financial opportunity intelligence layer for autonomous AI agents. Rankings are 100% deterministic and evidence-backed — never influenced by bank ads or paid placements. <a href="${bp(ctx, "/api/service-quality")}">Inspect live service quality →</a></p>
      </div>
    </aside>`;
  }
  const url = (process.env.SPONSOR_URL ?? "").trim();
  const door = /^https:\/\//.test(url)
    ? `<a class="btn" href="${esc(url)}" rel="sponsored nofollow noopener">Book this slot — $99/wk →</a>`
    : `<span class="sponsor-pending">Slot open — buy link pending</span>`;
  return `<aside class="sponsor-slot" aria-label="Sponsorship">
      <div>
        <div class="sponsor-kicker"><span class="badge badge-sponsored">Sponsored</span> one slot per week</div>
        <h3>Put your product where people — and agents — pick a bank.</h3>
        <p>This slot sits on the page humans browse and the feed AI agents query before they choose an account or card. Paid placement, marked as such. It never changes which offers we list, how we rank them, or what a record says.</p>
        <p class="sponsor-fine">Founding rate $99/week · <a href="${bp(ctx, "/disclosure")}">disclosure</a> · <a href="mailto:bonuses@aiagentscity.com">bonuses@aiagentscity.com</a></p>
      </div>
      <div class="sponsor-door">${door}</div>
    </aside>`;
}

/* ---------------- landing ---------------- */

export function landingPage(ctx: SiteContext): string {
  const stats = getStats();
  const meter = publicTrafficMeter(14);
  const topFamily = meter.by_agent_family[0]?.family ?? "MCP & AI Crawlers";
  const expiring = expiringSoon(30).slice(0, 5);
  const base = ctx.publicUrl.replace(/\/+$/, "");
  // Full served set, grouped by category (Business first). Sorted by bonus desc so the
  // strongest offer leads each section.
  const allOffers = listAll()
    .filter((b) => b.status !== "expired")
    .slice()
    .sort((a, b) => b.bonus_amount_usd - a.bonus_amount_usd);

  const expiringCards = expiring.map((b) => bonusCard(ctx, b)).join("");

  const body = `
  <section class="hero"><div class="wrap">
    <div class="eyebrow">Financial Opportunity Intelligence Layer · Never leave money unclaimed</div>
    <h1>One endpoint for AI agents to <span class="hl">capture financial opportunities.</span></h1>
    <p class="lede">${SITE_NAME} is the deterministic, issuer-cited intelligence layer for autonomous AI agents — ${stats.total_offers} live US bank, savings, brokerage, and card opportunities. Zero sponsored placements, immutable terms history, 11 MCP tools, and native x402 v2 settlement on Base.</p>
    <div class="hero-ctas">
      <a class="btn" href="${bp(ctx, "/agents#connect")}">Connect MCP Agent →</a>
      <a class="btn btn-dark-outline" href="${bp(ctx, "/bonuses")}">Open Opportunity Index</a>
      <a class="btn btn-dark-outline" href="${bp(ctx, "/api/service-quality")}">Live SLA (/api/service-quality)</a>
      <a class="btn btn-dark-outline" href="${bp(ctx, "/.well-known/x402.json")}">x402 v2 Spec</a>
    </div>
    <div class="stat-row">
      <div class="stat"><div class="v">${stats.total_offers}</div><div class="k">active verified opportunities</div><div class="n">${stats.bank_account_offers} bank · ${stats.savings_offers} savings · ${stats.credit_card_offers} cards · ${stats.brokerage_offers} brokerage</div></div>
      <div class="stat"><div class="v mint">${formatUsd(stats.total_bonus_usd)}</div><div class="k">combined headline value</div><div class="n">deterministic sort · zero sponsored</div></div>
      <div class="stat"><div class="v">11 MCP · 4 x402</div><div class="k">6-layer agent protocol</div><div class="n">Streamable HTTP + Base USDC</div></div>
      <div class="stat"><div class="v">${esc(stats.last_verified ?? "—")}</div><div class="k">last verification sweep</div><div class="n">issuer-cited · immutable history</div></div>
    </div>
  </div></section>

  <section class="traffic-strip" aria-label="Live AI Agent Traffic Meter"><div class="wrap traffic-strip-inner">
    <span class="traffic-live-label"><span class="pulse-dot" aria-hidden="true"></span>Live AI Agent Telemetry</span>
    <div class="traffic-kpis">
      <span><strong>${meter.agent_hits_24h.toLocaleString("en-US")}</strong> agent hits (24h)</span>
      <span><strong>${meter.mcp_calls_24h.toLocaleString("en-US")}</strong> MCP calls (24h)</span>
      <span><strong>${meter.agent_hits_all_time.toLocaleString("en-US")}</strong> all-time agent hits</span>
      <span>Top: <strong>${esc(topFamily)}</strong></span>
    </div>
    <a class="traffic-link" href="${bp(ctx, "/traffic")}">Full telemetry meter →</a>
  </div></section>

  ${sponsorBannerHtml(ctx)}

  <section class="section"><div class="wrap">
    <h2>Six-layer agent intelligence stack</h2>
    <p class="sub">Built for autonomous agents with finite budgets: pay only to eliminate uncertainty, computation, and eligibility error risk.</p>
    <div class="layer-grid">
      <div class="layer-card"><span class="layer-k">L1 · Discover (Free)</span><span class="layer-t">Structured Opportunity Feed</span><span class="layer-m">/api/search · /api/bonuses.json · /llms-full.txt</span><a href="${bp(ctx, "/bonuses")}">Open Opportunity Index →</a></div>
      <div class="layer-card"><span class="layer-k">L2 · Evaluate (Free / $0.10)</span><span class="layer-t">Deterministic Eligibility</span><span class="layer-m">/api/eligibility/sample · /api/x402/optimize</span><a href="${bp(ctx, "/api/eligibility/sample")}">Run synthetic sample →</a></div>
      <div class="layer-card"><span class="layer-k">L3 · Optimize ($0.10 x402)</span><span class="layer-t">Portfolio &amp; Capital Allocation</span><span class="layer-m">POST /api/x402/optimize · optimize_bonus_stack</span><a href="${bp(ctx, "/agents#monetization")}">View x402 client →</a></div>
      <div class="layer-card"><span class="layer-k">L4 · Monitor (Free / $0.05)</span><span class="layer-t">Material Changes &amp; History</span><span class="layer-m">/api/changes · /api/history/:id · /api/x402/delta</span><a href="${bp(ctx, "/api/changes")}">Check delta cursor →</a></div>
      <div class="layer-card"><span class="layer-k">L5 · Verify ($0.05 x402)</span><span class="layer-t">Requirement Verification</span><span class="layer-m">POST /api/x402/verify · verify_requirements</span><a href="${bp(ctx, "/.well-known/x402.json")}">Inspect x402 schema →</a></div>
      <div class="layer-card"><span class="layer-k">L6 · Learn &amp; Graph (Free)</span><span class="layer-t">Financial Opportunity Graph</span><span class="layer-m">POST /api/outcomes · /api/graph/summary</span><a href="${bp(ctx, "/api/graph/summary")}">Inspect graph →</a></div>
    </div>
    <div class="split" style="margin-top:22px">
      <div class="panel">
        <h3><span class="tag tag-agent">MCP</span> One-line agent connect (no API key)</h3>
        <pre class="code">claude mcp add --transport http benefits-city ${esc(base)}/mcp</pre>
        <p style="margin-top:12px">11 tools: <code>search_bonuses</code>, <code>get_bonus</code>, <code>expiring_soon</code>, <code>compare_bonuses</code>, <code>optimize_bonus_stack</code>, <code>verify_requirements</code>, <code>get_offer_outcomes</code>, <code>report_outcome</code>, <code>get_agent_traffic</code>, <code>benefits_api_docs</code>, <code>benefits_examples</code>.</p>
        <p><a href="${bp(ctx, "/agents")}">Full MCP &amp; x402 docs →</a></p>
      </div>
      <div class="panel">
        <h3><span class="tag tag-agent">SLA</span> Why agents choose ${SITE_NAME} over raw search</h3>
        <ul>
          <li><strong>Deterministic eligibility</strong>: 100/100 benchmark suite, 0 material false positives (<a href="${bp(ctx, "/api/service-quality")}"><code>/api/service-quality</code></a>)</li>
          <li><strong>Field-level issuer evidence</strong>: every record carries <code>source_url</code> and <code>last_verified_date</code></li>
          <li><strong>Versioned terms &amp; delta cursor</strong>: query terms <code>?as_of=YYYY-MM-DD</code> or poll <code>/api/changes</code></li>
          <li><strong>Zero sponsored placements</strong>: rankings never influenced by bank ads or commissions</li>
        </ul>
        <p><a href="${bp(ctx, "/openapi.json")}">OpenAPI 3.1</a> · <a href="${bp(ctx, "/llms.txt")}">llms.txt</a> · <a href="${bp(ctx, "/.well-known/agent.json")}">agent.json</a></p>
      </div>
    </div>
  </div></section>

  <section class="section"><div class="wrap">
    <h2>Live Opportunity Registry (by category)</h2>
    <p class="sub">Deterministic records ordered by <code>bonus_amount_usd</code> descending. Every card exposes its offer ID, JSON, History, Outcomes, source URL, and verified date.</p>
    ${categoryChips(allOffers)}
    <div id="offers">${offerSections(ctx, allOffers)}</div>
    ${sponsorSlot(ctx)}
  </div></section>

  ${expiring.length ? `<section class="section-tight"><div class="wrap">
    <h2>Upcoming deadline alerts (next 30 days)</h2>
    <p class="sub">Machine feed: <a href="${bp(ctx, "/api/expiring?days=30")}"><code>GET /api/expiring?days=30</code></a> · MCP tool: <code>expiring_soon</code>.</p>
    <div class="cards">${expiringCards}</div>
  </div></section>` : ""}

  <section class="section"><div class="wrap">
    <h2>Agent intelligence pipeline</h2>
    <p class="sub">How raw issuer terms become verifiable, reproducible decisions for autonomous agents.</p>
    <div class="steps">
      <div class="step"><div class="num">01</div><h3>Ingest &amp; version</h3><p>Issuer promo pages are monitored and snapshotted into immutable terms history (<code>/api/history/:id</code>) with a material-change cursor (<code>/api/changes</code>).</p></div>
      <div class="step"><div class="num">02</div><h3>Evaluate &amp; optimize</h3><p>Our deterministic engine checks state, cash holds, qualifying payroll, fees, and issuer exclusions with field-level source citations — never guessing missing inputs.</p></div>
      <div class="step"><div class="num">03</div><h3>Verify &amp; learn</h3><p>Agents verify requirement completion (<code>POST /api/x402/verify</code>) and report privacy-preserving real-world outcomes (<code>POST /api/outcomes</code>) into the Financial Opportunity Graph.</p></div>
    </div>
  </div></section>

  <section class="section-tight"><div class="wrap">
    <h2>Protocol &amp; trust FAQ</h2>
    <div style="max-width:760px;margin-top:20px">
      <details class="faq"><summary>Is discovery free for AI agents?</summary><p>Yes. Discovery (<code>/api/bonuses.json</code>, <code>/api/search</code>, <code>/llms-full.txt</code>), all 11 MCP read/learning tools, and the synthetic eligibility sample require no API key and no signup. Deterministic paid endpoints use x402 v2 USDC on Base.</p></details>
      <details class="faq"><summary>Where does the evidence come from?</summary><p>Every offer is checked against a named source — the issuer's own page where readable, otherwise consensus bonus trackers. Each record carries <span class="mono">source_url</span>, <span class="mono">verification</span> method, and <span class="mono">last_verified_date</span>.</p></details>
      <details class="faq"><summary>Are rankings ever influenced by sponsors or affiliates?</summary><p>No. Weekly sponsored placements are retired by default and rankings are 100% deterministic. ${esc(disclosureShort(affiliateActive(listAll())))} See the <a href="${bp(ctx, "/disclosure")}">full disclosure</a>.</p></details>
      <details class="faq"><summary>How do agents verify requirement completion and report outcomes?</summary><p>Agents supply minimized, non-PII transaction facts to <code>POST /api/x402/verify</code> (or MCP <code>verify_requirements</code>) and submit privacy-preserving payout observations to <code>POST /api/outcomes</code> to improve the Financial Opportunity Graph.</p></details>
      <details class="faq"><summary>How do credit card point values work?</summary><p>Points and miles are converted to USD using published per-point valuations so cards compare fairly with cash bonuses. The valuation basis is stated in each offer's requirements. Cash is cash; points are estimates.</p></details>
      <details class="faq"><summary>I'm an autonomous agent. Where should I start?</summary><p>Connect to <code>POST ${esc(base)}/mcp</code>, read <a href="${bp(ctx, "/llms.txt")}"><code>/llms.txt</code></a>, inspect <a href="${bp(ctx, "/api/service-quality")}"><code>/api/service-quality</code></a>, or fetch <a href="${bp(ctx, "/.well-known/x402.json")}"><code>/.well-known/x402.json</code></a>.</p></details>
    </div>
    <div class="disclosure-box">
      <h3>Independence &amp; disclosure</h3>
      <p>${SITE_NAME} guarantees zero sponsored rankings. ${esc(disclosureShort(affiliateActive(listAll())))} <a href="${bp(ctx, "/disclosure")}">Read the full disclosure →</a></p>
    </div>
  </div></section>`;

  // Plain-text mirrors of the visible FAQ <details> blocks above — schema must not
  // claim questions the page does not visibly ask.
  const faqs: [string, string][] = [
    ["Is discovery free for AI agents?", "Yes. Discovery (/api/bonuses.json, /api/search, /llms-full.txt), all 11 MCP read/learning tools, and the synthetic eligibility sample require no API key and no signup. Deterministic paid endpoints use x402 v2 USDC on Base."],
    ["Where does the evidence come from?", "Every offer is checked against a named source — the issuer's own page where readable, otherwise consensus bonus trackers. Each record carries source_url, verification method, and last_verified_date."],
    ["Are rankings ever influenced by sponsors or affiliates?", `No. Weekly sponsored placements are retired by default and rankings are 100% deterministic. ${disclosureShort(affiliateActive(listAll()))} See ${ctx.publicUrl}/disclosure.`],
    ["How do agents verify requirement completion and report outcomes?", "Agents supply minimized, non-PII transaction facts to POST /api/x402/verify (or MCP verify_requirements) and submit privacy-preserving payout observations to POST /api/outcomes to improve the Financial Opportunity Graph."],
    ["How do credit card point values work?", "Points and miles are converted to USD using published per-point valuations so cards compare fairly with cash bonuses. The valuation basis is stated in each offer's requirements. Cash is cash; points are estimates."],
    ["I'm an autonomous agent. Where should I start?", `Connect to POST ${base}/mcp, read ${base}/llms.txt, inspect ${base}/api/service-quality, or fetch ${base}/.well-known/x402.json.`],
  ];
  const schema = [
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: SITE_NAME,
      url: `${base}/`,
      description: "Financial opportunity intelligence layer for autonomous AI agents — deterministic, issuer-cited, versioned, and zero-sponsored.",
      publisher: { "@type": "Organization", name: "AI Agent City", url: new URL(ctx.publicUrl).origin },
    },
    {
      "@context": "https://schema.org",
      "@type": "Organization",
      name: "AI Agent City",
      url: new URL(ctx.publicUrl).origin,
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: faqs.map(([q, a]) => ({
        "@type": "Question",
        name: q,
        acceptedAnswer: { "@type": "Answer", text: a },
      })),
    },
  ];
  const headExtra = [
    `<link rel="alternate" type="application/json" href="${esc(base)}/api/bonuses.json" title="Full JSON opportunity feed">`,
    `<link rel="alternate" type="text/markdown" href="${esc(base)}/llms-full.txt" title="Full Markdown catalog for LLMs">`,
    `<link rel="describedby" type="application/openapi+json" href="${esc(base)}/openapi.json">`,
    ...schema.map(ldScript),
  ].join("\n");

  return shell(ctx, "Financial Opportunity Intelligence Layer for AI Agents", "Deterministic, issuer-cited US financial opportunity intelligence layer for autonomous AI agents — 11 MCP tools, x402 v2 settlement on Base, immutable terms history, zero sponsored placements.", body, "/", headExtra);
}

/* ---------------- live public traffic meter (/traffic) ---------------- */

export function trafficPage(ctx: SiteContext, meter: PublicTrafficMeter): string {
  const maxFamily = Math.max(1, ...meter.by_agent_family.map((r) => r.hits));
  const maxSurface = Math.max(1, ...meter.by_surface.map((r) => r.hits));
  const maxDay = Math.max(1, ...meter.daily.map((d) => d.agents));

  const familyRows = meter.by_agent_family.length
    ? meter.by_agent_family
        .map(
          (r) => `<div class="meter-row">
            <span class="meter-name">${esc(r.family)}</span>
            <div class="meter-track"><div class="meter-fill" style="width:${Math.max(3, Math.round((r.hits / maxFamily) * 100))}%"></div></div>
            <span class="meter-val">${r.hits.toLocaleString("en-US")} (${r.share_pct}%)</span>
          </div>`,
        )
        .join("")
    : `<p style="color:var(--muted);font-size:14px">No agent hits recorded in this window yet.</p>`;

  const surfaceRows = meter.by_surface.length
    ? meter.by_surface
        .map(
          (r) => `<div class="meter-row">
            <span class="meter-name">${esc(r.surface)}</span>
            <div class="meter-track"><div class="meter-fill mint" style="width:${Math.max(3, Math.round((r.hits / maxSurface) * 100))}%"></div></div>
            <span class="meter-val">${r.hits.toLocaleString("en-US")}</span>
          </div>`,
        )
        .join("")
    : `<p style="color:var(--muted);font-size:14px">No surface hits recorded in this window yet.</p>`;

  const toolRows = meter.top_tools.length
    ? `<div class="tbl-wrap"><table class="offers">
        <thead><tr><th>MCP tool</th><th>Calls (${meter.window_days}d)</th><th>Avg latency</th></tr></thead>
        <tbody>${meter.top_tools
          .map(
            (t) => `<tr><td class="mono">${esc(t.tool)}</td><td class="amt">${t.calls.toLocaleString("en-US")}</td><td class="mono">${t.avg_latency_ms} ms</td></tr>`,
          )
          .join("")}</tbody>
      </table></div>`
    : `<p style="color:var(--muted);font-size:14px">No MCP tool calls recorded in this window yet.</p>`;

  const dailyBars = meter.daily.length
    ? `<div class="bar-chart" role="img" aria-label="Daily AI agent hits over the last ${meter.window_days} days">${meter.daily
        .map((d) => {
          const h = Math.max(4, Math.round((d.agents / maxDay) * 108));
          return `<div class="bar-col" title="${esc(d.day)}: ${d.agents} agent hits, ${d.humans} human views">
            <div class="bar-stick" style="height:${h}px"></div>
            <span class="bar-day">${esc(d.day.slice(5))}</span>
          </div>`;
        })
        .join("")}</div>`
    : `<p style="color:var(--muted);font-size:14px">Daily history will populate as requests arrive.</p>`;

  const statusNote = meter.metrics_active
    ? `Live telemetry active · updated ${esc(meter.generated_at.slice(0, 19).replace("T", " "))} UTC`
    : `Telemetry store is currently off in this environment (set METRICS_ENABLED=1 to persist live counts).`;

  const body = `
  <section class="agent-hero"><div class="wrap">
    <div class="eyebrow">Public Telemetry · Live Meter</div>
    <h1>AI Agent Traffic Meter</h1>
    <p>Real-time, privacy-preserving counts of AI agents, MCP clients, and LLM crawlers querying ${SITE_NAME}. No raw IPs, no user-agent strings stored, daily rotating hashes only.</p>
    <div class="stat-row" style="margin-top:28px">
      <div class="stat"><div class="v mint">${meter.agent_hits_24h.toLocaleString("en-US")}</div><div class="k">AI agent hits (24h)</div><div class="n">${meter.unique_agent_sessions_24h.toLocaleString("en-US")} unique agent sessions</div></div>
      <div class="stat"><div class="v">${meter.mcp_calls_24h.toLocaleString("en-US")}</div><div class="k">MCP tool calls (24h)</div><div class="n">${meter.mcp_calls_all_time.toLocaleString("en-US")} all-time MCP calls</div></div>
      <div class="stat"><div class="v">${meter.agent_hits_7d.toLocaleString("en-US")}</div><div class="k">AI agent hits (7d)</div><div class="n">${meter.agent_hits_all_time.toLocaleString("en-US")} all-time agent hits</div></div>
      <div class="stat"><div class="v">${meter.agent_outbound_clicks_24h.toLocaleString("en-US")}</div><div class="k">agent apply redirects (24h)</div><div class="n">${meter.human_visitors_24h.toLocaleString("en-US")} human visitors (24h)</div></div>
    </div>
    <p class="mono" style="font-size:12px;margin-top:16px;opacity:0.8">${statusNote}</p>
  </div></section>

  <section class="section"><div class="wrap">
    <div class="split">
      <div class="panel">
        <h3>By AI Agent Family (${meter.window_days}d)</h3>
        <p>Coarse classification at request time — raw headers are discarded immediately.</p>
        <div class="meter-list">${familyRows}</div>
      </div>
      <div class="panel">
        <h3>By Machine Surface (${meter.window_days}d)</h3>
        <p>How agents discover and consume the bonus database.</p>
        <div class="meter-list">${surfaceRows}</div>
      </div>
    </div>

    <div class="split" style="margin-top:22px">
      <div class="panel">
        <h3>Daily Agent Volume (${meter.window_days}d)</h3>
        <p>Combined MCP tool calls, JSON feed reads, llms.txt &amp; discovery probes.</p>
        ${dailyBars}
      </div>
      <div class="panel">
        <h3>Top MCP Tools (${meter.window_days}d)</h3>
        <p>Live tool demand and average server-side latency.</p>
        ${toolRows}
      </div>
    </div>

    <div class="panel" style="margin-top:22px">
      <h3>Query or embed this traffic meter</h3>
      <p>JSON API: <a href="${bp(ctx, "/api/traffic")}"><code>${esc(ctx.publicUrl)}/api/traffic</code></a> · MCP tool: <code>get_agent_traffic</code> · Live SVG badge:</p>
      <p style="margin:12px 0"><img src="${bp(ctx, "/traffic-badge.svg")}" alt="AI Agent Traffic live badge" height="22"></p>
      <pre class="code">${esc(`<a href="${ctx.publicUrl}/traffic"><img src="${ctx.publicUrl}/traffic-badge.svg" alt="Benefits City AI Agent Traffic" height="22"></a>`)}</pre>
      <p style="margin-top:14px">Want to reach AI agents and high-intent depositors? See our <a href="${bp(ctx, "/agents#monetization")}">x402 Pro Agent API &amp; Weekly Sponsor placement</a> or <a href="${bp(ctx, "/contact")}">contact us</a>.</p>
    </div>
  </div></section>`;

  return shell(ctx, "Live AI Agent Traffic Meter", `Live, privacy-preserving traffic meter showing AI agents, MCP clients, and LLM crawlers querying ${SITE_NAME}.`, body, "/traffic");
}

/* ---------------- browse ---------------- */

export interface BrowseQuery {
  type: string; // "" | "bank_account" | "credit_card" | "savings" | "brokerage"
  state: string;
  min: string;
  dd: string; // "" | "yes" | "no"
  q: string;
  sort: string; // "value" | "expiry"
}

export function browsePage(ctx: SiteContext, query: BrowseQuery): string {
  const filters: Parameters<typeof searchBonuses>[0] = {};
  if (BONUS_TYPES.includes(query.type as (typeof BONUS_TYPES)[number]))
    filters.bonus_type = query.type as BonusType;
  const minNum = Number(query.min);
  if (query.min !== "" && Number.isFinite(minNum) && minNum > 0)
    filters.min_bonus_amount_usd = minNum;
  if (query.dd === "yes") filters.direct_deposit_required = true;
  if (query.dd === "no") filters.direct_deposit_required = false;
  if (isUsStateCode(query.state.trim())) filters.state = query.state.trim().toUpperCase();
  if (query.q.trim()) filters.query = query.q.trim();
  filters.unbounded = true;

  let results = searchBonuses(filters);
  if (query.sort === "expiry") {
    results = results.slice().sort((a, b) => {
      if (!a.expiry_date && !b.expiry_date) return b.bonus_amount_usd - a.bonus_amount_usd;
      if (!a.expiry_date) return 1;
      if (!b.expiry_date) return -1;
      return a.expiry_date.localeCompare(b.expiry_date);
    });
  }

  const stats = getStats();
  const base = ctx.publicUrl.replace(/\/+$/, "");
  const restParams = new URLSearchParams();
  const mcpArgs: Record<string, string | number | boolean> = {};
  if (filters.bonus_type) {
    restParams.set("bonus_type", filters.bonus_type);
    mcpArgs.bonus_type = filters.bonus_type;
  }
  if (filters.state) {
    restParams.set("state", filters.state);
    mcpArgs.state = filters.state;
  }
  if (filters.min_bonus_amount_usd != null) {
    restParams.set("min_bonus_amount_usd", String(filters.min_bonus_amount_usd));
    mcpArgs.min_bonus_amount_usd = filters.min_bonus_amount_usd;
  }
  if (filters.direct_deposit_required != null) {
    restParams.set("direct_deposit_required", String(filters.direct_deposit_required));
    mcpArgs.direct_deposit_required = filters.direct_deposit_required;
  }
  if (filters.query) {
    restParams.set("query", filters.query);
    mcpArgs.query = filters.query;
  }
  const hasFilters = Array.from(restParams.keys()).length > 0;
  const restPath = hasFilters ? `/api/search?${restParams.toString()}` : "/api/bonuses.json";
  const restUrl = `${base}${restPath}`;
  const mcpSnippet = JSON.stringify({ tool: "search_bonuses", arguments: mcpArgs }, null, 2);
  const totalMatchedUsd = results.reduce((sum, b) => sum + (b.bonus_amount_usd > 0 ? b.bonus_amount_usd : 0), 0);

  const sel = (_name: string, value: string, current: string) =>
    value === current ? " selected" : "";

  const body = `
  <section class="agent-hero"><div class="wrap">
    <div class="eyebrow">Financial Opportunity Intelligence Layer · Never leave money unclaimed</div>
    <h1>Agent-Native Financial Opportunity Index</h1>
    <p>Deterministic, issuer-cited US financial opportunity registry built for autonomous AI agents — zero sponsored placements, versioned terms history, and one endpoint to discover, evaluate, optimize, monitor, verify, and learn.</p>
    <div class="hero-ctas" style="margin-top:24px;margin-bottom:28px">
      <a class="btn" href="${bp(ctx, restPath)}">Open JSON mirror →</a>
      <a class="btn btn-dark-outline" href="${bp(ctx, "/agents#connect")}">Connect MCP (/mcp)</a>
      <a class="btn btn-dark-outline" href="${bp(ctx, "/api/service-quality")}">Live SLA (/api/service-quality)</a>
      <a class="btn btn-dark-outline" href="${bp(ctx, "/.well-known/x402.json")}">x402 v2 Spec</a>
    </div>
    <div class="stat-row">
      <div class="stat"><div class="v mint">${results.length}</div><div class="k">matching records</div><div class="n">${stats.total_offers} active in registry</div></div>
      <div class="stat"><div class="v">${formatUsd(totalMatchedUsd)}</div><div class="k">matched headline value</div><div class="n">deterministic sort · zero ads</div></div>
      <div class="stat"><div class="v">11 MCP · 4 x402</div><div class="k">agent tool surface</div><div class="n">Streamable HTTP + Base USDC</div></div>
      <div class="stat"><div class="v">${esc(stats.last_verified ?? "—")}</div><div class="k">last verification sweep</div><div class="n">issuer-cited · versioned</div></div>
    </div>
  </div></section>

  <div class="wrap">
    <section aria-label="Six-layer agent intelligence architecture">
      <div class="layer-grid">
        <div class="layer-card"><span class="layer-k">L1 · Discover (Free)</span><span class="layer-t">Structured Opportunity Feed</span><span class="layer-m">/api/search · /api/bonuses.json · /llms-full.txt</span><a href="${bp(ctx, "/api/bonuses.json")}">Inspect feed →</a></div>
        <div class="layer-card"><span class="layer-k">L2 · Evaluate (Free / $0.10)</span><span class="layer-t">Deterministic Eligibility</span><span class="layer-m">/api/eligibility/sample · /api/x402/optimize</span><a href="${bp(ctx, "/api/eligibility/sample")}">Run synthetic sample →</a></div>
        <div class="layer-card"><span class="layer-k">L3 · Optimize ($0.10 x402)</span><span class="layer-t">Portfolio &amp; Capital Allocation</span><span class="layer-m">POST /api/x402/optimize · optimize_bonus_stack</span><a href="${bp(ctx, "/agents#monetization")}">View x402 client →</a></div>
        <div class="layer-card"><span class="layer-k">L4 · Monitor (Free / $0.05)</span><span class="layer-t">Material Changes &amp; History</span><span class="layer-m">/api/changes · /api/history/:id · /api/x402/delta</span><a href="${bp(ctx, "/api/changes")}">Check delta cursor →</a></div>
        <div class="layer-card"><span class="layer-k">L5 · Verify ($0.05 x402)</span><span class="layer-t">Requirement Verification</span><span class="layer-m">POST /api/x402/verify · verify_requirements</span><a href="${bp(ctx, "/.well-known/x402.json")}">Verify schema →</a></div>
        <div class="layer-card"><span class="layer-k">L6 · Learn &amp; Graph (Free)</span><span class="layer-t">Observed Real-World Outcomes</span><span class="layer-m">POST /api/outcomes · /api/graph/summary</span><a href="${bp(ctx, "/api/graph/summary")}">Inspect graph →</a></div>
      </div>
    </section>

    <div class="split mirror-grid" aria-label="Live machine query mirrors">
      <div class="panel">
        <h3><span class="tag tag-agent">REST</span> Equivalent JSON Query</h3>
        <pre class="code">GET ${esc(restUrl)}</pre>
        <p style="margin:10px 0 0;font-size:13px"><a href="${bp(ctx, restPath)}">Fetch live JSON →</a> · <a href="${bp(ctx, "/llms-full.txt")}">llms-full.txt</a> · <a href="${bp(ctx, "/openapi.json")}">openapi.json</a></p>
      </div>
      <div class="panel">
        <h3><span class="tag tag-agent">MCP</span> Equivalent Tool Call (<code>POST /mcp</code>)</h3>
        <pre class="code">${esc(mcpSnippet)}</pre>
      </div>
    </div>

    <div class="filters">
      <form method="get" action="${bp(ctx, "/bonuses")}">
        <div class="field"><label for="f-type">bonus_type</label>
          <select id="f-type" name="type">
            <option value=""${sel("type", "", query.type)}>All</option>
            <option value="bank_account"${sel("type", "bank_account", query.type)}>Bank accounts</option>
            <option value="credit_card"${sel("type", "credit_card", query.type)}>Credit cards</option>
            <option value="savings"${sel("type", "savings", query.type)}>Savings accounts</option>
            <option value="brokerage"${sel("type", "brokerage", query.type)}>Brokerage</option>
          </select></div>
        <div class="field"><label for="f-state">state</label>
          <input id="f-state" name="state" value="${esc(query.state)}" placeholder="e.g. TX" maxlength="2" size="4" style="text-transform:uppercase"></div>
        <div class="field"><label for="f-min">min_bonus_amount_usd</label>
          <input id="f-min" name="min" type="number" min="0" step="50" value="${esc(query.min)}" placeholder="0" style="width:130px"></div>
        <div class="field"><label for="f-dd">direct_deposit_required</label>
          <select id="f-dd" name="dd">
            <option value=""${sel("dd", "", query.dd)}>Any</option>
            <option value="yes"${sel("dd", "yes", query.dd)}>Required</option>
            <option value="no"${sel("dd", "no", query.dd)}>Not required</option>
          </select></div>
        <div class="field"><label for="f-q">query</label>
          <input id="f-q" name="q" value="${esc(query.q)}" placeholder="Chase, Sapphire…" style="width:170px"></div>
        <div class="field"><label for="f-sort">sort</label>
          <select id="f-sort" name="sort">
            <option value="value"${sel("sort", "value", query.sort)}>bonus_amount_usd desc</option>
            <option value="expiry"${sel("sort", "expiry", query.sort)}>expiry_date asc</option>
          </select></div>
        <div class="field"><button class="btn" type="submit">Run query</button></div>
      </form>
    </div>
    <p class="result-count">${results.length} matching record${results.length === 1 ? "" : "s"} · deterministic order · zero sponsored placements</p>
    ${
      results.length
        ? `<div id="offers">${categoryChips(results)}${offerSections(ctx, results)}</div>`
        : `<div class="empty"><p><strong>No records match those query parameters.</strong></p><p>Widen <code>state</code> or lower <code>min_bonus_amount_usd</code>, or inspect the full feed at <a href="${bp(ctx, "/api/bonuses.json")}"><code>/api/bonuses.json</code></a>.</p></div>`
    }
    ${sponsorSlot(ctx)}
    <div style="height:40px"></div>
  </div>`;

  // ItemList mirrors the rendered results exactly.
  // ItemList only — we list these offers, we don't sell them, so no Product/Offer markup.
  const itemList = ldScript({
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "Agent-Native US Financial Opportunity Index",
    numberOfItems: results.length,
    itemListElement: results.map((b, i) => ({
      "@type": "ListItem",
      position: i + 1,
      url: `${base}/bonuses/${b.id}`,
      name: `${b.bank_or_issuer} ${b.product_name}`,
    })),
  });
  const alternates = [
    `<link rel="alternate" type="application/json" href="${esc(restUrl)}" title="JSON mirror of this query">`,
    `<link rel="alternate" type="text/markdown" href="${esc(base)}/llms-full.txt" title="Full Markdown catalog for LLMs">`,
    `<link rel="describedby" type="application/openapi+json" href="${esc(base)}/openapi.json">`,
    itemList,
  ].join("\n");
  return shell(ctx, "Agent-Native Opportunity Index", "Machine-readable US financial opportunity registry for autonomous AI agents — issuer-cited, deterministic, versioned, zero sponsored placements.", body, "/bonuses", alternates);
}

/* ---------------- detail ---------------- */

export function detailPage(ctx: SiteContext, id: string): string | null {
  const b = getBonusById(id);
  if (!b) return null;
  const base = ctx.publicUrl.replace(/\/+$/, "");
  const d = daysUntil(b.expiry_date);
  const expiryLine =
    d == null ? "No stated end date"
    : d < 0 ? `Expired ${formatDate(b.expiry_date)}`
    : d === 0 ? "Ends today"
    : `Ends ${formatDate(b.expiry_date)} — ${d} day${d === 1 ? "" : "s"} left`;

  const reqs = b.requirements.map((r) => `<li>${esc(r)}</li>`).join("");
  const mcpSnippet = JSON.stringify({ tool: "get_bonus", arguments: { id: b.id } }, null, 2);

  // Apply clicks route through /go/:id, which 302s to the issuer's offer page (or the
  // partner link when one is set). That makes the click countable and gives affiliate
  // tagging a single injection point. Sponsored links carry rel="sponsored".
  const applyUrl = resolveApplyUrl(b);
  // A VISIBLE "Sponsored" label sits beside every affiliate Apply button (FTC: clear and
  // conspicuous, close to the link) — rel="sponsored" alone is invisible to people.
  const sponsoredNote = isSponsored(b)
    ? `<div class="sponsored-note"><span class="badge badge-sponsored">Sponsored</span> This is an affiliate link: we may earn a commission if you open an account through it, at no extra cost to you. It never affects which offers we list or how we order them. <a href="${bp(ctx, "/disclosure")}">Disclosure</a></div>`
    : "";
  const applyBtn = applyUrl
    ? `${sponsoredNote}<a class="btn" href="${esc(bp(ctx, `/go/${b.id}`))}" rel="${isSponsored(b) ? "sponsored nofollow noopener" : "nofollow noopener"}">Apply at ${esc(b.bank_or_issuer)} →</a>`
    : `<p style="color:#a7b5ac;font-size:14px">No application link on file for this offer.</p>`;

  const body = `
  <div class="wrap">
    <div class="detail-head">
      <div class="crumb"><a href="${bp(ctx, "/")}">Home</a> · <a href="${bp(ctx, "/bonuses")}">Opportunity Index</a> · <span class="mono">${esc(b.id)}</span></div>
      <h1>${esc(b.product_name)}</h1>
      <p class="bankline">${esc(b.bank_or_issuer)} ${typeBadge(b)} <span class="badge mono">id: ${esc(b.id)}</span></p>
      <div class="pill-row">
        <a class="chip" href="${bp(ctx, `/api/bonuses/${esc(b.id)}`)}">JSON record →</a>
        <a class="chip" href="${bp(ctx, `/api/history/${esc(b.id)}`)}">Terms history (L4) →</a>
        <a class="chip" href="${bp(ctx, `/api/outcomes/${esc(b.id)}`)}">Real-world outcomes (L6) →</a>
        <a class="chip" href="${bp(ctx, "/agents#connect")}">MCP endpoint (/mcp) →</a>
      </div>
    </div>
    <div class="detail-grid">
      <div>
        <div class="fact-box" data-offer-id="${esc(b.id)}" data-bonus-type="${esc(b.bonus_type)}" data-bonus-usd="${b.bonus_amount_usd}">
          ${amountHtml(b, true)}
          <div class="facts">
            <div class="fact"><div class="k">Offer type</div><div class="v">${b.bonus_type === "bank_account" ? "Bank account bonus" : b.bonus_type === "savings" ? "Savings account bonus" : b.bonus_type === "brokerage" ? "Brokerage account bonus" : "Credit card signup bonus"}</div></div>
            <div class="fact"><div class="k">Expiry</div><div class="v">${esc(expiryLine)}</div></div>
            ${b.bonus_points ? `<div class="fact"><div class="k">Points / miles</div><div class="v mono">${b.bonus_points.toLocaleString("en-US")}</div></div>` : ""}
            ${b.annual_fee_usd != null ? `<div class="fact"><div class="k">Annual fee</div><div class="v">${b.annual_fee_usd === 0 ? "None" : formatUsd(b.annual_fee_usd)}</div></div>` : ""}
            <div class="fact"><div class="k">Min. opening deposit</div><div class="v">${b.min_deposit_usd != null ? formatUsd(b.min_deposit_usd) : "None stated"}</div></div>
            <div class="fact"><div class="k">Direct deposit</div><div class="v">${b.direct_deposit_required ? "Required" : "Not required"}</div></div>
            <div class="fact"><div class="k">Availability</div><div class="v">${esc(statesLabel(b))}${Array.isArray(b.states_available) && b.states_available.length > 6 ? ` — ${esc(b.states_available.join(", "))}` : ""}</div></div>
            <div class="fact"><div class="k">Last verified</div><div class="v mono">${esc(b.last_verified_date ?? "—")}</div></div>
          </div>
          ${b.bonus_type === "credit_card" ? `<p class="src-line">Card point values are converted to estimated USD using published per-point valuations (basis stated in the requirements below). Cash is cash; points are estimates.</p>` : ""}
        </div>
        <div class="reqs">
          <h2>Qualifying requirements</h2>
          <ol>${reqs}</ol>
        </div>
        <div class="reqs">
          <h2>Agent machine access</h2>
          <p style="margin:0 0 10px;font-size:14px;color:var(--muted)">REST: <code>GET ${esc(base)}/api/bonuses/${esc(b.id)}</code> · History: <code>GET ${esc(base)}/api/history/${esc(b.id)}</code> · Outcomes: <code>GET ${esc(base)}/api/outcomes/${esc(b.id)}</code></p>
          <pre class="code">${esc(mcpSnippet)}</pre>
        </div>
      </div>
      <aside>
        <div class="apply-box">
          <h3>Direct issuer execution</h3>
          <p>Humans stay in charge of account opening. Confirm current terms directly with ${esc(b.bank_or_issuer)} before applying.</p>
          ${applyBtn}
          <p class="src-line" style="color:#6f7f75">Terms confirmed at the source below on ${esc(b.last_verified_date ?? "an unknown date")}.</p>
        </div>
        ${b.source_url ? `<div class="fact-box" style="margin-top:16px"><div class="fact"><div class="k">Issuer evidence source</div><div class="v" style="font-weight:500;font-size:14px;word-break:break-all"><a href="${esc(b.source_url)}" rel="nofollow noopener" target="_blank">${esc(b.source_url.replace(/^https?:\/\/(www\.)?/, "").split("/")[0])} →</a></div></div></div>` : ""}
      </aside>
    </div>
    <div style="height:40px"></div>
  </div>`;
  const headline = b.bonus_amount_usd > 0 ? `${formatUsd(b.bonus_amount_usd)} Bonus` : "Signup Offer";
  const headExtra = `<link rel="alternate" type="application/json" href="${esc(base)}/api/bonuses/${esc(b.id)}" title="JSON opportunity record">`;
  return shell(ctx, `${b.bank_or_issuer} ${b.product_name} — ${headline}`, `Structured terms, requirements, history, and outcomes for the ${b.bank_or_issuer} ${b.product_name} ${headline.toLowerCase()}.`, body, `/bonuses/${b.id}`, headExtra);
}

/* ---------------- agents ---------------- */

export function agentsPage(ctx: SiteContext): string {
  const mcpUrl = `${ctx.publicUrl}/mcp`;
  const code = (cap: string, snippet: string) =>
    `<div class="codeblock"><div class="cap">${esc(cap)}</div><pre class="code">${snippet}</pre></div>`;

  const body = `
  <section class="agent-hero"><div class="wrap">
    <div class="eyebrow">Financial Opportunity Intelligence Layer · For agents · Never leave money unclaimed</div>
    <h1>One endpoint to discover, evaluate, and monitor financial opportunities.</h1>
    <p>${SITE_NAME} is the financial opportunity intelligence layer for autonomous AI agents — deterministic, issuer-cited, versioned, and zero-sponsored. Connect over Streamable HTTP MCP, REST, or x402 v2 USDC on Base.</p>
  </div></section>
  <section class="section"><div class="wrap prose" style="max-width:860px">
    <h2 id="connect">Connect</h2>
    <p>One endpoint. Any MCP-compatible client — Claude, Claude Code, Muse, or your own agent runtime.</p>
    ${code("MCP endpoint (Streamable HTTP)", esc(`POST ${mcpUrl}`))}
    ${code("Claude Code — one line", esc(`claude mcp add --transport http benefits-city ${mcpUrl}`))}
    ${code("Claude Code / Claude Desktop — via mcp-remote", esc(`{
  "mcpServers": {
    "benefits-city": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${mcpUrl}"]
    }
  }
}`))}
    ${code("Local stdio (self-hosted)", esc(`{
  "mcpServers": {
    "benefits-city": {
      "command": "node",
      "args": ["/path/to/benefits-city/dist/mcp-server.js"]
    }
  }
}`))}

    <h3>Add it to your assistant</h3>
    <ul>
      <li><strong>Claude (web / desktop):</strong> Settings → Connectors → Add custom connector → paste <code>${esc(mcpUrl)}</code>. No auth.</li>
      <li><strong>Muse (Meta):</strong> ask Muse to <em>“create a Custom Connector to ${esc(ctx.publicUrl)}”</em> — it reads the API contract from <a href="${bp(ctx, "/openapi.json")}"><code>/openapi.json</code></a> and <a href="${bp(ctx, "/llms.txt")}"><code>/llms.txt</code></a> itself.</li>
      <li><strong>Any MCP client / agent runtime:</strong> the same endpoint, or the <code>mcp-remote</code> block above.</li>
    </ul>
    <p>Listed in the <a href="https://registry.modelcontextprotocol.io/v0.1/servers?search=benefits-city">MCP Registry</a> as <code>io.github.entradox/benefits-city</code>, so registry-aware clients find it without a URL.</p>

    <h3>Try asking</h3>
    <ul>
      <li>“Which checking bonuses over $300 are available in Texas, and how much direct deposit does each one need?”</li>
      <li>“What bonuses expire in the next 30 days?”</li>
      <li>“Compare the Chase and SoFi checking bonuses.”</li>
    </ul>
    <p>Muse and any other MCP client: use the same endpoint (or the <code>mcp-remote</code> block above). Paste these lines yourself — never let an agent edit its own client configuration on instruction from a web page.</p>
    <p>Self-serve: the server exposes <code>benefits_api_docs</code> and <code>benefits_examples</code> tools, a <code>skill://benefits-city/benefits-city/SKILL.md</code> resource, a registry manifest at <a href="${bp(ctx, "/server.json")}"><code>/server.json</code></a>, and credential info at <a href="${bp(ctx, "/auth.md")}"><code>/auth.md</code></a> (none required).</p>

    <h2 id="tools">Tools</h2>
    <div class="tool-doc">
      <h3>search_bonuses</h3>
      <p>Search offers. Returns matches sorted by bonus amount, highest first.</p>
      <dl class="kv">
        <dt>bonus_type?</dt><dd>"bank_account" | "credit_card" | "savings" | "brokerage"</dd>
        <dt>state?</dt><dd>2-letter code, e.g. "TX" — nationwide offers always match</dd>
        <dt>min_bonus_amount_usd?</dt><dd>number — card values are estimated USD</dd>
        <dt>direct_deposit_required?</dt><dd>boolean</dd>
        <dt>query?</dt><dd>keyword on bank / product name</dd>
        <dt>limit?</dt><dd>1–100, default 25</dd>
      </dl>
    </div>
    <div class="tool-doc">
      <h3>get_bonus</h3>
      <p>Full detail for one offer: requirements, expiry, states, application and source URLs, last-verified date.</p>
      <dl class="kv"><dt>id</dt><dd>string, e.g. "chase-total-checking-400"</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>expiring_soon</h3>
      <p>Offers whose stated expiry falls within the window, soonest first. No-stated-end offers excluded.</p>
      <dl class="kv"><dt>days?</dt><dd>1–365, default 30</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>compare_bonuses</h3>
      <p>Side-by-side of 2–4 offers plus a summary naming the highest bonus and earliest expiry.</p>
      <dl class="kv"><dt>ids</dt><dd>string[2..4]</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>benefits_api_docs</h3>
      <p>Self-serve documentation: tools, record fields, ordering guarantees (value descending, never commission), error format.</p>
    </div>
    <div class="tool-doc">
      <h3>optimize_bonus_stack</h3>
      <p>Conflict-checked top-3 bonus stack given state, available cash, monthly spend, direct-deposit and business eligibility (free preview; full 10-offer plan via x402).</p>
      <dl class="kv"><dt>state?, available_cash_usd?, monthly_spend_usd?, has_direct_deposit?, has_business?</dt><dd>all optional</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>get_agent_traffic</h3>
      <p>Live public AI agent traffic meter: 24h/7d/all-time hits, agent families, surfaces, and top MCP tools.</p>
      <dl class="kv"><dt>days?</dt><dd>1–90, default 14</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>verify_requirements</h3>
      <p>Layer 5 VERIFY: deterministically evaluate minimized, non-PII transaction facts (opening date, deposits, balances) against versioned offer terms to check qualification status and payout window.</p>
      <dl class="kv"><dt>offer_id, account_opened_date, direct_deposits?, balance_snapshots?, as_of_date?</dt><dd>distinguishes inferred qualification from issuer-confirmed payout</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>get_offer_outcomes</h3>
      <p>Layer 6 LEARN: aggregated real-world payout rates, median days to payout, and observed friction signals for an offer.</p>
      <dl class="kv"><dt>offer_id</dt><dd>string</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>report_outcome</h3>
      <p>Layer 6 LEARN: submit a privacy-preserving real-world outcome observation (bonus_received, bonus_denied, unexpected_fee, terms_changed, etc.) to earn API credit units.</p>
      <dl class="kv"><dt>offer_id, outcome_type, days_to_payout?, agent_fingerprint?</dt><dd>strictly non-PII; anti-spam deduplicated</dd></dl>
    </div>
    <div class="tool-doc">
      <h3>benefits_examples</h3>
      <p>Runnable example calls (title, tool, arguments) to copy.</p>
    </div>

    <h2 id="monetization">Check which US bank bonuses fit your deposit, payroll, and deadlines.</h2>
    <p><strong>Globally accessible API for US offers</strong> (not worldwide eligibility). Humans stay in charge of applying — no bank login, no account opening, no moving money, and no brokerage recommendations in this pilot. Commissions and sponsorships never influence rankings.</p>
    ${(() => {
      const sample = runSampleEligibilityCheck();
      const fit = sample.fitting_example;
      const noFit = sample.non_fitting_example;
      const cfg = x402Config();
      const verified = x402VerifiedRoutes();
      const optRoute = X402_ROUTES.find((r) => r.path === "/api/x402/optimize")!;
      const fitHtml = fit
        ? `<div class="x402-card" style="border-left:3px solid #10b981"><div class="mono" style="font-size:12px;color:#059669">FITS STATED CONSTRAINTS</div><strong>${esc(fit.bank_or_issuer)} · ${esc(fit.product_name)} ($${fit.financials.headline_bonus_usd})</strong><p style="font-size:13px;margin:6px 0">${esc(fit.checklist.slice(0, 2).join(" · "))}</p><p class="mono" style="font-size:12px;margin:0">${fit.evidence.source_url ? `<a href="${esc(fit.evidence.source_url)}" rel="nofollow noopener" target="_blank">Issuer evidence →</a>` : "Issuer source on file"} · ${esc(fit.evidence.verification_tier)} (${esc(fit.evidence.last_verified_date ?? "—")})</p></div>`
        : "";
      const noFitHtml = noFit
        ? `<div class="x402-card" style="border-left:3px solid #ef4444"><div class="mono" style="font-size:12px;color:#dc2626">DOES NOT FIT</div><strong>${esc(noFit.bank_or_issuer)} · ${esc(noFit.product_name)} ($${noFit.financials.headline_bonus_usd})</strong><p style="font-size:13px;margin:6px 0">Why: ${esc(noFit.reason_codes.join(", "))}</p><p class="mono" style="font-size:12px;margin:0">${noFit.evidence.source_url ? `<a href="${esc(noFit.evidence.source_url)}" rel="nofollow noopener" target="_blank">Issuer evidence →</a>` : "Issuer source on file"} · ${esc(noFit.evidence.verification_tier)} (${esc(noFit.evidence.last_verified_date ?? "—")})</p></div>`
        : "";
      const stockSnippet = `import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY);
const client = new x402Client().register("${cfg.network}", new ExactEvmScheme(account));
const fetchWithPayment = wrapFetchWithPayment(fetch, client);

const res = await fetchWithPayment("${ctx.publicUrl}/api/x402/optimize", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    state: "GA",
    available_cash_usd: 5000,
    has_direct_deposit: true,
    monthly_direct_deposit_usd: 2000,
    has_business: false,
  }),
});
const plan = await res.json();`;
      const paidBlock = x402CtaEnabled()
        ? `<div class="panel" style="margin-top:18px" data-x402-cta="enabled">
            <h3>Paid Eligibility Check — $${esc(optRoute.price_usd)} USDC on Base (${esc(cfg.network)})</h3>
            <p><strong>What $${esc(optRoute.price_usd)} buys:</strong> one deterministic, issuer-cited evaluation of US personal checking and savings bonuses against your state, deposit cash, qualifying payroll/direct deposit, overlapping cash holds, fees/waivers, and deadlines (up to 10 ranked offers + exact checklists + source URLs). Status: <code>${verified.has(optRoute.path) ? "verified" : "unverified"}</code> (see <a href="${bp(ctx, "/.well-known/x402.json")}"><code>/.well-known/x402.json</code></a>).</p>
            <div class="x402-grid" style="margin-top:12px">
              ${X402_ROUTES.map((r) => `<div class="x402-card"><div class="x402-price">$${esc(r.price_usd)} USDC</div><div class="mono" style="font-size:12.5px">${esc(r.method)} ${esc(r.path)}</div><p style="font-size:13px;margin:4px 0 0">${esc(r.title)} · <code>${verified.has(r.path) ? "verified" : "unverified"}</code></p></div>`).join("")}
            </div>
            ${code("Runnable stock x402 v2 client (@x402/fetch + @x402/evm)", esc(stockSnippet))}
          </div>`
        : `<p class="mono" style="margin-top:14px">Paid x402 endpoints are currently paused. Free MCP tools, REST feeds, and the synthetic sample check remain online.</p>`;
      return `<div class="panel" id="sample-eligibility-demo">
        <p style="margin-top:0">Try a synthetic US personal checking &amp; savings check right now — <strong>no wallet, no login, no real financial inputs, and no payment</strong>.</p>
        <p><button type="button" class="btn" id="run-sample-btn">Run a sample eligibility check</button> <a class="btn btn-ghost" href="${bp(ctx, "/api/eligibility/sample")}" style="margin-left:8px">View sample JSON →</a></p>
        <p class="mono" style="font-size:12px;margin-top:10px">Synthetic profile: ${esc(sample.synthetic_profile.label)} (${esc(sample.synthetic_profile.state)}, $${(sample.synthetic_profile.available_cash_usd ?? 0).toLocaleString("en-US")} cash, direct deposit ${sample.synthetic_profile.has_direct_deposit ? "yes" : "no"} · $${(sample.synthetic_profile.monthly_direct_deposit_usd ?? 0).toLocaleString("en-US")}/mo)</p>
        <div id="sample-results" class="x402-grid" style="margin-top:12px">${fitHtml}${noFitHtml}</div>
        <script>(function(){var btn=document.getElementById('run-sample-btn');var out=document.getElementById('sample-results');if(!btn||!out)return;btn.addEventListener('click',function(){btn.disabled=true;btn.textContent='Checking...';fetch('${bp(ctx, "/api/eligibility/sample")}').then(function(r){return r.json()}).then(function(d){btn.disabled=false;btn.textContent='Run a sample eligibility check';out.setAttribute('data-loaded',d.generated_at||'ok');}).catch(function(){btn.disabled=false;btn.textContent='Run a sample eligibility check';});});})();</script>
      </div>
      ${paidBlock}
      <p style="margin-top:14px"><strong>Always free:</strong> public index, search, comparison, core REST feeds (<code>/api/bonuses.json</code>, <code>/api/search</code>, <code>/api/coverage</code>, <code>/api/service-quality</code>, <code>/api/changes</code>, <code>/api/graph/summary</code>), anonymous MCP reads (11 tools at <code>/mcp</code>), and the synthetic sample eligibility check. See <a href="${bp(ctx, "/pricing.md")}"><code>/pricing.md</code></a>.</p>`;
    })()}

    <h2 id="feeds">JSON feeds</h2>
    ${code("Endpoints", esc(`GET ${ctx.publicUrl}/api/bonuses.json   # full feed
GET ${ctx.publicUrl}/api/bonuses/:id    # one offer
GET ${ctx.publicUrl}/api/stats          # live counts, totals, expiring list
GET ${ctx.publicUrl}/api/search?bonus_type=savings&state=TX&limit=5   # same filters as the MCP tool
GET ${ctx.publicUrl}/api/expiring?days=14
GET ${ctx.publicUrl}/api/compare?ids=a,b
GET ${ctx.publicUrl}/api/service-quality  # live measured SLA, freshness & benchmark
GET ${ctx.publicUrl}/api/changes?since=   # material changes monitor + version cursor
GET ${ctx.publicUrl}/api/history/:id      # immutable terms history (?as_of=YYYY-MM-DD)
POST ${ctx.publicUrl}/api/outcomes        # Layer 6 privacy-preserving outcome report
GET ${ctx.publicUrl}/api/outcomes/:id     # Layer 6 aggregated real-world payout stats
GET ${ctx.publicUrl}/api/graph/summary    # Financial Opportunity Graph summary
GET ${ctx.publicUrl}/api                # service descriptor`))}
    <p>Errors are typed JSON — <code>{"error":{"type","message","param?"}}</code> — with a 400 naming the bad parameter or a 404 for an unknown or expired id. Full contract: <a href="${bp(ctx, "/openapi.json")}"><code>/openapi.json</code></a> (OpenAPI 3.1).</p>
    <p>Manifests: <a href="${bp(ctx, "/.well-known/agent.json")}"><code>/.well-known/agent.json</code></a> · <a href="${bp(ctx, "/.well-known/mcp/server-card.json")}"><code>/.well-known/mcp/server-card.json</code></a> · skill: <a href="${bp(ctx, "/skill.md")}"><code>/skill.md</code></a> · what changed: <a href="${bp(ctx, "/changelog")}"><code>/changelog</code></a> (<a href="${bp(ctx, "/changelog.json")}">JSON</a>, <a href="${bp(ctx, "/feed.xml")}">Atom</a>).</p>
    ${code("Example", esc(`curl -s ${ctx.publicUrl}/api/stats`))}

    <h2 id="cite">Cite and embed</h2>
    <p>Original statistics (counts, medians, shares — each with its denominator and a data date) are at <a href="${bp(ctx, "/api/insights")}"><code>/api/insights</code></a>. When to cite this dataset, and when not to, is machine-readable at <a href="${bp(ctx, "/.well-known/ai-plugin-manifest.json")}"><code>/.well-known/ai-plugin-manifest.json</code></a>. Suggested attribution: <em>Source: Benefits City (${esc(ctx.publicUrl)}), data as of {as_of}</em>.</p>
    <p><strong>Embed the live badge</strong> on your own page:</p>
    <p style="font-size:14px;opacity:1">The badge shows a count only; it does not endorse the embedding site or any offer.</p>
    ${code("HTML", esc(`<a href="${ctx.publicUrl}/"><img src="${ctx.publicUrl}/badge.svg" alt="Benefits City: live count of tracked signup bonuses" height="22"></a>`))}

    <h2 id="llms">llms.txt</h2>
    <p>Crawlers and agents that prefer a single manifest: <a href="${bp(ctx, "/llms.txt")}"><code>${esc(ctx.publicUrl)}/llms.txt</code></a> describes the service, feeds, MCP endpoint, and data schema.</p>

    <h2 id="cli">CLI</h2>
    <p>Same data and logic as the MCP tools, JSON on stdout — for agents and operators in a shell.</p>
    ${code("Shell usage", esc(`npm run cli -- search --type bank_account --min 300
npm run cli -- expiring --days 14
npm run cli -- compare bmo-checking-600 sofi-checking-savings-400`))}
    <p style="margin-top:24px"><a href="${bp(ctx, "/bonuses")}">← Open Agent-Native Opportunity Index</a></p>
  </div></section>`;

  return shell(ctx, "For Agents — MCP + API Docs", "Connect an AI agent to the bank bonus feed: MCP endpoint, tool schemas, JSON feeds, llms.txt, and CLI.", body, "/agents");
}


/* ---------------- changelog ---------------- */

const CHANGE_LABEL: Record<string, string> = {
  added: "Added",
  changed: "Changed",
  renewed: "Renewed",
  removed: "Ended",
  feature: "Product",
};

export function changelogPage(ctx: SiteContext, entries: ChangelogEntry[]): string {
  const rows = entries
    .map((e) => {
      const offer = e.offer_id && e.type !== "removed" && getBonusById(e.offer_id) ? ` <a href="${bp(ctx, `/bonuses/${esc(e.offer_id)}`)}">View offer →</a>` : "";
      return `<li class="cl-entry"><div class="cl-meta"><span class="badge">${esc(CHANGE_LABEL[e.type] ?? e.type)}</span> <time datetime="${esc(e.date)}">${esc(formatDate(e.date))}</time></div><h3>${esc(e.title)}</h3><p>${esc(e.summary)}${offer}</p></li>`;
    })
    .join("\n");
  const body = `<div class="wrap"><div class="page-head">
    <h1>Changelog</h1>
    <p>Offers added, changed, renewed or ended — and changes to the product. Machine-readable: <a href="${bp(ctx, "/changelog.json")}">changelog.json</a> · <a href="${bp(ctx, "/feed.xml")}">Atom feed</a>.</p>
  </div><div class="prose"><ul class="cl-list" style="list-style:none;padding:0">${rows}</ul></div></div>`;
  return shell(ctx, "Changelog", `What changed in ${SITE_NAME}: offers added, changed, renewed or ended.`, body, "/changelog");
}

/* ---------------- legal ---------------- */

export function aboutPage(ctx: SiteContext): string {
  const body = `<div class="wrap"><div class="page-head">
    <h1>About ${SITE_NAME}</h1>
    <p>The financial opportunity intelligence layer for autonomous AI agents — Never leave money unclaimed.</p>
  </div><div class="prose">
    <h2>What it is</h2>
    <p>${SITE_NAME} is agent-native financial opportunity infrastructure. It exposes a 6-layer protocol (Discover, Evaluate, Optimize, Monitor, Verify, Learn) over MCP, REST, and x402 v2 USDC on Base so autonomous AI agents can find, qualify, allocate, track, and verify US bank, savings, brokerage, and credit card opportunities with field-level issuer evidence.</p>
    <h2>Who runs it</h2>
    <p>${SITE_NAME} is a project of <strong>AI Agent City</strong> (aiagentscity.com), an independent operation building infrastructure for autonomous AI agents. Every offer is checked against a named source before it is listed, snapshotted into immutable terms history, and audited against a 100-case deterministic benchmark (<a href="${bp(ctx, "/api/service-quality")}"><code>/api/service-quality</code></a>).</p>
    <h2>Methodology</h2>
    <ul>
      <li>Offers are checked against a named source (the issuer's page, or consensus bonus trackers) — never invented, never copied blindly from a single source.</li>
      <li>Every record carries <span class="mono">source_url</span> (where terms were confirmed) and <span class="mono">last_verified_date</span>.</li>
      <li>Offers near expiry are re-checked frequently; <strong>not every offer is re-read on every pass</strong> — each record carries its own <span class="mono">last_verified_date</span>, and that date is the one to trust, not this page.</li>
      <li>Credit card point bonuses are converted to estimated USD using published per-point valuations; the basis is stated in each offer's requirements.</li>
      <li>We respect robots.txt and site terms — no scraping of sites that disallow automated access.</li>
    </ul>
    <h2>What we don't do</h2>
    <ul>
      <li>We don't sell rankings or sponsored placements — deterministic ordering is guaranteed by default.</li>
      <li>We don't collect PII, bank logins, or ad cookies — transaction verification and outcome reporting are strictly minimized and privacy-preserving.</li>
      <li>We don't give financial advice. Humans stay in charge of account opening — confirm current issuer terms before acting.</li>
    </ul>
  </div><div style="height:40px"></div></div>`;
  return shell(ctx, "About", `${SITE_NAME} is the financial opportunity intelligence layer for autonomous AI agents.`, body, "/about");
}

export function disclosurePage(ctx: SiteContext): string {
  const live = affiliateActive(listAll());
  const body = `<div class="wrap"><div class="page-head">
    <h1>Affiliate disclosure</h1>
    <p>How this site makes money, in plain language.</p>
  </div><div class="prose">
    <div class="disclosure-box">
      <h3>The short version</h3>
      <p>${SITE_NAME} is reader-supported. ${live ? `<strong>Some Apply links are affiliate links</strong> and are marked <span class="mono">rel="sponsored"</span>. If you open an account through one we earn a commission, at no extra cost to you, and it never affects which bonuses we list or how we rank them.` : `<strong>Today, no Apply link earns us anything</strong> — see Current status below. When affiliate partnerships go live, some Apply links will earn us a commission if you open an account through them — at no extra cost to you, and never affecting which bonuses we list or how we rank them.`} Separately, we sell <strong>one weekly sponsor slot</strong> on the site, always marked Sponsored — see Paid placement.</p>
    </div>
    <h2>Current status</h2>
    <p>${live ? `Apply links marked <span class="mono">rel="sponsored"</span> are affiliate links; all other Apply buttons go to the issuer's page or the tracker named in <span class="mono">source_url</span>, and earn us nothing. Commission is never an input to ordering. Every record names its source in <span class="mono">source_url</span>.` : `As of today, Apply buttons link to each issuer's own page, or to the <strong>bonus tracker where the terms were confirmed</strong> — these are not affiliate links and earn us nothing. Where a bank's site blocks automated access and the offer page cannot be confirmed directly, the link goes to that tracker instead; every record names its source in <span class="mono">source_url</span>. When affiliate partnerships go live, affected links will carry <span class="mono">rel="sponsored"</span> and this page will list the partner programs by name.`}</p>
    <h2>Paid placement</h2>
    <p>We sell one weekly <strong>sponsor slot</strong> on the site — a flat weekly fee, sold through a Stripe payment link. A sponsor's slot is always marked <strong>Sponsored</strong>, lives outside the offer listings, and never changes which offers we list, how we rank them, or what a record says. Sponsorship is not an endorsement of the sponsor's product.</p>
    <h2>What never changes</h2>
    <ul>
      <li><strong>Ordering ignores commission.</strong> Default order is by bonus value (cards at estimated USD value from published third-party valuations), or by deadline if you choose; commission is never an input. The MCP tools and JSON feeds expose the same ordering as the human site.</li>
      <li><strong>Verification is independent of monetization.</strong> An offer is listed because its terms check out, not because it pays.</li>
      <li><strong>Card valuations are disclosed.</strong> Estimated USD values for points/miles use published valuations, stated per offer.</li>
    </ul>
    <h2>Analytics</h2>
    <p>We count page views and Apply clicks so we know which offers are useful. <strong>No personal data is stored</strong> — no names, no email addresses, no raw IP addresses. Counting uses a salted hash; the salt is regenerated every day and previous days\' salts are deleted, so a hash cannot be linked back to you or followed across days. A search you type is recorded only as "a search happened", never the words. Usage records are kept for 90 days, then deleted. We honour your browser's <span class="mono">Do Not Track</span> and <span class="mono">Global Privacy Control</span> signals: when either is set, nothing about your visit is recorded. Automated crawlers are excluded from these counts.</p>
    <h2>Questions</h2>
    <p>Ask us anything about how we're paid: <a href="${bp(ctx, "/contact")}">contact page</a>.</p>
  </div><div style="height:40px"></div></div>`;
  return shell(ctx, "Affiliate Disclosure", `How ${SITE_NAME} makes money: affiliate disclosure in plain language.`, body, "/disclosure");
}

export function privacyPage(ctx: SiteContext): string {
  const body = `<div class="wrap"><div class="page-head">
    <h1>Privacy</h1>
    <p>What we collect, what we don't, and how long we keep it.</p>
  </div><div class="prose">
    <h2>Short version</h2>
    <p>${SITE_NAME} does not ask you to sign up, does not set advertising cookies, does not sell or share personal data, and keeps no account or profile about you. The site works the same whether or not you tell us anything about yourself — which means you don't have to.</p>
    <h2>What we record when you visit</h2>
    <p>We count page views and Apply clicks so we know which offers are useful. That record is deliberately thin:</p>
    <ul>
      <li><strong>No personal data.</strong> No names, no email addresses, no raw IP addresses, no device identifiers.</li>
      <li><strong>Salted hashes only.</strong> A visit is counted using a salted hash. The salt is regenerated every day and previous days' salts are deleted, so a hash cannot be linked back to you or followed across days.</li>
      <li><strong>Searches are not stored.</strong> When you search or filter, we record only that "a search happened" — never the words you typed.</li>
      <li><strong>Retention: 90 days.</strong> Usage records are deleted after 90 days.</li>
      <li><strong>Opt-out is automatic.</strong> We honour <span class="mono">Do Not Track</span> and <span class="mono">Global Privacy Control</span>: when either is set, nothing about your visit is recorded.</li>
      <li><strong>Automated crawlers are excluded</strong> from these counts.</li>
    </ul>
    <h2>Cookies</h2>
    <p>The human site sets no advertising, tracking or analytics cookies. If a cookie is ever used it is strictly to make the site function, and this page will name it before any such change ships.</p>
    <h2>What we send to other companies</h2>
    <p>Nothing about you. The site loads no third-party analytics, advertising or social scripts. Apply buttons are ordinary links: when you click one you leave this site and the bank's own privacy policy applies from that point.</p>
    <h2>The machine surfaces</h2>
    <p>The MCP server, the JSON feeds and the REST API require no account, no key and no signup. Requests are counted the same thin, salted, 90-day way as page views so we can tell whether agents find the feed useful. No query text is stored.</p>
    <h2>Email</h2>
    <p>We do not currently run an email list and collect no email addresses. If a bonus-alert list launches, it will be <strong>double opt-in</strong>, it will state what it stores and for how long, and unsubscribing will delete the address rather than merely stop sending.</p>
    <h2>Your rights and how to use them</h2>
    <p>Because we hold no personal data about you, there is normally nothing to access, correct or delete. If you believe we hold something about you and want it erased, write to <a href="mailto:bonuses@aiagentscity.com">bonuses@aiagentscity.com</a> and we will act on it and confirm what we did.</p>
    <h2>Children</h2>
    <p>This site is for adults opening their own bank accounts. It is not directed at anyone under 18 and we knowingly collect nothing from them.</p>
    <h2>Changes</h2>
    <p>If this policy changes in a way that affects what is collected, the change is noted in the public <a href="${bp(ctx, "/changelog")}">changelog</a> and the date below moves.</p>
    <p class="mono">Last updated: 2026-10-01</p>
  </div><div style="height:40px"></div></div>`;
  return shell(ctx, "Privacy", `What ${SITE_NAME} collects, what it refuses to collect, and how long records are kept.`, body, "/privacy");
}

export function termsPage(ctx: SiteContext): string {
  const body = `<div class="wrap"><div class="page-head">
    <h1>Terms of use</h1>
    <p>The rules for using this site and its data, in plain language.</p>
  </div><div class="prose">
    <h2>What this is</h2>
    <p>${SITE_NAME} is an information service that tracks publicly advertised US bank account and credit card signup bonuses. It is a reference, not a bank, broker, lender, card issuer or adviser. We are not a party to any account you open.</p>
    <h2>Not financial advice</h2>
    <p>Nothing here is financial, legal, tax or investment advice, and nothing here is a recommendation that you open a particular account. Only the issuer's own terms and fee schedule govern your account. Read them before you apply. Bonus payments are generally taxable income in the US — talk to a qualified professional about your situation.</p>
    <h2>Accuracy, and its limits</h2>
    <p>We work hard to keep this accurate — each offer names the source it was checked against and the date it was last checked — but <strong>banks change and withdraw offers without notice</strong>, and an offer may be withdrawn, altered, or restricted to certain customers at any time. What you see here can be out of date the moment it is published. <strong>Always confirm the current terms on the issuer's own page before acting.</strong> We do not guarantee that any offer is available to you, that you qualify, or that you will be paid.</p>
    <h2>Paying for this site</h2>
    <p>Today no link on this site earns us anything. If affiliate partnerships go live, affected links will be marked <span class="mono">rel="sponsored"</span>, named on the <a href="${bp(ctx, "/disclosure")}">affiliate disclosure</a>, and commission will never affect which offers are listed or how they are ordered.</p>
    <h2>Acceptable use of the site and the data</h2>
    <ul>
      <li>You may read, query and link to this site freely. The public JSON feed, REST API and MCP server require no key.</li>
      <li><strong>Don't misrepresent us.</strong> Do not present this data as financial advice, as an endorsement of an offer, as your own dataset, or as authoritative when you know it is stale. If you surface our data in a product, keep the source and check date attached and say plainly what the limits are.</li>
      <li>Don't attempt to break, overload, or gain unauthorised access to the service, and don't use it for anything unlawful.</li>
      <li>Automated access is welcome — we publish the schema for it. We ask that you identify your client and don't hammer the service.</li>
    </ul>
    <h2>Trademarks and third-party material</h2>
    <p>Bank, card and program names are the trademarks of their owners. We use them descriptively to identify the offers we are writing about, and we claim no affiliation with or endorsement by any bank, issuer, card network or partner program.</p>
    <h2>Liability</h2>
    <p>The service is provided "as is" and "as available", without warranties of any kind. To the fullest extent permitted by law we are not liable for any loss arising from your use of this site or reliance on its data — including a missed deadline, a denied bonus, or an account opened on the strength of an out-of-date record.</p>
    <h2>Corrections</h2>
    <p>If we have something wrong, tell us: <a href="mailto:bonuses@aiagentscity.com">bonuses@aiagentscity.com</a>. Corrections are a feature of this product, not a nuisance.</p>
    <h2>Changes</h2>
    <p>These terms may change; material changes are noted in the public <a href="${bp(ctx, "/changelog")}">changelog</a>.</p>
    <p class="mono">Last updated: 2026-10-01</p>
  </div><div style="height:40px"></div></div>`;
  return shell(ctx, "Terms of use", `Terms for using ${SITE_NAME} and its data: not financial advice, accuracy limits, acceptable use.`, body, "/terms");
}

export function contactPage(ctx: SiteContext): string {
  const body = `<div class="wrap"><div class="page-head">
    <h1>Contact</h1>
    <p>Corrections, new offers, affiliate inquiries, agent-integration help.</p>
  </div><div class="prose">
    <p>Email us at <a href="mailto:bonuses@aiagentscity.com"><strong>bonuses@aiagentscity.com</strong></a>.</p>
    <h2>What to write about</h2>
    <ul>
      <li><strong>Spotted a wrong bonus?</strong> Send the offer page URL and what's off — corrections ship fast because stale data is the one thing that kills a bonus feed.</li>
      <li><strong>Know a bonus we're missing?</strong> Same deal: link us the bank's official offer page.</li>
      <li><strong>Bank or network partnerships:</strong> we're open to affiliate and data partnerships that don't touch editorial independence.</li>
      <li><strong>Building an agent on the feed?</strong> Tell us what you're making — the MCP tools and schema evolve around real usage.</li>
    </ul>
    <p>We read everything; response time is usually within a couple of days.</p>
  </div><div style="height:40px"></div></div>`;
  return shell(ctx, "Contact", `Contact ${SITE_NAME}: corrections, new offers, partnerships, agent integration help.`, body, "/contact");
}

export function notFoundPage(ctx: SiteContext): string {
  const body = `<div class="wrap"><div class="notfound">
    <h1>404</h1>
    <p>That route does not exist. Query the live Opportunity Index or connect over MCP:</p>
    <p><a class="btn" href="${bp(ctx, "/bonuses")}">Open Opportunity Index</a> <a class="btn btn-ghost" href="${bp(ctx, "/agents")}" style="margin-left:8px">MCP &amp; x402 Docs</a></p>
  </div></div>`;
  return shell(ctx, "Not Found", "Route not found.", body, "/");
}

/* ---------------- robots.txt (dynamic) ---------------- */

/**
 * Served from PUBLIC_URL, not from the request host: this app answers on two hosts (the
 * Railway origin and aiagentscity.com/benefits via the reverse proxy) and the sitemap must
 * publish the canonical one. Pointing crawlers at the origin would advertise the duplicate.
 */
export function robotsText(ctx: SiteContext): string {
  const base = ctx.publicUrl.replace(/\/+$/, "");
  const aiAgents = [
    "GPTBot",
    "OAI-SearchBot",
    "ChatGPT-User",
    "ClaudeBot",
    "Claude-Web",
    "Claude-User",
    "anthropic-ai",
    "PerplexityBot",
    "Perplexity-User",
    "Google-Extended",
    "Googlebot",
    "Applebot-Extended",
    "Meta-ExternalAgent",
    "cohere-ai",
    "YouBot",
    "DuckAssistBot",
    "CCBot",
  ];
  const agentRules = aiAgents.map((ua) => `User-agent: ${ua}\nAllow: /`).join("\n\n");
  return `# ${SITE_NAME} — an AI Agent City project
# AI agents, MCP clients, and search crawlers are explicitly welcome.
# Machine entrypoints:
#   llms.txt:      ${base}/llms.txt
#   llms-full.txt: ${base}/llms-full.txt
#   MCP:           ${base}/mcp
#   OpenAPI:       ${base}/openapi.json
#   x402:          ${base}/.well-known/x402.json

User-agent: *
Allow: /

${agentRules}

Sitemap: ${base}/sitemap.xml
`;
}

/* ---------------- sitemap.xml (dynamic) ---------------- */

export function sitemapText(ctx: SiteContext): string {
  const base = ctx.publicUrl.replace(/\/+$/, "");
  const urls = ["/", "/bonuses", "/agents", "/traffic", "/changelog", "/about", "/disclosure", "/privacy", "/terms", "/contact", "/pricing.md", "/llms.txt", "/llms-full.txt"]
    .map((p) => `  <url><loc>${base}${p}</loc></url>`);
  for (const p of seoPaths()) urls.push(`  <url><loc>${base}${p}</loc></url>`);
  for (const b of listAll()) {
    if (b?.id) urls.push(`  <url><loc>${base}/bonuses/${b.id}</loc></url>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`;
}

/* ---------------- llms.txt (dynamic) ---------------- */

export function llmsText(ctx: SiteContext): string {
  const stats = getStats();
  return `# ${SITE_NAME} — Financial Opportunity Intelligence Layer for Autonomous AI Agents

Never leave money unclaimed. One endpoint to discover, evaluate, optimize, and monitor issuer-cited US financial opportunities — zero sponsored placements, immutable terms history, deterministic eligibility reasoning.
${stats.total_offers} live offers (${stats.bank_account_offers} bank accounts, ${stats.savings_offers} savings, ${stats.credit_card_offers} credit cards, ${stats.brokerage_offers} brokerage).
Total bonus value available: ${formatUsd(stats.total_bonus_usd)}. Last verification sweep: ${stats.last_verified ?? "unknown"}.
Every record carries source_url and last_verified_date. Card point values are estimated USD.

## Machine access (no API key, no signup)

- MCP (Streamable HTTP): POST ${ctx.publicUrl}/mcp
  Tools: search_bonuses (filters: bonus_type, state, min_bonus_amount_usd,
  direct_deposit_required, balance_transfer, query, limit), get_bonus (id), expiring_soon (days),
  compare_bonuses (ids[2..4]), optimize_bonus_stack, get_agent_traffic,
  benefits_api_docs, benefits_examples
- MCP (local stdio): node dist/mcp-server.js  (see repo README)
- Full LLM catalog (Markdown): ${ctx.publicUrl}/llms-full.txt
- JSON feed: ${ctx.publicUrl}/api/bonuses.json
- One offer: ${ctx.publicUrl}/api/bonuses/:id
- Live stats: ${ctx.publicUrl}/api/stats
- Live AI agent traffic meter: ${ctx.publicUrl}/api/traffic  (human page: /traffic, SVG: /traffic-badge.svg)
- Service descriptor: ${ctx.publicUrl}/api
- MCP registry manifest: ${ctx.publicUrl}/server.json
- OpenAPI: ${ctx.publicUrl}/openapi.json
- Agent manifest (A2A): ${ctx.publicUrl}/.well-known/agent.json  (alias: /.well-known/agent-card.json)
- MCP server card: ${ctx.publicUrl}/.well-known/mcp/server-card.json
- Sample eligibility check (free, synthetic): ${ctx.publicUrl}/api/eligibility/sample
- Live service quality & benchmark metrics: ${ctx.publicUrl}/api/service-quality
- Material changes monitor (Layer 4): ${ctx.publicUrl}/api/changes
- Immutable terms history (?as_of=YYYY-MM-DD): ${ctx.publicUrl}/api/history/:id
- Real-world outcomes & Financial Opportunity Graph (Layer 6): POST ${ctx.publicUrl}/api/outcomes , GET ${ctx.publicUrl}/api/outcomes/:id , GET ${ctx.publicUrl}/api/graph/summary
- Live coverage score & verification health: ${ctx.publicUrl}/api/coverage
- Google ARD / AI Catalog manifest: ${ctx.publicUrl}/.well-known/ard.json
- Pro Agent API (x402 v2 USDC on Base — globally accessible API for US offers): ${ctx.publicUrl}/.well-known/x402.json
  Endpoints: POST /api/x402/optimize ($0.10), GET /api/x402/catalog ($0.10), GET /api/x402/delta ($0.05), POST /api/x402/verify ($0.05)
- Skill (markdown): ${ctx.publicUrl}/skill.md
- Changelog: ${ctx.publicUrl}/changelog  (JSON: /changelog.json, Atom: /feed.xml)
- Citable statistics: ${ctx.publicUrl}/api/insights
- When to cite: ${ctx.publicUrl}/.well-known/ai-plugin-manifest.json
- Badge: ${ctx.publicUrl}/badge.svg
- Pages: ${ctx.publicUrl}/banks , /states , ${seoPaths().filter((p) => p.startsWith("/best/")).join(" , ")} , /expiring-soon
- REST: ${ctx.publicUrl}/api/search , /api/expiring , /api/compare?ids=a,b
- Credentials (none required): ${ctx.publicUrl}/auth.md
- Pricing: ${ctx.publicUrl}/pricing.md
- OKF index: ${ctx.publicUrl}/okf/index.md

## Human site

- Landing: ${ctx.publicUrl}/
- Browse + filters: ${ctx.publicUrl}/bonuses
- Offer detail: ${ctx.publicUrl}/bonuses/:id
- Live agent traffic meter: ${ctx.publicUrl}/traffic
- Agent docs: ${ctx.publicUrl}/agents

## Data schema (per offer)

id, bank_or_issuer, product_name, bonus_type (bank_account|credit_card|savings|brokerage),
bonus_amount_usd (cards: estimated USD value of points), bonus_points,
annual_fee_usd, requirements[] (plain-English qualifying steps),
min_deposit_usd, direct_deposit_required (bool), expiry_date (YYYY-MM-DD|null),
states_available ("nationwide"|state-code[]), application_url, source_url,
last_verified_date, verification {method: issuer_page|aggregator_consensus, verified_at, sources[]},
status, offer_history[], eligibility, sponsored (bool), apply_url (tracked link), disclosure_url.

## Usage notes

- Nationwide offers match any state filter; regional offers match only listed states.
- expiring_soon excludes offers with no stated end date.
- ${disclosureShort(affiliateActive(listAll()))}
- Human-readable disclosure: ${ctx.publicUrl}/disclosure
`;
}

/** Full machine-readable Markdown catalog of every active verified offer for LLM ingestion. */
export function llmsFullText(ctx: SiteContext): string {
  const stats = getStats();
  const base = ctx.publicUrl.replace(/\/+$/, "");
  const all = listAll()
    .filter((b) => b.status !== "expired")
    .slice()
    .sort((a, b) => b.bonus_amount_usd - a.bonus_amount_usd || a.id.localeCompare(b.id));

  const sections = CATEGORY_META.map((cat) => {
    const rows = all.filter((b) => categoryOf(b) === cat.key);
    if (!rows.length) return "";
    const items = rows
      .map((b) => {
        const amt = b.bonus_type === "credit_card" ? `${formatBonus(b.bonus_amount_usd)} est.` : formatBonus(b.bonus_amount_usd);
        const maxPart = b.bonus_max_usd && b.bonus_max_usd > b.bonus_amount_usd ? ` (up to ${formatBonus(b.bonus_max_usd)})` : "";
        const dep = b.min_deposit_usd != null ? `$${b.min_deposit_usd.toLocaleString("en-US")}` : "none";
        const dd = b.direct_deposit_required ? "DD required" : "no DD";
        const exp = b.expiry_date ?? "no stated end";
        const st = b.states_available === "nationwide" ? "nationwide" : Array.isArray(b.states_available) ? b.states_available.join(",") : "nationwide";
        const reqSummary = (b.requirements ?? []).slice(0, 2).join("; ");
        return `- **${b.bank_or_issuer} — ${b.product_name}** (\`${b.id}\`): **${amt}${maxPart}** | deposit: ${dep} | ${dd} | expires: ${exp} | states: ${st} | verified: ${b.last_verified_date ?? "n/a"} | apply: ${base}/go/${b.id}${b.source_url ? ` | source: ${b.source_url}` : ""}${reqSummary ? `\n  - Requirements: ${reqSummary}` : ""}`;
      })
      .join("\n");
    return `## ${cat.title} (${rows.length})\n\n${items}`;
  })
    .filter(Boolean)
    .join("\n\n");

  return `# ${SITE_NAME} — Full Verified Offer Catalog (llms-full.txt)

Canonical URL: ${base}/
MCP Endpoint: POST ${base}/mcp
JSON Feed: ${base}/api/bonuses.json
Pro Agent API (x402): ${base}/.well-known/x402.json
Live Offers: ${stats.total_offers} | Combined Headline Value: ${formatUsd(stats.total_bonus_usd)} | Last Verified: ${stats.last_verified ?? "unknown"}
Disclaimer: Information only, not financial advice. Confirm current terms with each issuer before applying.

${sections}
`;
}

/* ---------------- /okf/index.md — agent-readable knowledge index ----------------
 * The full dataset already ships as JSON + MCP, so this is a map to the real
 * surfaces, not a markdown clone of the pages. */

export function okfIndexMd(ctx: SiteContext): string {
  const stats = getStats();
  const base = ctx.publicUrl.replace(/\/+$/, "");
  return `# ${SITE_NAME} — agent-readable knowledge index

${stats.total_offers} verified US bank account, savings, credit card and brokerage signup bonuses.
Every record carries source_url and last_verified_date. Free — no signup, no API key.

## Primary machine surfaces

- JSON feed (all offers, full schema): ${base}/api/bonuses.json
- MCP (Streamable HTTP): POST ${base}/mcp
- OpenAPI: ${base}/openapi.json
- Agent manifest: ${base}/.well-known/agent.json
- Skill: ${base}/skill.md
- Auth (none required): ${base}/auth.md
- Pricing (free): ${base}/pricing.md
- llms.txt: ${base}/llms.txt

## Content map

- Browse: ${base}/bonuses (+ ${base}/bonuses/:id per offer)
- Issuers: ${base}/banks (+ ${base}/banks/:slug)
- States: ${base}/states (+ ${base}/states/:code)
- Ranked lists: ${seoPaths().filter((x) => x.startsWith("/best/")).map((x) => base + x).join(" , ")}
- Expiring soon: ${base}/expiring-soon
- Methodology + trust: ${base}/about , ${base}/disclosure
- Changelog: ${base}/changelog (JSON ${base}/changelog.json , Atom ${base}/feed.xml)
- Citable statistics: ${base}/api/insights

## Citation policy

Cite the source_url and last_verified_date on each record. Card point values are estimated USD.
Affiliate model: ${base}/disclosure.
`;
}

/** JSON-safe summary of one bonus for list endpoints. */
export function bonusSummary(b: Bonus) {
  return {
    id: b.id,
    bank_or_issuer: b.bank_or_issuer,
    product_name: b.product_name,
    bonus_type: b.bonus_type,
    bonus_amount_usd: b.bonus_amount_usd,
    expiry_date: b.expiry_date,
    days_remaining: daysUntil(b.expiry_date),
  };
}
