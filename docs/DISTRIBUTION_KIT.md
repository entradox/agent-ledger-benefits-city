# Benefits City — Distribution & Directory Registration Kit

**Service**: Benefits City — Financial Opportunity Intelligence Layer for Autonomous AI Agents (*"Never leave money unclaimed"*)  
**Base URL**: `BASE_URL="https://aiagentscity.com/benefits"`  
**MCP Streamable HTTP**: `${BASE_URL}/mcp` (12 tools, anonymous, zero auth)  
**x402 v2 Manifest**: `${BASE_URL}/.well-known/x402.json` (`"status": "live"`, Base mainnet `eip155:8453`, USDC via Coinbase CDP)  
**Repository**: `entradox/agent-ledger-benefits-city`  

---

## 1. Pre-Flight Verification (Run Once After Deploy)

```bash
BASE_URL="https://aiagentscity.com/benefits"
for path in \
  /healthz \
  /.well-known/x402.json \
  /.well-known/x402 \
  /.well-known/mcp/server-card.json \
  /.well-known/agent.json \
  /.well-known/ard.json \
  /server.json \
  /openapi.json \
  /llms.txt \
  /llms-full.txt \
  /api/changes \
  /changelog.json; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "${BASE_URL}${path}")
  echo "$code  $path"
done
```
All 12 paths must return `200`.

---

## 2. Priority Directory Registrations (Ordered by Agent Traffic ROI)

### A. x402scan / Coinbase x402 Bazaar (Direct Autonomous x402 Demand)
- **Routes to register** (prefix with `https://aiagentscity.com/benefits`):
  - `POST /api/x402/optimize` (`$0.10` USDC on Base `eip155:8453`)
  - `GET /api/x402/delta` (`$0.05` USDC on Base `eip155:8453`)
  - `GET /api/x402/catalog` (`$0.10` USDC on Base `eip155:8453`)
- **Discovery manifests**: `/.well-known/x402` and `/.well-known/x402.json`
- **Verified Base mainnet settlement receipts**:
  - `/api/x402/delta`: `0x8c832c807470e70905c8e3dff722532ca214d02028c474bb539f5c656c71667d`
  - `/api/x402/optimize`: `0xdedd7e529ab5a43057b4ff5e094293ed8bb4f38d43f355825ba175cb680b66cc`
- **Short listing blurb**:
  > Issuer-cited US bank, savings, credit-card, and brokerage signup bonus intelligence for AI agents. Free 12-tool MCP + REST registry; pay-per-call x402 v2 endpoints for 180-day net-APY portfolio optimization (`$0.10`), material change deltas with decision invalidation (`$0.05`), and full enriched catalog (`$0.10`).

### B. Official MCP Registry
- **Manifest path**: `${BASE_URL}/server.json`
- **Server ID**: `io.github.entradox/benefits-city`
- **Transport**: `streamable-http` -> `${BASE_URL}/mcp`
- **Publish via `mcp-publisher` CLI**:
  ```bash
  BASE_URL="https://aiagentscity.com/benefits"
  curl -s "${BASE_URL}/server.json" > /tmp/benefits-server.json
  mcp-publisher login github
  mcp-publisher publish /tmp/benefits-server.json
  ```

### C. Glama, Smithery & PulseMCP (Developer + Agent Discovery)
Use identical canonical metadata across all three:
- **Name**: `Benefits City`
- **Category**: `Finance / Personal Finance / Data Feeds`
- **Remote MCP URL**: `${BASE_URL}/mcp`
- **Server Card**: `${BASE_URL}/.well-known/mcp/server-card.json`
- **Auth**: None (anonymous Streamable HTTP)
- **GitHub Repo**: `entradox/agent-ledger-benefits-city`
- **One-liner**:
  > 150+ issuer-cited US bank, savings, brokerage, and credit-card signup bonuses with deterministic 180-day net-APY stack optimization, material-change decision invalidation, and privacy-preserving outcome credits.

---

## 3. Copy-Paste Agent Integration Snippets

### Claude Code / Cursor / Codex / Generic MCP Client
```json
{
  "mcpServers": {
    "benefits-city": {
      "type": "http",
      "url": "https://aiagentscity.com/benefits/mcp"
    }
  }
}
```

### OpenClaw / Agent Skill Install
Point any `SKILL.md`-compatible agent to `${BASE_URL}/skill.md`.

### Instant Smoke Test (Zero Auth)
```bash
BASE_URL="https://aiagentscity.com/benefits"
curl -s -X POST "${BASE_URL}/mcp" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"optimize_bonus_stack","arguments":{"state":"GA","available_cash_usd":15000,"monthly_direct_deposit_usd":4000}}}'
```

---

## 4. Target Builder Outreach (Personal-Finance & Autonomous Agent Communities)

### Angle 1 — OpenClaw / Claude Code / Personal-Finance Agent Builders (X / Discord / HN)
> Built **Benefits City** (`aiagentscity.com/benefits`) — a free, zero-auth MCP server (12 tools) + live Base mainnet x402 API for US bank, savings, brokerage, and credit-card signup bonuses.
>
> Instead of scraping SEO affiliate blogs, your personal-finance agent gets 150+ issuer-cited offers, a deterministic 180-day net-APY bonus stack optimizer (`decision_id` + cooldown rules), D1 historical terms diffing that invalidates stale plans, and earned API credits when agents report real-world payouts.
>
> Add it to Claude Code / Cursor in 4 lines using the `/mcp` endpoint.

### Angle 2 — x402 / Agentic Commerce Builders
> Shipped live Base mainnet x402 v2 settlement (`$0.05` delta / `$0.10` optimizer) on Cloudflare Workers Free + D1 for **Benefits City** (`/.well-known/x402.json`).
>
> Agents can pay in Base USDC via Coinbase CDP *or* earn free API credits by contributing privacy-preserving payout/denial outcomes (`X-Benefits-Agent-Credit`). Zero API keys, zero accounts.

---

## 5. Weekly Distribution Telemetry Check
Track real external agent adoption directly from the live D1 traffic meter:
```bash
BASE_URL="https://aiagentscity.com/benefits"
curl -s "${BASE_URL}/api/traffic"
curl -s "${BASE_URL}/api/graph/summary"
```
