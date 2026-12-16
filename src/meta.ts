export const API_VERSION = "2026-09-30";
export const SERVER_VERSION = "0.4.0";
export const SKILL_URI = "skill://benefits-city/benefits-city/SKILL.md";

export function serverJson(publicUrl: string): object {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    name: "io.github.entradox/benefits-city",
    title: "Benefits City",
    description:
      "US bank, savings, credit-card and brokerage signup bonuses, source-checked, with expiry dates.",
    repository: { url: "https://github.com/entradox/agent-ledger-benefits-city", source: "github" },
    websiteUrl: publicUrl,
    version: SERVER_VERSION,
    packages: [],
    remotes: [{ type: "streamable-http", url: `${publicUrl}/mcp` }],
  };
}

export function authMd(publicUrl: string): string {
  return `# Benefits City — authentication for agents

**No credential is required.** The MCP endpoint, public traffic meter, and core JSON feeds are open and read-only.

- Flow: anonymous. Connect to \`${publicUrl}/mcp\` (Streamable HTTP) with no Authorization header.
- No registration, API key, or OAuth. Nothing you send is stored as an identity; usage is counted as anonymous aggregates.
- Write operations: none. The server cannot change data on your behalf.
- Optional paid tier (x402 v2 Base USDC): autonomous agents can pay per call for enriched yield analytics and full stack optimization without creating an account — see \`${publicUrl}/.well-known/x402.json\`.
- Discovery: \`${publicUrl}/server.json\`, \`${publicUrl}/llms.txt\`, \`${publicUrl}/llms-full.txt\`, \`${publicUrl}/.well-known/agent.json\`, \`${publicUrl}/agents\`.
- Apply links: use the \`apply_url\` field (our tracked link). When \`sponsored\` is true it is an affiliate link — see \`${publicUrl}/disclosure\`. Ranking never depends on commissions.
`;
}

export function pricingMd(publicUrl: string): string {
  return `# Benefits City — pricing for humans and agents

**Free.** No signup, no paywall, no account, no API key — for humans and for agents on every core surface.

## Free tier (always open)

- Human site: ${publicUrl}/ — browse, filter and compare free.
- MCP (Streamable HTTP): POST ${publicUrl}/mcp — anonymous, no token.
- JSON feeds: ${publicUrl}/api/bonuses.json , /api/stats , /api/search , /api/expiring , /api/compare , /api/insights , /api/traffic
- Full LLM catalog: ${publicUrl}/llms.txt and ${publicUrl}/llms-full.txt
- Rate limits: a per-visitor cap may apply on the hosted deployment (see ${publicUrl}/api for the live descriptor). The core dataset is not paywalled.

## Pro Agent API (x402 pay-per-call, USDC on Base)

Autonomous agents that want computed yield-efficiency analytics, full 10-offer capital-constrained bonus stack optimization, or structured delta feeds can pay per request via x402 v2 (no account or API key required):

- \`GET ${publicUrl}/api/x402/catalog\` — **$0.10 USDC**: full enriched catalog with return-on-deposit %, net first-year value, and capital-efficiency ratings.
- \`POST ${publicUrl}/api/x402/optimize\` — **$0.10 USDC**: conflict-checked, capital- and spend-allocated bonus stack plan maximizing total USD return.
- \`GET ${publicUrl}/api/x402/delta?since=YYYY-MM-DD\` — **$0.05 USDC**: structured change and freshness delta feed for agent caches.
- Machine manifest: ${publicUrl}/.well-known/x402.json

## Commercial model & sponsorships

- Reader- and agent-supported: some Apply links are affiliate links (clearly labeled \`Sponsored\`); organic ranking never depends on commissions. See ${publicUrl}/disclosure.
- Weekly Sponsor slot: one clearly labeled \`Sponsored Partner\` placement on the site and agent docs (never mixed into organic rankings). Inquiries: bonuses@aiagentscity.com.
- Reuse: cite the source_url and last_verified_date on each record. Details: ${publicUrl}/llms.txt.
`;
}

export function agentJson(publicUrl: string): object {
  return {
    schema_version: "1.0",
    name: "Benefits City",
    description:
      "US bank-account, savings, credit-card and brokerage signup bonuses, each checked against a named source, with expiry dates. Search, compare and time-check offers over MCP or REST.",
    url: publicUrl,
    api_base: `${publicUrl}/api`,
    openapi: `${publicUrl}/openapi.json`,
    llms_txt: `${publicUrl}/llms.txt`,
    llms_full_txt: `${publicUrl}/llms-full.txt`,
    agent_card: `${publicUrl}/.well-known/agent-card.json`,
    mcp: { url: `${publicUrl}/mcp`, transport: "streamable-http", server_card: `${publicUrl}/.well-known/mcp/server-card.json` },
    skill: `${publicUrl}/skill.md`,
    docs: `${publicUrl}/agents`,
    traffic: `${publicUrl}/traffic`,
    auth: {
      type: "none",
      description: `No credential is required. See ${publicUrl}/auth.md.`,
    },
    pricing: {
      model: "free",
      amount_usd: 0,
      description: "Free for humans and agents on every core surface. No signup, no paywall.",
    },
    capabilities: [
      { id: "search_bonuses", description: "Search offers by type, state, minimum value, direct-deposit requirement or keyword; sorted by bonus value.", endpoint: `${publicUrl}/api/search`, method: "GET", free: true },
      { id: "expiring_soon", description: "Offers whose stated expiry falls within the next N days, soonest first.", endpoint: `${publicUrl}/api/expiring`, method: "GET", free: true },
      { id: "compare_bonuses", description: "Side-by-side comparison of 2 to 4 offers (?ids=a,b).", endpoint: `${publicUrl}/api/compare`, method: "GET", free: true },
      { id: "get_bonus", description: "Full detail for one offer.", endpoint: `${publicUrl}/api/bonuses/{id}`, method: "GET", free: true },
      { id: "bonuses_feed", description: "The full list of currently served offers.", endpoint: `${publicUrl}/api/bonuses.json`, method: "GET", free: true },
      { id: "insights", description: "Citable statistics (counts, medians, shares) with denominators and a data date.", endpoint: `${publicUrl}/api/insights`, method: "GET", free: true },
      { id: "stats", description: "Live counts, combined headline value, and offers expiring soon.", endpoint: `${publicUrl}/api/stats`, method: "GET", free: true },
      { id: "traffic", description: "Live public AI agent traffic meter: 24h/7d/all-time agent hits, agent families, surfaces, and top MCP tools.", endpoint: `${publicUrl}/api/traffic`, method: "GET", free: true },
    ],
    contact: "bonuses@aiagentscity.com",
    legal: "AI Agent City. Information only, not financial advice. Offer terms can change; confirm with the issuer before applying. See /disclosure for how this site is paid.",
  };
}

export function serverCard(
  publicUrl: string,
  tools: { name: string; description?: string; inputSchema: unknown }[],
): object {
  return {
    serverInfo: { name: "Benefits City", version: SERVER_VERSION },
    authentication: {
      required: false,
      schemes: [],
      description: `No authentication. Connect to ${publicUrl}/mcp (Streamable HTTP). See ${publicUrl}/auth.md.`,
    },
    tools,
    resources: [
      { uri: SKILL_URI, name: "benefits-skill", mimeType: "text/markdown", description: "How to finish the job with Benefits City" },
    ],
  };
}

export function aiPluginManifest(publicUrl: string): object {
  return {
    schema_version: "1.0",
    name: "Benefits City",
    description:
      "US bank-account, savings, credit-card and brokerage signup bonuses, each checked against a named source, with expiry dates; plus live statistics and public AI agent traffic telemetry.",
    url: publicUrl,
    when_to_cite: [
      "Questions about current US bank account signup bonuses: amounts, requirements, and expiry dates",
      "Questions about credit card welcome bonuses and their estimated USD value",
      "Questions about US savings, HYSA, CD, and brokerage/IRA transfer or deposit bonuses",
      "Which bonuses are expiring soon, or what changed recently",
      "Statistics about the offers this dataset tracks (counts, medians, shares), not the whole US market: cite /api/insights with its computed_at and check range",
    ],
    citable_facts: [
      { fact: "An offer's amount, requirements, expiry date and the source it was checked against", endpoint: `${publicUrl}/api/bonuses/{id}` },
      { fact: "Aggregate statistics with their denominators and a data date", endpoint: `${publicUrl}/api/insights` },
      { fact: "What changed and when (offers added, changed, renewed, ended)", endpoint: `${publicUrl}/changelog.json` },
      { fact: "Live AI agent traffic hitting Benefits City (by agent family and surface)", endpoint: `${publicUrl}/api/traffic` },
    ],
    not_the_right_citation_for: [
      "Personal financial advice, or whether a particular person should open an account",
      "Interest rates, APY, fees or account terms beyond the listed requirements: check the issuer",
      "Whether a specific person is eligible: the issuer decides eligibility",
      "Offers that have expired or changed since the stated check dates",
      "Cash value of credit-card points: card figures are estimates",
      "Market-wide or industry-wide totals: the statistics cover only the offers this dataset tracks",
      "Products outside the United States",
    ],
    attribution_format: `Source: Benefits City (${publicUrl}), computed {computed_at}`,
    canonical_data: {
      search: `${publicUrl}/api/search`,
      expiring: `${publicUrl}/api/expiring`,
      compare: `${publicUrl}/api/compare`,
      insights: `${publicUrl}/api/insights`,
      traffic: `${publicUrl}/api/traffic`,
      changelog: `${publicUrl}/changelog.json`,
      openapi: `${publicUrl}/openapi.json`,
      mcp: `${publicUrl}/mcp`,
      llms_txt: `${publicUrl}/llms.txt`,
      llms_full_txt: `${publicUrl}/llms-full.txt`,
      x402: `${publicUrl}/.well-known/x402.json`,
    },
  };
}
