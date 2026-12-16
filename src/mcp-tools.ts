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
  generated_at: z.string(),
  total_estimated_usd: z.number(),
  total_cash_allocated_usd: z.number(),
  remaining_cash_usd: z.number(),
  selected_count: z.number(),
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

function structured<T extends Record<string, unknown>>(obj: T) {
  return {
    structuredContent: obj,
    content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
  };
}

const API_DOCS = `# Benefits City MCP
Tools: search_bonuses(bonus_type?, state?, min_bonus_amount_usd?, direct_deposit_required?, query?, limit?),
get_bonus(id), expiring_soon(days?), compare_bonuses(ids[2..4]), optimize_bonus_stack(state?, available_cash_usd?, monthly_spend_usd?, has_direct_deposit?, has_business?),
get_agent_traffic(days?), benefits_api_docs(), benefits_examples().
Every offer: id, bank_or_issuer, product_name, bonus_type (bank_account|credit_card|savings|brokerage), bonus_amount_usd
(cards: estimated USD value of points), expiry_date, requirements[], verification{method,verified_at,sources},
last_verified_date, sponsored (bool), apply_url (tracked link), disclosure_url.
Ordering: bonus value descending (cards at estimated USD value from published third-party valuations), id ascending as tie-break; commission is never an input. Expired offers are never returned.
Pro Agent API (x402 USDC on Base): POST /api/x402/optimize (up to 10-offer stack), GET /api/x402/catalog (yield analytics), GET /api/x402/delta.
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
      title: "Build a personalized top-3 bonus stack",
      description:
        "Use when a user asks how to maximize signup bonuses given their state, available cash, monthly card spend, direct-deposit access, or business eligibility. Returns a free conflict-checked top-3 stack (for up to 10 offers + full yield matrix, call POST /api/x402/optimize).",
      inputSchema: {
        state: z
          .string()
          .refine(isUsStateCode, "state must be a 2-letter US state code, e.g. TX")
          .optional()
          .describe("2-letter US state code."),
        available_cash_usd: z
          .number()
          .nonnegative()
          .default(10000)
          .describe("Cash available for bank/savings/brokerage deposits (USD)."),
        monthly_spend_usd: z
          .number()
          .nonnegative()
          .default(2500)
          .describe("Estimated monthly card spend (USD)."),
        has_direct_deposit: z.boolean().default(true).describe("Whether the user can route a qualifying direct deposit."),
        has_business: z.boolean().default(false).describe("Whether the user qualifies for business accounts/cards."),
        include_credit_cards: z.boolean().default(true).describe("Include credit card welcome bonuses."),
      },
      outputSchema: optimizePreviewOutput,
      annotations: READ_ONLY_OPEN,
    },
    timed("optimize_bonus_stack", async (args) => {
      const plan = optimizeBonusStack({ ...args, max_offers: 3 });
      return structured({
        generated_at: plan.generated_at,
        total_estimated_usd: plan.total_estimated_usd,
        total_cash_allocated_usd: plan.total_cash_allocated_usd,
        remaining_cash_usd: plan.remaining_cash_usd,
        selected_count: plan.selected_count,
        offers: plan.offers,
        pro_api_url: `${publicBase()}/api/x402/optimize`,
        methodology: plan.methodology,
        disclaimer: plan.disclaimer,
      });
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
