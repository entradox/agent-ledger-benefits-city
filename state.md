# benefits-city — state

Updated: 2026-12-17 · live production state (`v0.4.0`)

## Live Production Status

- **URL**: `https://aiagentscity.com/benefits` (Cloudflare Workers Free + D1 Free `benefits-city-db`, `$0/mo`; old Railway service deleted).
- **Catalog**: 150 active verified US offers (158 bundled records including history/archived) across bank accounts, credit cards, brokerage, and savings (~`$95,226` combined headline value).
- **MCP**: `v0.4.0`, 12 tools, anonymous Streamable HTTP at `POST /mcp`, server card live at `/.well-known/mcp/server-card.json`.
- **x402 v2 Monetization**: **LIVE on Base mainnet (`eip155:8453`, USDC via Coinbase CDP)** (`/.well-known/x402.json` and `/.well-known/x402` return `"status": "live"`, `"configured": true`, `"facilitator_mode": "cdp"`).
  - Verified Base mainnet settlement receipts (2026-12-16):
    - `GET /api/x402/delta` (`$0.05` USDC): `0x8c832c807470e70905c8e3dff722532ca214d02028c474bb539f5c656c71667d`
    - `POST /api/x402/optimize` (`$0.10` USDC): `0xdedd7e529ab5a43057b4ff5e094293ed8bb4f38d43f355825ba175cb680b66cc`
- **Layer 4 Historical Terms Moat**: Live in D1 (`term_snapshots` seeded + daily idempotent sync via `npm run cf:sync-snapshots` in GitHub Actions) powering `/api/changes`, `/api/history/:id`, `/api/x402/delta`, and MCP `monitor_changes` with automatic `decision_id` invalidation.
- **CI / Freshness**: Automated daily at `09:00 UTC` via `.github/workflows/daily-intelligence-refresh.yml` against `main` (auto-expire, catalog bundle, D1 snapshot sync, Cloudflare deploy, freshness canary).

## Remaining Business & Distribution Gaps

1. **Affiliate Links (`sponsored: false` on 150/150)**: Outbound `/go/:id` redirect rail and Impact/FlexOffers verification tags are live, but `affiliate_url` fields in `seed-data/*.json` still need approved affiliate links wired in.
2. **External Directory Listings**:
   - Bump Official MCP Registry (`io.github.entradox/benefits-city`) from `0.3.0` → `0.4.0` using `/server.json`.
   - Submit live x402 routes to x402scan / Coinbase Bazaar and remote MCP endpoint to Glama, Smithery, and PulseMCP (full copy in `docs/DISTRIBUTION_KIT.md`).
3. **Local Checkout Hygiene**: `/Users/entradox/AI-Workbench/projects/benefits-city` was left on an old Oct 2026 branch (`d-1518b-agent-native-parity`, 40 records). Any local freshness sweep should be retired or pointed at `main` / GitHub Actions `daily-intelligence-refresh.yml`.
4. **Catalog Expansion (150 → 494 target)**: Deferred until affiliate links and external directory distribution are active so maintenance scales with real traffic and revenue.
