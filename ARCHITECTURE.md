# benefits-city — Architecture

> Updated 2026-12-17 from live production source (`v0.4.0`, Cloudflare Workers Free + D1 Free).

## What this is

Benefits City is the **Financial Opportunity Intelligence Layer for Autonomous AI Agents** (*"Never leave money unclaimed"*). It serves 150+ issuer-cited US bank account, savings, brokerage, and credit-card signup bonuses over:

- **MCP Streamable HTTP (`POST /mcp`)** — 12 tools, stateless JSON-RPC 2.0, zero auth
- **REST & Discovery Feeds** — `/api/*`, `/openapi.json`, `/llms.txt`, `/llms-full.txt`, `/.well-known/*`
- **x402 v2 Paid Endpoints** — Base mainnet (`eip155:8453`) USDC settlement via Coinbase CDP (`@x402/core/http` + `@coinbase/x402`) or earned `X-Benefits-Agent-Credit` units
- **Human Registry** — server-rendered HTML at `/`, `/bonuses`, `/bonuses/:id`, and `/go/:id` tracked outbound redirects

Live at `https://aiagentscity.com/benefits` (proxied to Cloudflare Worker `benefits-city.entradox.workers.dev/benefits/`).

## Stack

| Layer | Production Implementation |
|---|---|
| Language | TypeScript (`src/*.ts`, compiled to `dist/` via `tsc`) |
| Edge Runtime | Cloudflare Workers Free (`src/worker.ts`, 100% Web Standard `fetch(request, env, ctx)`, zero Node-only deps) |
| Database | Cloudflare D1 Free (`benefits-city-db`, SQLite) via `src/worker-d1.ts` (`term_snapshots`, `saved_decisions`, `observed_outcomes`, `agent_credits`, `opportunity_candidates`, `traffic_events`) |
| Catalog Bundle | `src/bundled-catalog.ts` generated deterministically from `seed-data/*.json` via `npm run bundle:catalog` |
| Payments | x402 v2 (`src/worker-x402.ts`) via Coinbase CDP facilitator on Base mainnet (`eip155:8453`, USDC) + atomic D1 credit redemption |
| CI / Automation | GitHub Actions (`.github/workflows/daily-intelligence-refresh.yml`): daily `09:00 UTC` auto-expire, catalog bundle, idempotent D1 `term_snapshots` sync, Cloudflare Workers deploy, and freshness canary |
| Tests | `node --test dist/tests/worker.test.js` + full `npm test` suite |

## Core Modules

```
src/
  worker.ts            Cloudflare Workers entrypoint: MCP (12 tools), REST, x402 v2, discovery manifests, HTML
  worker-d1.ts         Async D1 adapter (snapshots, decision invalidation, outcomes, credits, candidates, traffic)
  worker-x402.ts       x402 v2 verify -> compute -> settle engine (CDP facilitator, fail-closed)
  eligibility.ts       Layer 3 deterministic 180-day net-APY bonus stack optimizer
  sync-d1-snapshots.ts Generates idempotent cloudflare/seed-snapshots.sql from BUNDLED_BONUSES
  bundle-catalog.ts    Bundles verified seed-data/*.json + SKILL.md into src/bundled-catalog.ts
  meta.ts              Canonical versions (0.4.0), server.json, server-card, agent.json, ard.json, pricing.md, auth.md
  links.ts             resolveApplyUrl, toPublic(), sponsored/affiliate_url isolation
  freshness*.ts        Issuer-page freshness checker & canary
cloudflare/
  schema.sql           D1 schema (term_snapshots, saved_decisions, observed_outcomes, agent_credits, candidates, traffic)
  seed-snapshots.sql   Idempotent D1 baseline snapshot statements
docs/
  DISTRIBUTION_KIT.md  Directory registration & builder outreach playbook
```

## Invariants

1. **Zero-cost edge hosting**: Runs entirely on Cloudflare Workers Free + D1 Free (`$0/mo`; Railway service retired).
2. **Issuer-verified publishing**: Candidates submitted via `POST /api/candidates` are queued for verification and never auto-published.
3. **Fail-closed x402**: Paid routes validate input before charging/redeeming and require verified CDP settlement (or atomic D1 credit deduction) before returning paid payloads.
4. **Deterministic, commission-free ranking**: `affiliate_url` is isolated behind `/go/:id` and never influences ranking or appears in public JSON/MCP feeds.
5. **Immutable terms history**: Daily D1 `term_snapshots` track `terms_hash` changes and automatically flag affected `decision_id` plans on `/api/changes` and `monitor_changes`.
