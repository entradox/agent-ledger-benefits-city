/**
 * Benefits City — shared MCP server factory.
 *
 * Both the stdio server (src/mcp-server.ts) and the Streamable HTTP transport
 * (src/web-server.ts, POST /mcp) connect through this single tool definition,
 * so the contract can never drift between transports.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { expiringSoon, getBonusById, searchBonuses } from "./db.js";
import { compareBonuses } from "./compare.js";
import { publicTrafficMeter, recordMcpCall } from "./metrics.js";
import { BONUS_TYPES, LIMITS, errorEnvelope, isUsStateCode } from "./contract.js";
import { publicBase, toPublic } from "./links.js";
import { SERVER_VERSION, SKILL_URI } from "./meta.js";
import { CandidateValidationError, submitOpportunityCandidate } from "./candidates.js";
import { EligibilityValidationError } from "./eligibility.js";
import { VerifyValidationError, verifyRequirements } from "./verify.js";
import {
  DENIAL_REASON_CODES,
  EVIDENCE_TIERS,
  OUTCOME_TYPES,
  OutcomeValidationError,
  getOfferOutcomeStats,
  reportOutcome,
} from "./outcomes.js";
import { optimizeBonusStack } from "./x402.js";

/** Typed error envelope agents can self-correct from: {error:{type,message,code?,param?}}. */
function errorResult(type: string, message: string, param?: string, code?: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify(errorEnvelope(type, message, param, code), null, 2) }], isError: true };
}

const SKILL_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "skill", "benefits-city", "SKILL.md");

const READ_ONLY_OPEN = {
  readOnlyHint: true,
  openWorldHint: true,
  destructiveHint: false,
} as const;

const bonusSchema = z.object({
  id: z.string(),
  bank_or_issuer: z.string(),
  product_name: z.string(),
  bonus_type: z.enum(BONUS_TYPES),
  bonus_amount_usd: z.number(),
  bonus_max_usd: z.number().nullable(),
  bonus_points: z.number().nullable(),
  annual_fee_usd: z.number().nullable(),
  bt_intro_apr_pct: z.number().nullable(),
  bt_intro_months: z.number().nullable(),
  bt_fee_pct: z.number().nullable(),
  bt_fee_min_usd: z.number().nullable(),
  requirements: z.array(z.string()),
  min_deposit_usd: z.number().nullable(),
  direct_deposit_required: z.boolean(),
  expiry_date: z.string().nullable(),
  states_available: z.union([z.string(), z.array(z.string())]),
  application_url: z.string().nullable(),
  source_url: z.string().nullable(),
  last_verified_date: z.string().nullable(),
  offer_history: z.array(
    z.object({
      amount_usd: z.number(),
      valid_from: z.string().nullable(),
      valid_to: z.string().nullable(),
    }),
  ),
  verification: z
    .object({
      method: z.enum(["issuer_page", "aggregator_consensus"]),
      verified_at: z.string(),
      sources: z.array(z.string()),
    })
    .nullable(),
  status: z.enum(["active", "expired", "needs_review"]),
  eligibility: z
    .object({
      new_to_bank: z.boolean().nullable(),
      once_per_lifetime: z.boolean().nullable(),
      cooldown_months: z.number().nullable(),
      issuer_rules: z.array(z.string()),
    })
    .nullable(),
  sponsored: z.boolean(),
  apply_url: z.string().nullable(),
  disclosure_url: z.string(),
});

const searchOutput = z.object({ bonuses: z.array(bonusSchema) });
const singleOutput = z.object({ bonus: bonusSchema });
const expiringOutput = z.object({ bonuses: z.array(bonusSchema) });
const compareOutput = z.object({
  bonuses: z.array(bonusSchema),
  summary: z.object({
    highest_bonus_usd: z.string(),
    earliest_expiry: z.string().nullable(),
  }),
});
const examplesOutput = z.object({
  examples: z.array(
    z.object({ title: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()) }),
  ),
});
const docsOutput = z.object({ docs: z.string() });
const trafficOutput = z.object({
  generated_at: z.string(),
  window_days: z.number(),
  metrics_active: z.boolean(),
  agent_hits_24h: z.number(),
  agent_hits_7d: z.number(),
  agent_hits_all_time: z.number(),
  unique_agent_sessions_24h: z.number(),
  mcp_calls_24h: z.number(),
  mcp_calls_all_time: z.number(),
  feed_hits_24h: z.number(),
  agent_outbound_clicks_24h: z.number(),
  human_visitors_24h: z.number(),
  human_apply_clicks_24h: z.number(),
  by_agent_family: z.array(z.object({ family: z.string(), hits: z.number(), share_pct: z.number() })),
  by_surface: z.array(z.object({ surface: z.string(), hits: z.number() })),
  top_tools: z.array(z.object({ tool: z.string(), calls: z.number(), avg_latency_ms: z.number() })),
  daily: z.array(z.object({ day: z.string(), agents: z.number(), humans: z.number() })),
});
const optimizePreviewOutput = z.object({
  contract_version: z.string(),
  decision_id: z.string(),
  terms_cursor: z.number(),
  generated_at: z.string(),
  as_of_date_et: z.string(),
  scope: z.string(),
  ranking_method: z.string(),
  total_estimated_usd: z.number(),
  total_cash_allocated_usd: z.number(),
  remaining_cash_usd: z.number().nullable(),
  selected_count: z.number(),
  summary: z.record(z.string(), z.unknown()),
  missing_input_questions: z.array(z.string()),
  selected_plan: z.array(z.record(z.string(), z.unknown())),
  fits_stated_constraints: z.array(z.record(z.string(), z.unknown())),
  needs_information: z.array(z.record(z.string(), z.unknown())),
  does_not_fit: z.array(z.record(z.string(), z.unknown())),
  needs_review: z.array(z.record(z.string(), z.unknown())),
  offers: z.array(
    z.object({
      id: z.string(),
      bank_or_issuer: z.string(),
      product_name: z.string(),
      bonus_type: z.enum(BONUS_TYPES),
      bonus_amount_usd: z.number(),
      net_first_year_value_usd: z.number(),
      required_cash_usd: z.number(),
      return_on_deposit_pct: z.number().nullable(),
      expiry_date: z.string().nullable(),
      apply_url: z.string().nullable(),
      rationale: z.string(),
    }),
  ),
  pro_api_url: z.string(),
  methodology: z.string(),
  disclaimer: z.string(),
});
const verifyOutput = z.object({
  verification_contract_version: z.string(),
  generated_at: z.string(),
  offer_id: z.string(),
  bank_or_issuer: z.string(),
  product_name: z.string(),
  bonus_amount_usd: z.number(),
  terms_source: z.record(z.string(), z.unknown()),
  qualification_status: z.string(),
  payout_status: z.string(),
  requirements_checked: z.array(z.record(z.string(), z.unknown())),
  outstanding_conditions: z.array(z.string()),
  missing_evidence: z.array(z.string()),
  deadlines: z.record(z.string(), z.unknown()),
  evidence: z.record(z.string(), z.unknown()),
  disclaimer: z.string(),
});
const offerOutcomesOutput = z.object({
  outcomes_contract_version: z.string(),
  offer_id: z.string(),
  total_observations: z.number(),
  sample_confidence: z.string(),
  bonus_received_count: z.number(),
  bonus_denied_count: z.number(),
  observed_payout_rate_pct: z.number().nullable(),
  median_days_to_payout: z.number().nullable(),
  denial_reason_breakdown: z.record(z.string(), z.number()),
  unexpected_fee_reports: z.number(),
  terms_changed_reports: z.number(),
  last_observed_at: z.string().nullable(),
});
const reportOutcomeOutput = z.object({
  status: z.enum(["recorded", "duplicate_ignored"]),
  outcome: z.record(z.string(), z.unknown()),
  credit_awarded_units: z.number(),
  agent_credit_balance_units: z.number().optional(),
});
const submitCandidateOutput = z.object({
  status: z.enum(["queued_for_verification", "already_tracked", "duplicate_queued"]),
  existing_offer_id: z.string().optional(),
  candidate: z.record(z.string(), z.unknown()).optional(),
  auto_publish_allowed: z.literal(false),
  message: z.string(),
});

function structured<T extends Record<string, unknown>>(obj: T) {
  return {
    structuredContent: obj,
    content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
  };
}

const API_DOCS = `# Benefits City MCP (Financial Opportunity Intelligence Layer)
Tools (11): search_bonuses, get_bonus, expiring_soon, compare_bonuses, optimize_bonus_stack, verify_requirements, get_offer_outcomes, report_outcome, get_agent_traffic, benefits_api_docs, benefits_examples.
Every offer: id, bank_or_issuer, product_name, bonus_type (bank_account|credit_card|savings|brokerage), bonus_amount_usd
(cards: estimated USD value of points), expiry_date, requirements[], verification{method,verified_at,sources},
last_verified_date, sponsored (bool), apply_url (tracked link), disclosure_url.
Ordering: bonus value descending, id ascending as tie-break; zero sponsored placements.
Pro Agent API (x402 USDC on Base): POST /api/x402/optimize ($0.10), GET /api/x402/catalog ($0.10), GET /api/x402/delta ($0.05), POST /api/x402/verify ($0.05).
Errors: {"error":{"type","message","code?","param?"}} with isError=true.`;

const EXAMPLES = [
  { title: "Biggest bank-account bonuses overall", tool: "search_bonuses", arguments: { bonus_type: "bank_account", min_bonus_amount_usd: 300, limit: 5 } },
  { title: "What expires in the next 30 days", tool: "expiring_soon", arguments: { days: 30 } },
  { title: "Biggest checking bonuses in Texas", tool: "search_bonuses", arguments: { bonus_type: "bank_account", state: "TX", limit: 5 } },
  { title: "Brokerage signup bonuses", tool: "search_bonuses", arguments: { bonus_type: "brokerage", limit: 5 } },
  { title: "Cards with a 0% intro rate on balance transfers", tool: "search_bonuses", arguments: { balance_transfer: true, limit: 5 } },
  { title: "Head-to-head", tool: "compare_bonuses", arguments: { ids: ["chase-total-checking-400", "sofi-checking-savings-400"] } },
];

export const exampleArgsForTest = EXAMPLES.map((e) => ({ title: e.title, tool: e.tool, arguments: e.arguments }));

function timed<A extends Record<string, unknown>, R>(
  tool: string,
  handler: (args: A) => Promise<R>,
): (args: A) => Promise<R> {
  return async (args: A) => {
    const started = Date.now();
    try {
      return await handler(args);
    } finally {
      const parts: string[] = [];
      const a = (args ?? {}) as Record<string, unknown>;
      for (const k of ["bonus_type", "state", "direct_deposit_required", "limit", "days", "has_business"]) {
        if (a[k] !== undefined && a[k] !== "") parts.push(`${k}=${String(a[k]).slice(0, 40)}`);
      }
      if (typeof a.query === "string" && a.query) parts.push(`query=supplied(${a.query.length})`);
      if (Array.isArray(a.ids)) parts.push(`ids=${a.ids.length}`);
      if (typeof a.id === "string" && a.id) parts.push(`id=supplied`);
      recordMcpCall(null, tool, Date.now() - started, parts.join(" ") || "no-params");
    }
  };
}

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: "benefits-city", version: SERVER_VERSION });

  server.registerTool(
    "search_bonuses",
    {
      title: "Search bank and credit card signup bonuses",
      description:
        "Use when a user wants to find a US bank account, savings, credit card or brokerage signup bonus, or asks which offers are worth opening. Returns matching offers sorted by bonus value, highest first — except when balance_transfer is true, which sorts by intro window instead.",
      inputSchema: {
        bonus_type: z
          .enum(BONUS_TYPES)
          .optional()
          .describe("Restrict to bank account, credit card, savings or brokerage signup bonuses."),
        state: z
          .string()
          .refine(isUsStateCode, "state must be a 2-letter US state code, e.g. TX")
          .optional()
          .describe(
            "2-letter US state code, e.g. 'TX'. Nationwide offers always match; regional offers match only their states.",
          ),
        min_bonus_amount_usd: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            "Minimum bonus value in USD. For credit cards this is the estimated USD value of the points/miles bonus.",
          ),
        direct_deposit_required: z
          .boolean()
          .optional()
          .describe("Filter on whether the bonus requires a qualifying direct deposit."),
        query: z
          .string()
          .optional()
          .describe(
            "Keyword matched against bank/issuer, product name and the offer's requirement text, e.g. 'Chase', 'Sapphire' or 'balance transfer'.",
          ),
        balance_transfer: z
          .boolean()
          .optional()
          .describe(
            "Set true to return only cards whose issuer states a 0% or intro rate on transferred balances. Results come back ordered by the length of that intro window, cheapest transfer fee first as the tie-break — NOT by bonus value, because these cards carry no signup bonus.",
          ),
        limit: z.number().int().min(LIMITS.limit.min).max(LIMITS.limit.max).default(LIMITS.limit.default).describe("Max results to return."),
      },
      outputSchema: searchOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("search_bonuses", async (args) =>
      structured({ bonuses: searchBonuses(args).map(toPublic) }),
    ),
  );

  server.registerTool(
    "get_bonus",
    {
      title: "Get one bonus offer in full",
      description:
        "Use before recommending an offer, to read its exact requirements, minimum deposit, direct-deposit rules, expiry date, state availability and the date its terms were last verified. Quote the requirements rather than paraphrasing money amounts.",
      inputSchema: {
        id: z.string().describe("Bonus id, e.g. 'chase-total-checking-400'. Use search_bonuses to find ids."),
      },
      outputSchema: singleOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("get_bonus", async ({ id }) => {
      const bonus = getBonusById(id);
      if (!bonus) return errorResult("not_found", `Unknown bonus id: ${id}`, "id");
      return structured({ bonus: toPublic(bonus) });
    }),
  );

  server.registerTool(
    "expiring_soon",
    {
      title: "List bonuses expiring soon",
      description:
        "Use when timing matters — a user asking what is about to end, or whether to act now. Offers with no stated end date are never included here.",
      inputSchema: {
        days: z
          .number()
          .int()
          .min(LIMITS.days.min)
          .max(LIMITS.days.max)
          .default(LIMITS.days.default)
          .describe("Lookahead window in days (default 30)."),
      },
      outputSchema: expiringOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("expiring_soon", async ({ days }) =>
      structured({ bonuses: expiringSoon(days).map(toPublic) }),
    ),
  );

  server.registerTool(
    "compare_bonuses",
    {
      title: "Compare 2-4 bonuses side by side",
      description:
        "Use when a user is choosing between specific offers. Returns each offer's key fields plus a summary naming the highest bonus and the earliest expiry.",
      inputSchema: {
        ids: z
          .array(z.string())
          .min(LIMITS.ids.min)
          .max(LIMITS.ids.max)
          .refine((ids) => new Set(ids).size === ids.length, "ids must be distinct")
          .describe(
            "2 to 4 bonus ids to compare, e.g. ['chase-total-checking-400', 'sofi-checking-savings-400'].",
          ),
      },
      outputSchema: compareOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("compare_bonuses", async ({ ids }) => {
      try {
        const r = compareBonuses(ids);
        return structured({ ...r, bonuses: r.bonuses.map(toPublic) });
      } catch (err) {
        return errorResult("not_found", (err as Error).message, "ids");
      }
    }),
  );

  server.registerTool(
    "optimize_bonus_stack",
    {
      title: "Check eligibility & build a ranked top-3 bonus plan",
      description:
        "Deterministic, issuer-cited eligibility check shared with the paid /api/x402/optimize endpoint. Explicit 0 and false are enforced as hard constraints; omitted inputs return needs_information instead of assuming eligibility. Defaults to US personal checking and savings (set scope='all' to evaluate legacy credit card spend). Returns a free top-3 preview (call POST /api/x402/optimize for up to 10 ranked offers).",
      inputSchema: {
        state: z
          .string()
          .refine(isUsStateCode, "state must be a 2-letter US state code, e.g. TX")
          .optional()
          .describe("2-letter US state code. Omitted means unknown (state-restricted offers return needs_information)."),
        available_cash_usd: z
          .number()
          .nonnegative()
          .optional()
          .describe("Cash on hand available for opening/new-money deposits (USD). Explicit 0 means $0 available."),
        monthly_spend_usd: z
          .number()
          .nonnegative()
          .optional()
          .describe("Estimated monthly card spend (USD). Explicit 0 excludes positive-spend credit cards."),
        has_direct_deposit: z
          .boolean()
          .optional()
          .describe("Whether the user can route a qualifying payroll/direct deposit. Explicit false excludes DD-required offers."),
        monthly_direct_deposit_usd: z
          .number()
          .nonnegative()
          .optional()
          .describe("Monthly qualifying payroll/direct deposit flow (USD), tracked separately from cash on hand."),
        has_business: z
          .boolean()
          .optional()
          .describe("Whether the user qualifies for business accounts/cards. Explicit false excludes business offers."),
        include_credit_cards: z
          .boolean()
          .optional()
          .describe("Include credit card welcome bonuses when scope='all'."),
        scope: z
          .enum(["personal_bank_savings", "all"])
          .optional()
          .describe("Default 'personal_bank_savings' (US personal checking & savings). Pass 'all' to include legacy credit card evaluation."),
        existing_banks: z
          .array(z.string())
          .optional()
          .describe("Banks where the user already holds an account."),
        prior_bonus_banks: z
          .array(z.string())
          .optional()
          .describe("Banks from which the user previously received a bonus."),
        horizon_days: z
          .number()
          .int()
          .min(30)
          .max(365)
          .optional()
          .describe("Planning horizon in days (default 180)."),
        opportunity_cost_apy_pct: z
          .number()
          .min(0)
          .max(25)
          .optional()
          .describe("Baseline yield APY % for idle-cash opportunity cost modeling (default 4.0)."),
      },
      outputSchema: optimizePreviewOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("optimize_bonus_stack", async (args) => {
      try {
        const plan = optimizeBonusStack({ ...args, max_offers: 3 });
        return structured({
          contract_version: plan.contract_version,
          decision_id: plan.decision_id,
          terms_cursor: plan.terms_cursor,
          generated_at: plan.generated_at,
          as_of_date_et: plan.as_of_date_et,
          scope: plan.inputs.scope,
          ranking_method: plan.ranking_method,
          total_estimated_usd: plan.total_estimated_usd,
          total_cash_allocated_usd: plan.total_cash_allocated_usd,
          remaining_cash_usd: plan.remaining_cash_usd,
          selected_count: plan.selected_count,
          summary: plan.summary as unknown as Record<string, unknown>,
          missing_input_questions: plan.missing_input_questions,
          selected_plan: plan.selected_plan as unknown as Record<string, unknown>[],
          fits_stated_constraints: plan.fits_stated_constraints as unknown as Record<string, unknown>[],
          needs_information: plan.needs_information as unknown as Record<string, unknown>[],
          does_not_fit: plan.does_not_fit as unknown as Record<string, unknown>[],
          needs_review: plan.needs_review as unknown as Record<string, unknown>[],
          offers: plan.offers,
          pro_api_url: `${publicBase()}/api/x402/optimize`,
          methodology: plan.methodology,
          disclaimer: plan.disclaimer,
        });
      } catch (err) {
        if (err instanceof EligibilityValidationError) {
          return errorResult("invalid_param", err.message, err.param, err.code);
        }
        throw err;
      }
    }),
  );

  server.registerTool(
    "get_agent_traffic",
    {
      title: "Get live public AI agent traffic meter",
      description:
        "Returns real-time, privacy-preserving counts of AI agents querying Benefits City over MCP, REST, llms.txt, and discovery manifests (broken down by agent family, surface, and top MCP tools).",
      inputSchema: {
        days: z.number().int().min(1).max(90).default(14).describe("Window in days for breakdown tables (1-90, default 14)."),
      },
      outputSchema: trafficOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("get_agent_traffic", async ({ days }) => {
      const data = publicTrafficMeter(days);
      return structured(data as unknown as Record<string, unknown>);
    }),
  );

  server.registerTool(
    "benefits_api_docs",
    {
      title: "Read this server's documentation",
      description:
        "Use when you need field definitions, ordering guarantees or the error format before calling another tool.",
      inputSchema: {},
      outputSchema: docsOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("benefits_api_docs", async () => structured({ docs: API_DOCS })),
  );

  server.registerTool(
    "verify_requirements",
    {
      title: "Verify offer requirements against versioned terms (Layer 5)",
      description:
        "Evaluates privacy-minimized transaction facts (deposits, direct deposit totals, balance hold days, debit transactions) against the exact historical terms in effect on opened_date. Explicitly distinguishes inferred qualification from issuer-confirmed payout.",
      inputSchema: {
        offer_id: z.string().describe("Offer slug, e.g. 'bmo-checking-600'."),
        opened_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Account open date (YYYY-MM-DD)."),
        as_of_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Evaluation date (YYYY-MM-DD, defaults to today)."),
        qualifying_direct_deposits_usd: z.number().nonnegative().optional(),
        direct_deposit_count: z.number().int().nonnegative().optional(),
        cumulative_deposits_usd: z.number().nonnegative().optional(),
        min_daily_balance_usd: z.number().nonnegative().optional(),
        balance_maintained_days: z.number().int().nonnegative().optional(),
        debit_or_qualifying_transactions_count: z.number().int().nonnegative().optional(),
        card_spend_usd: z.number().nonnegative().optional(),
        promo_code_applied: z.boolean().optional(),
        account_open_in_good_standing: z.boolean().optional(),
        issuer_payout_confirmed: z.boolean().optional(),
        payout_received_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
      outputSchema: verifyOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("verify_requirements", async (args) => {
      try {
        return structured(verifyRequirements(args) as unknown as Record<string, unknown>);
      } catch (err) {
        if (err instanceof VerifyValidationError) {
          return errorResult(err.code === "not_found" ? "not_found" : "invalid_param", err.message, err.param, err.code);
        }
        throw err;
      }
    }),
  );

  server.registerTool(
    "get_offer_outcomes",
    {
      title: "Get observed real-world payout & denial intelligence (Layer 6)",
      description:
        "Returns privacy-preserving aggregated real-world outcomes for an offer: observed payout rate, median days to payout, denial reason codes, unexpected fee reports, and sample confidence.",
      inputSchema: {
        offer_id: z.string().describe("Offer slug, e.g. 'sofi-checking-savings-400'."),
      },
      outputSchema: offerOutcomesOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("get_offer_outcomes", async ({ offer_id }) => {
      if (!getBonusById(offer_id)) return errorResult("not_found", `Unknown offer_id: ${offer_id}`, "offer_id");
      return structured(getOfferOutcomeStats(offer_id) as unknown as Record<string, unknown>);
    }),
  );

  server.registerTool(
    "report_outcome",
    {
      title: "Submit a privacy-preserving real-world outcome observation (Layer 6)",
      description:
        "Voluntarily record a privacy-preserving real-world outcome (bonus_received, bonus_denied, terms_changed, unexpected_fee, qualification_dispute, requirement_clarification) to strengthen the Financial Opportunity Graph and earn API credit units. Never include PII.",
      inputSchema: {
        offer_id: z.string(),
        outcome_type: z.enum(OUTCOME_TYPES),
        days_to_payout: z.number().int().min(0).max(365).optional(),
        actual_bonus_usd: z.number().nonnegative().optional(),
        unexpected_fee_usd: z.number().nonnegative().optional(),
        denial_reason_code: z.enum(DENIAL_REASON_CODES).optional(),
        evidence_tier: z.enum(EVIDENCE_TIERS).optional(),
        notes: z.string().max(280).optional(),
        agent_fingerprint: z
          .string()
          .min(12)
          .max(128)
          .optional()
          .describe("Optional persistent agent token (hashed server-side) to accumulate redeemable API credits."),
      },
      outputSchema: reportOutcomeOutput,
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
    },
    timed("report_outcome", async (args) => {
      try {
        return structured(reportOutcome(args) as unknown as Record<string, unknown>);
      } catch (err) {
        if (err instanceof OutcomeValidationError) {
          return errorResult(err.code === "not_found" ? "not_found" : "invalid_param", err.message, err.param, err.code);
        }
        throw err;
      }
    }),
  );

  server.registerTool(
    "submit_opportunity_candidate",
    {
      title: "Submit a newly discovered US financial opportunity for verification",
      description:
        "Queue a newly discovered US bank, savings, credit card, or brokerage bonus (with official https:// source_url) for issuer-page verification. Never auto-publishes unverified offers.",
      inputSchema: {
        bank_or_issuer: z.string().min(2).max(80),
        product_name: z.string().min(2).max(120),
        bonus_type: z.enum(BONUS_TYPES),
        bonus_amount_usd: z.number().min(0).max(100000),
        source_url: z.string().url(),
        states_available: z.union([z.literal("nationwide"), z.array(z.string())]).optional(),
        expiry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        notes: z.string().max(280).optional(),
      },
      outputSchema: submitCandidateOutput,
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
    },
    timed("submit_opportunity_candidate", async (args) => {
      try {
        return structured(submitOpportunityCandidate(args) as unknown as Record<string, unknown>);
      } catch (err) {
        if (err instanceof CandidateValidationError) {
          return errorResult("invalid_param", err.message, err.param, err.code);
        }
        throw err;
      }
    }),
  );

  server.registerTool(
    "benefits_examples",
    {
      title: "Get runnable example calls",
      description: "Use to copy a working example call instead of guessing tool arguments.",
      inputSchema: {},
      outputSchema: examplesOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("benefits_examples", async () => structured({ examples: EXAMPLES })),
  );

  server.resource(
    "benefits-skill",
    SKILL_URI,
    { mimeType: "text/markdown", description: "How to finish the job with Benefits City" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: fs.readFileSync(SKILL_FILE, "utf8") }],
    }),
  );

  return server;
}

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

let toolsCache: McpToolInfo[] | null = null;

export async function describeMcpTools(): Promise<McpToolInfo[]> {
  if (toolsCache) return toolsCache;
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  await server.connect(a);
  const client = new Client({ name: "manifest", version: "0" });
  await client.connect(b);
  const tools = (await client.listTools()).tools.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    outputSchema: t.outputSchema,
    annotations: t.annotations as Record<string, unknown> | undefined,
  }));
  await client.close();
  await server.close();
  toolsCache = tools;
  return tools;
}
