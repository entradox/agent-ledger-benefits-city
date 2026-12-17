# Benefits City — Financial Opportunity Intelligence Layer for Autonomous AI Agents

> **Never leave money unclaimed.** Issuer-cited US bank account, savings, brokerage, and credit-card signup bonuses — served to humans and autonomous agents from one verified registry on Cloudflare Workers Free + D1 (`$0/mo`).

**Live Production URL**: `https://aiagentscity.com/benefits`  
**Version**: `0.4.0` · **Runtime**: Cloudflare Workers Free + D1 Free · **CI/CD**: GitHub Actions daily auto-expire, D1 terms snapshot sync, and Cloudflare deploy.

| Audience | Interface | Endpoint |
|---|---|---|
| **Agents (MCP)** | Stateless Streamable HTTP — **12 tools**, zero auth | `POST /mcp` |
| **Agents (REST/JSON)** | Full catalog, search, compare, expiring, history, changes, outcomes, candidates | `/api/bonuses.json`, `/api/search`, `/api/changes`, `/api/history/:id`, `/api/graph/summary` |
| **Agents (x402 v2)** | Pay-per-call USDC on Base (`eip155:8453`, CDP) or earned `X-Benefits-Agent-Credit` | `POST /api/x402/optimize` (`$0.10`), `GET /api/x402/delta` (`$0.05`), `GET /api/x402/catalog` (`$0.10`) |
| **Humans** | Agent-native HTML registry + detail pages + tracked `/go/:id` outbound redirects | `/`, `/bonuses`, `/bonuses/:id`, `/agents` |
| **Operators** | CLI + D1 snapshot sync + freshness canary | `npm run cli`, `npm run cf:sync-snapshots`, `npm run freshness` |

## Connect an AI Agent (Zero Auth)

### Claude Code (One Line)
```bash
claude mcp add --transport http benefits-city https://aiagentscity.com/benefits/mcp
```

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

### Discovery Surfaces
- `/.well-known/mcp/server-card.json` — live 12-tool MCP Server Card
- `/server.json` & `/.well-known/mcp.json` — Official MCP Registry manifest (`io.github.entradox/benefits-city`, `v0.4.0`)
- `/.well-known/x402.json` & `/.well-known/x402` — live Base mainnet x402 v2 payment manifest
- `/.well-known/agent.json`, `/.well-known/ard.json`, `/.well-known/ai-plugin-manifest.json`
- `/openapi.json` (OpenAPI 3.1), `/llms.txt`, `/llms-full.txt`, `/skill.md`, `/pricing.md`, `/auth.md`, `/changelog.json`

## 12 Live MCP Tools

| Tool | Purpose |
|---|---|
| `search_bonuses` | Search verified US bonuses by type (`bank_account`, `savings`, `credit_card`, `brokerage`), state, min USD, direct deposit, or keyword |
| `get_bonus` | Full issuer-cited terms for one offer by `id` |
| `expiring_soon` | Offers expiring within `N` days (default 30), soonest first |
| `compare_bonuses` | Side-by-side comparison of 2–4 offers by `ids` |
| `optimize_bonus_stack` | Layer 3 deterministic 180-day net-APY portfolio optimizer with persisted `decision_id` and `terms_cursor` |
| `monitor_changes` | Layer 4 D1 material-change feed with automatic `decision_id` invalidation |
| `report_outcome` | Layer 6 privacy-preserving payout/denial outcome reporting (earns redeemable API credits) |
| `submit_opportunity_candidate` | Universal intake queue for missing offers (always issuer-verified before publish) |
| `get_opportunity_graph` | Financial Opportunity Graph stats + 12 issuer cooldown/family/velocity rules |
| `get_coverage_score` | Live coverage score and freshness health |
| `get_agent_traffic` | Live D1 AI agent traffic telemetry |
| `benefits_api_docs` | Canonical endpoints and integration metadata |

Every public offer is shaped by `toPublic()` (`src/links.ts`): raw `affiliate_url` is never leaked; consumers receive `apply_url` (`/go/:id`), `sponsored`, and `disclosure_url`. Ranking is strictly deterministic by bonus value / net-APY and never influenced by commissions.

## Local Development & Cloudflare Deploy

```bash
npm install
npm run build
npm run bundle:catalog          # builds src/bundled-catalog.ts from seed-data/
npm run cf:sync-snapshots       # generates idempotent cloudflare/seed-snapshots.sql
node --test dist/tests/worker.test.js
npm run cf:deploy               # deploys Cloudflare Worker
```

Daily automation runs in `.github/workflows/daily-intelligence-refresh.yml`: auto-expires past-due offers, rebuilds `src/bundled-catalog.ts`, syncs idempotent D1 `term_snapshots`, deploys Cloudflare Workers, and runs the live freshness canary.

See `ARCHITECTURE.md`, `state.md`, and `docs/DISTRIBUTION_KIT.md` for architecture, live operational state, and directory registration steps.
