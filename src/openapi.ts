/**
 * Benefits City — OpenAPI 3.1 description of the REST surface.
 * Drift is guarded by src/tests/openapi.test.ts (parameter names vs the MCP tool schemas, Bonus
 * fields vs toPublic(), capability endpoints vs paths) and by an HTTP test that requests every path.
 */
import { BONUS_TYPES, LIMITS } from "./contract.js";
import { SERVER_VERSION } from "./meta.js";

const errorRef = { $ref: "#/components/schemas/Error" };
const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: errorRef } },
});
const bonusArray = { type: "array", items: { $ref: "#/components/schemas/Bonus" } };
const json = (schema: unknown) => ({ "application/json": { schema } });

const nullableString = { type: ["string", "null"] };

export function openapiJson(publicUrl: string): object {
  return {
    openapi: "3.1.0",
    info: {
      title: "Benefits City API",
      version: SERVER_VERSION,
      description:
        "Read-only, no-auth API for US bank-account, savings, credit-card and brokerage signup bonuses, plus live public AI agent traffic telemetry. Same data and ordering as the MCP tools (value descending, never influenced by commission). Optional x402 Pro Agent endpoints are documented at /.well-known/x402.json. Errors use {error:{type,message,code?,param?}}.",
      contact: { email: "bonuses@aiagentscity.com" },
    },
    servers: [{ url: publicUrl }],
    paths: {
      "/api/search": {
        get: {
          operationId: "searchBonuses",
          summary: "Search offers (same filters as the MCP search_bonuses tool)",
          parameters: [
            { name: "bonus_type", in: "query", schema: { type: "string", enum: [...BONUS_TYPES] } },
            { name: "state", in: "query", description: "2-letter US state code; nationwide offers always match", schema: { type: "string", pattern: "^[A-Za-z]{2}$" } },
            { name: "min_bonus_amount_usd", in: "query", description: "Cards: estimated USD value of points", schema: { type: "number", minimum: 0 } },
            { name: "direct_deposit_required", in: "query", schema: { type: "boolean" } },
            { name: "balance_transfer", in: "query", schema: { type: "boolean" }, description: "Return only cards whose issuer states an intro rate on transferred balances; ordered by intro window, not bonus value" },
            { name: "query", in: "query", description: "Keyword on bank/issuer and product name", schema: { type: "string", maxLength: LIMITS.query.max } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: LIMITS.limit.min, maximum: LIMITS.limit.max, default: LIMITS.limit.default } },
          ],
          responses: {
            "200": { description: "Offers, highest bonus first", content: json(bonusArray) },
            "400": errorResponse("invalid_param — names the offending parameter"),
          },
        },
      },
      "/api/expiring": {
        get: {
          operationId: "expiringSoon",
          summary: "Offers expiring within N days, soonest first",
          parameters: [{ name: "days", in: "query", schema: { type: "integer", minimum: LIMITS.days.min, maximum: LIMITS.days.max, default: LIMITS.days.default } }],
          responses: {
            "200": { description: "Offers with a stated expiry inside the window", content: json(bonusArray) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/api/compare": {
        get: {
          operationId: "compareBonuses",
          summary: "Compare 2 to 4 offers",
          parameters: [
            { name: "ids", in: "query", required: true, description: `Comma-separated, ${LIMITS.ids.min} to ${LIMITS.ids.max} distinct ids`, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "The offers plus a summary naming the highest bonus and earliest expiry",
              content: json({
                type: "object",
                properties: {
                  bonuses: { type: "array", items: { $ref: "#/components/schemas/Bonus" } },
                  summary: {
                    type: "object",
                    properties: { highest_bonus_usd: { type: "string" }, earliest_expiry: nullableString },
                  },
                },
              }),
            },
            "400": errorResponse("invalid_param — wrong id count or duplicates"),
            "404": errorResponse("not_found — an id is unknown or expired"),
          },
        },
      },
      "/api/bonuses/{id}": {
        get: {
          operationId: "getBonus",
          summary: "One offer",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "The offer", content: json({ $ref: "#/components/schemas/Bonus" }) },
            "404": errorResponse("not_found"),
          },
        },
      },
      "/api/bonuses.json": {
        get: {
          operationId: "listBonuses",
          summary: "Every currently served offer",
          responses: { "200": { description: "All offers", content: json(bonusArray) } },
        },
      },
      "/api/insights": {
        get: {
          operationId: "getInsights",
          summary: "Original statistics computed live from the served offers (counts, medians, shares) with denominators and an as_of date",
          responses: { "200": { description: "Insights", content: json({ type: "object", additionalProperties: true }) } },
        },
      },
      "/api/stats": {
        get: {
          operationId: "getStats",
          summary: "Live counts and totals",
          responses: { "200": { description: "Stats", content: json({ type: "object", additionalProperties: true }) } },
        },
      },
      "/api/traffic": {
        get: {
          operationId: "getAgentTraffic",
          summary: "Live public AI agent traffic meter (24h/7d/all-time hits, agent families, surfaces, top MCP tools)",
          parameters: [
            { name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90, default: 14 } },
          ],
          responses: {
            "200": { description: "Public traffic meter JSON", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param — days must be 1..90"),
          },
        },
      },
      "/api/eligibility/sample": {
        get: {
          operationId: "sampleEligibilityCheck",
          summary: "Free synthetic sample eligibility check for US personal checking & savings bonuses (no wallet, login, or payment)",
          responses: {
            "200": { description: "Synthetic sample eligibility result with fitting and non-fitting issuer-cited offers", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/api/coverage": {
        get: {
          operationId: "getCoverageScore",
          summary: "Live coverage score, verification health, median verification age, and declared scope",
          responses: {
            "200": { description: "Coverage score JSON", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/api/service-quality": {
        get: {
          operationId: "getServiceQuality",
          summary: "Machine-readable service quality, measured freshness, latency, guarantees, and benchmark results for autonomous agent supplier selection",
          responses: {
            "200": { description: "Measured service quality JSON", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/api/changes": {
        get: {
          operationId: "monitorMaterialChanges",
          summary: "Material offer changes since a date, snapshot cursor, or saved decision_id (Layer 4 Monitor)",
          parameters: [
            { name: "since", in: "query", schema: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } },
            { name: "cursor", in: "query", schema: { type: "integer", minimum: 0 } },
            { name: "decision_id", in: "query", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Material changes, version cursor, and affected_decision_ids", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/api/candidates": {
        get: {
          operationId: "listOpportunityCandidates",
          summary: "Universal always-improving candidate verification queue (never auto-published until issuer-verified)",
          responses: {
            "200": { description: "Pending candidate submissions awaiting issuer verification", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/api/credits/balance": {
        get: {
          operationId: "getAgentCreditBalance",
          summary: "Check earned outcome-reporting API credit balance (via X-Benefits-Agent-Credit header) redeemable on /api/x402/* routes",
          responses: {
            "200": { description: "Agent credit balance and redemption rates", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/api/history/{id}": {
        get: {
          operationId: "getOfferTermsHistory",
          summary: "Immutable historical term snapshots for one offer (supports ?as_of=YYYY-MM-DD)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "as_of", in: "query", schema: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } },
          ],
          responses: {
            "200": { description: "Historical term snapshot(s)", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
            "404": errorResponse("not_found"),
          },
        },
      },
      "/api/outcomes/{id}": {
        get: {
          operationId: "getOfferOutcomes",
          summary: "Privacy-preserving aggregated real-world payout & denial intelligence for one offer (Layer 6 Learn)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Aggregated observed outcomes for the offer", content: json({ type: "object", additionalProperties: true }) },
            "404": errorResponse("not_found"),
          },
        },
      },
      "/api/graph/summary": {
        get: {
          operationId: "getOpportunityGraphSummary",
          summary: "Financial Opportunity Graph summary (offers, immutable term snapshots, observed real-world outcomes)",
          responses: {
            "200": { description: "Financial Opportunity Graph summary JSON", content: json({ type: "object", additionalProperties: true }) },
            "400": errorResponse("invalid_param"),
          },
        },
      },
      "/go/{id}": {
        get: {
          operationId: "applyRedirect",
          summary: "Tracked apply link: 302 to the issuer (or partner) page. Use apply_url from an offer.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "302": { description: "Redirect to the offer page" }, "404": { description: "Unknown or expired offer" } },
        },
      },
    },
    components: {
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["type", "message"],
              properties: {
                type: { type: "string", examples: ["invalid_param", "not_found"] },
                message: { type: "string" },
                code: { type: "string" },
                param: { type: "string" },
              },
            },
          },
        },
        Bonus: {
          type: "object",
          required: ["id", "bank_or_issuer", "product_name", "bonus_type", "bonus_amount_usd"],
          properties: {
            id: { type: "string" },
            bank_or_issuer: { type: "string" },
            product_name: { type: "string" },
            bonus_type: { type: "string", enum: [...BONUS_TYPES] },
            bonus_amount_usd: { type: "number", description: "Cards: estimated USD value of points" },
            bonus_max_usd: { type: "number", nullable: true, description: "Top tier of a tiered offer; bonus_amount_usd is the value the stated requirements earn" },
            bonus_points: { type: ["number", "null"] },
            annual_fee_usd: { type: ["number", "null"] },
            bt_intro_apr_pct: { type: ["number", "null"], description: "Intro APR on transferred balances; 0 means the issuer states a 0% intro rate. null = not stated" },
            bt_intro_months: { type: ["number", "null"], description: "Length of the balance-transfer intro window in months. The /best/balance-transfer ranking axis" },
            bt_fee_pct: { type: ["number", "null"], description: "Balance-transfer fee as a percent of each transfer" },
            bt_fee_min_usd: { type: ["number", "null"], description: "Stated dollar floor on the transfer fee, when the issuer states one" },
            requirements: { type: "array", items: { type: "string" } },
            min_deposit_usd: { type: ["number", "null"] },
            direct_deposit_required: { type: "boolean" },
            expiry_date: { type: ["string", "null"], description: "YYYY-MM-DD (US Eastern) or null" },
            states_available: { oneOf: [{ type: "string", const: "nationwide" }, { type: "array", items: { type: "string" } }] },
            application_url: nullableString,
            source_url: nullableString,
            last_verified_date: nullableString,
            offer_history: { type: "array", items: { type: "object" } },
            verification: { type: ["object", "null"], description: "{method: issuer_page|aggregator_consensus, verified_at, sources[]}" },
            status: { type: "string", enum: ["active", "expired", "needs_review"] },
            eligibility: { type: ["object", "null"] },
            sponsored: { type: "boolean", description: "True when the apply link is an affiliate link" },
            apply_url: { ...nullableString, description: "Our tracked /go link" },
            disclosure_url: { type: "string" },
          },
        },
      },
    },
  };
}
