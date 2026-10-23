# benefits-city — Architecture

> Written 2026-10-23 by the agent-of-record from source, per `rules/project-context-files.md`.
> Read from `README.md`, `state.md`, `package.json`, `src/` (20 modules), `public/assets/site.css`,
> `seed-data/`, `REFRESH_PLAN.md`. Live status lives in `state.md`.

## What this is

US bank-account, savings and credit-card **signup bonuses, verified by hand**, served from one
database through two first-class interfaces: a server-rendered site for humans, and an **MCP
server** for agents (Streamable HTTP `POST /mcp` plus stdio), with REST/JSON, `llms.txt`, OpenAPI
and a CLI as further surfaces.

Live at `https://aiagentscity.com/benefits` (reverse proxy, `BASE_PATH=/benefits`).

## Stack

| Layer | Detected / read |
|---|---|
| Languages | TypeScript (252 files with tests/dist), Python (19), HTML (8), CSS (5) |
| Frameworks | `@modelcontextprotocol/sdk`, `zod`, `better-sqlite3`; no web framework — `node:http` server-rendered HTML |
| Runtime | Node (compiled to `dist/` via `tsc`) |
| Package manager | npm (`package-lock.json`) |
| Deploy target | not declared in-repo; live behind the `aiagentscity.com` reverse proxy at `/benefits` |
| CI | none |
| Tests | `npm test` → `tsc && node --test dist/tests/*.test.js` |

## Repo layout

```
src/
  contract.ts      BONUS_TYPES, isUsStateCode — the data contract shared by every surface
  types.ts         Bonus, BonusType
  db.ts            listAll, getBonusById, searchBonuses — the only data access
  seed.ts          data/bonuses.json → SQLite (runs as `prestart`)
  stats.ts         getStats, formatBonus/formatUsd/formatDate/daysUntil
  site.ts          the entire server-rendered site (65 KB) — every link via bp()
  seo.ts, seo-pages.ts   crawler surfaces + JSON-LD
  rest.ts          /api/* JSON endpoints
  mcp-server.ts    Streamable HTTP + stdio MCP server
  mcp-tools.ts     the 6 agent tools
  cli.ts           operator CLI, JSON on stdout
  links.ts         resolveApplyUrl, affiliateActive, isSponsored, disclosureShort
  freshness-cli.ts, freshness-canary.ts  daily source verification → review queue
  changelog.ts     public changelog
  badge.ts, compare.ts, insights.ts, meta.ts, checks.ts
public/assets/site.css   the design system (tokens in :root)
public/llms.txt          agent-facing summary
data/, seed-data/        the JSON store and its seed
docs/, skill/            documentation and the agent skill that ships with the product
```

## Data flow

1. **Ingest (human-verified):** offers are added by hand into `data/bonuses.json` after
   verification; `src/seed.ts` loads it into SQLite on `prestart` (`BONUS_DB_PATH` overrides).
2. **Reads:** `db.ts` is the only module that touches the store. Every surface goes through it.
3. **Render:** `site.ts` renders HTML server-side; all internal links/assets/forms pass through
   `bp(ctx, path)` so the whole app works under `BASE_PATH`.
4. **Agents:** `mcp-server.ts` exposes 6 tools over Streamable HTTP and stdio; `rest.ts` and
   `llms.txt` are the non-MCP path.
5. **Freshness:** `npm run freshness` checks each source daily and writes
   `data/review-queue.json` — a human reviews it. It never edits an offer directly.
6. **Links:** `resolveApplyUrl()` in `links.ts` decides the outbound URL and whether an affiliate
   disclosure is required (`affiliateActive`, `isSponsored`, `disclosureShort`).

## Entry points

| Command | Effect |
|---|---|
| `npm run build` | `tsc` → `dist/` |
| `npm start` / `npm run web` | `prestart` seeds, then `node dist/web-server.js` on `$PORT` (default 3000) |
| `npm run mcp` | MCP server on stdio |
| `npm run cli -- …` | operator CLI, JSON stdout |
| `npm run freshness` | daily source check → `data/review-queue.json` |
| `npm test` | build + `node:test` suite |

Env: `PORT`, `BASE_PATH` (e.g. `/benefits`), `PUBLIC_URL`, `BONUS_DB_PATH`.

## External services

| Service | Credential | Critical path? | If it is down |
|---|---|---|---|
| Issuer/bank offer pages | none (public) | Yes at ingest | Freshness check reports stale offers; the store keeps serving |
| `aiagentscity.com` reverse proxy | hosting account | **Yes** | Site and MCP unreachable at the public URL |
| Affiliate programs | publisher ids | No | `affiliateActive()` false → plain links, disclosure omitted |

## Where truth lives

| Fact | Authoritative artifact |
|---|---|
| The offers | `data/bonuses.json` → SQLite |
| Live status, counts, probe dates | `state.md` |
| Data contract (types, state codes) | `src/contract.ts` |
| Public stats | `/api/stats`, computed from data — never hardcoded |
| Outbound-link policy | `src/links.ts` |
| Freshness review queue | `data/review-queue.json` |

## Invariants

1. **Nothing is hardcoded.** Live stats on the landing page are computed from the real data; a
   number typed into `site.ts` is a defect.
2. **Every internal path goes through `bp()`.** A raw `/bonuses` link breaks under `BASE_PATH`.
3. **`db.ts` is the only data access.** New surfaces call it, never the SQLite file.
4. **Freshness never edits an offer.** It queues for human verification; hand-verification is the
   product's claim.
5. **One database, two first-class interfaces.** A feature that exists only on the HTML site (or
   only in MCP) is half-shipped.
6. **Affiliate links always carry disclosure** when `affiliateActive()`.

## Deliberate non-goals

- **No scraping pipeline as the source of truth.** Offers are human-verified; the freshener only
  flags.
- **No accounts or personalisation.** Public data, public surfaces.
- **No web framework.** Server-rendered strings keep the deploy and the agent surfaces identical.
- **Not a coupon site.** Signup bonuses with verifiable terms only.

## Related

- `DESIGN.md` — tokens and the agent-facing docs rules
- `state.md` — live counts and probe dates
- `REFRESH_PLAN.md` — the freshness loop
