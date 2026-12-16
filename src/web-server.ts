#!/usr/bin/env node
/**
 * Benefits City — hybrid web + agent server.
 *
 * Human site (server-rendered) + machine layer:
 *
 *   GET /                        landing (live stats + live agent traffic strip)
 *   GET /bonuses                 browse: ?type=&state=&min=&dd=&q=&sort=
 *   GET /bonuses/:id             bonus detail
 *   GET /agents                  agent docs: MCP endpoint, tools, feeds, x402, CLI
 *   GET /traffic                 public live AI agent traffic meter
 *   GET /about                   about + methodology
 *   GET /disclosure              FTC affiliate disclosure
 *   GET /contact                 contact
 *   GET /healthz                 health check for uptime monitors / Railway
 *   GET /llms.txt                dynamic agent manifest (host-aware)
 *   GET /llms-full.txt           full verified catalog in Markdown
 *   GET /api                     service descriptor
 *   GET /api/stats               live counts, total bonus value, expiring list
 *   GET /api/traffic             live public AI agent traffic meter JSON
 *   GET /api/bonuses.json        full bonus feed
 *   GET /api/bonuses/:id         single bonus or typed 404
 *   GET /api/search              search (same filters as the MCP search_bonuses tool)
 *   GET /api/expiring            offers expiring within ?days=
 *   GET /api/compare             ?ids=a,b[,c,d] side-by-side
 *   GET /.well-known/x402.json   x402 v2 Base USDC Pro Agent API manifest
 *   GET /api/x402/catalog        x402 ($0.10 USDC) enriched yield catalog
 *   POST /api/x402/optimize      x402 ($0.10 USDC) autonomous bonus stack optimizer
 *   GET /api/x402/delta          x402 ($0.05 USDC) freshness & changelog delta feed
 *   POST|GET|DELETE /mcp         MCP over Streamable HTTP (stateless, no auth)
 *   GET /assets/*                static assets
 */
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getBonusById, listAll } from "./db.js";
import { errorEnvelope } from "./contract.js";
import { resolveApplyUrl, toPublic } from "./links.js";
import { changelog, changelogAtom, changelogJson } from "./changelog.js";
import { badgeSvg, trafficBadgeSvg } from "./badge.js";
import { checkRange } from "./checks.js";
import { INDEXNOW_KEY } from "./indexnow.js";
import { insights } from "./insights.js";
import { openapiJson } from "./openapi.js";
import { banksIndexPage, bestPage, expiringPage, issuerPage, statePage, statesIndexPage } from "./seo-pages.js";
import { restById, restCompare, restExpiring, restSearch, type RestResult } from "./rest.js";
import { API_VERSION, SERVER_VERSION, agentJson, aiPluginManifest, ardJson, authMd, pricingMd, serverCard, serverJson } from "./meta.js";
import { coverageScore } from "./coverage-engine.js";
import {
  closeHistoryStore,
  getMaterialChangesSince,
  getOfferAsOf,
  getOfferHistory,
  recordTermsSnapshot,
} from "./history.js";
import { serviceQualityJson } from "./service-quality.js";
import {
  VerifyValidationError,
  validateVerifyInput,
  verifyRequirements,
  type VerifyRequirementsInputRaw,
} from "./verify.js";
import {
  CANDIDATE_STATUSES,
  CandidateValidationError,
  closeCandidatesStore,
  listOpportunityCandidates,
  submitOpportunityCandidate,
  type CandidateStatus,
  type CandidateSubmissionRaw,
} from "./candidates.js";
import {
  CREDIT_PRICING_UNITS,
  OutcomeValidationError,
  closeOutcomesStore,
  getAgentCreditBalance,
  getOfferOutcomeStats,
  getOpportunityGraphSummary,
  reportOutcome,
  type OutcomeSubmissionRaw,
} from "./outcomes.js";
import { createMcpServer, describeMcpTools } from "./mcp-tools.js";
import {
  clientIp,
  closeMetrics,
  dashboardData,
  initMetrics,
  browseFilterSummary,
  isBot,
  publicTrafficMeter,
  recordApplyClick,
  recordFeedHit,
  recordFunnelEvent,
  recordPageView,
  runWithRequest,
} from "./metrics.js";
import { EligibilityValidationError, runSampleEligibilityCheck, validateEligibilityInput } from "./eligibility.js";
import { closeX402Store } from "./x402-store.js";
import { RateLimiter, configuredLimit } from "./rate-limit.js";
import { internalDashboard } from "./internal-dashboard.js";
import { getStats } from "./stats.js";
import {
  aboutPage,
  agentsPage,
  bp,
  browsePage,
  changelogPage,
  contactPage,
  detailPage,
  disclosurePage,
  landingPage,
  llmsFullText,
  llmsText,
  notFoundPage,
  okfIndexMd,
  privacyPage,
  robotsText,
  sitemapText,
  termsPage,
  trafficPage,
  type BrowseQuery,
  type SiteContext,
} from "./site.js";
import {
  X402_ROUTES,
  catalogDelta,
  confirmPaidDelivery,
  enrichedCatalog,
  executePaidRoute,
  optimizeBonusStack,
  x402Manifest,
  type OptimizeInput,
} from "./x402.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const PORT = Number(process.env.PORT ?? 3000);
const BASE_PATH = (process.env.BASE_PATH ?? "").replace(/\/+$/, "");

function discoveryLinkHeader(publicUrl: string): string {
  const base = publicUrl.replace(/\/+$/, "");
  return [
    `<${base}/llms.txt>; rel="describedby"; type="text/plain"`,
    `<${base}/.well-known/agent.json>; rel="service-desc"; type="application/json"`,
    `<${base}/openapi.json>; rel="service-meta"; type="application/openapi+json"`,
    `<${base}/mcp>; rel="mcp"`,
  ].join(", ");
}

function send(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": contentType,
    "access-control-allow-origin": "*",
    "x-api-version": API_VERSION,
    "cache-control": status === 200 ? "public, max-age=300" : "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function publicUrlFor(req: http.IncomingMessage): string {
  const fromEnv = (process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
  if (fromEnv) return fromEnv;
  const host = req.headers.host ?? `localhost:${PORT}`;
  const forwarded = req.headers["x-forwarded-proto"];
  const proto =
    typeof forwarded === "string" && forwarded
      ? forwarded.split(",")[0].trim()
      : host.startsWith("localhost") || host.startsWith("127.")
        ? "http"
        : "https";
  return `${proto}://${host}${BASE_PATH}`;
}

function ctxFor(req: http.IncomingMessage): SiteContext {
  return { basePath: BASE_PATH, publicUrl: publicUrlFor(req) };
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) resolve(parsed as Record<string, unknown>);
        else reject(new Error("invalid_json"));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

const rateLimiter = configuredLimit() > 0 ? new RateLimiter(configuredLimit()) : null;

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function serveAsset(pathname: string, res: http.ServerResponse): boolean {
  const rel = pathname.slice("/assets/".length);
  if (!rel || rel.includes("..") || rel.includes("\\")) return false;
  const file = path.join(PUBLIC, "assets", rel);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  const ct = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  return send(res, 200, ct, fs.readFileSync(file)), true;
}

function recordPageHit(req: http.IncomingMessage, name: string, query?: string): void {
  if (isBot(req)) recordFeedHit(req, `page:${name}`);
  else recordPageView(req, name, query);
}

/* ---- MCP over Streamable HTTP (stateless) ---- */
async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await runWithRequest(req, async () => {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
  } catch (err) {
    console.error("Error handling MCP request:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        }),
      );
    }
  } finally {
    res.on("close", () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
  }
}

export function createAppServer(): http.Server {
  return http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, HEAD, OPTIONS",
      "access-control-allow-headers": "content-type, payment-signature, x-payment, x-x402-bypass, x-benefits-agent-credit, mcp-session-id",
      "access-control-expose-headers": "payment-required, payment-response, x-idempotent-replay, x-benefits-payment-method, x-benefits-credit-spent, x-benefits-credit-remaining",
    });
    res.end();
    return;
  }
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
      let pathname = url.pathname;

      if (BASE_PATH) {
        if (pathname === BASE_PATH) {
          res.writeHead(302, { location: `${BASE_PATH}/` });
          res.end();
          return;
        }
        if (!pathname.startsWith(`${BASE_PATH}/`)) {
          return send(res, 404, "text/plain; charset=utf-8", "not found");
        }
        pathname = pathname.slice(BASE_PATH.length) || "/";
      }

      if (pathname.length > 1 && pathname.endsWith("/") && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(301, { location: `${BASE_PATH}${pathname.replace(/\/+$/, "") || "/"}${url.search}` });
        res.end();
        return;
      }

      const ctx = ctxFor(req);
      const linkHdr = { link: discoveryLinkHeader(ctx.publicUrl) };

      /* Health check */
      if (pathname === "/healthz")
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify({
            status: "ok",
            service: "benefits-city",
            version: SERVER_VERSION,
            offers: listAll().length,
            time: new Date().toISOString(),
          }),
        );

      /* Per-visitor rate limit */
      if (rateLimiter) {
        const verdict = rateLimiter.check(clientIp(req) || "unknown");
        if (!verdict.allowed) {
          res.writeHead(429, {
            "content-type": "text/plain; charset=utf-8",
            "retry-after": String(verdict.retryAfterSeconds),
            "cache-control": "no-store",
            "x-api-version": API_VERSION,
          });
          res.end("rate limit exceeded");
          return;
        }
      }

      /* MCP — Streamable HTTP (stateless; POST only) */
      if (pathname === "/mcp") {
        recordFeedHit(req, "mcp");
        if (req.method === "POST") {
          await handleMcp(req, res);
          return;
        }
        res.writeHead(405, { allow: "POST", "x-api-version": API_VERSION });
        res.end();
        return;
      }

      /* Free synthetic sample eligibility check (no wallet, no login, no PII, no payment) */
      if (pathname === "/api/eligibility/sample" && (req.method === "GET" || req.method === "HEAD")) {
        recordFeedHit(req, "api/eligibility/sample");
        if (req.method === "GET") {
          recordFunnelEvent(req, "sample_completed", { route: "/api/eligibility/sample" });
        }
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(runSampleEligibilityCheck(), null, 2), {
          "cache-control": "public, max-age=60",
        });
      }

      /* x402 v2 Pro Agent API (USDC on Base) — validate request BEFORE charging */
      const x402Route = X402_ROUTES.find((r) => r.path === pathname);
      if (x402Route) {
        if (req.method !== x402Route.method) {
          res.writeHead(405, { allow: x402Route.method, "x-api-version": API_VERSION });
          res.end();
          return;
        }
        recordFeedHit(req, `x402:${pathname.split("/").pop()}`);

        // Pre-payment validation so malformed/unsupported inputs return typed 400 without charging
        let canonicalRequestBody = "";
        let computeResponse: () => Record<string, unknown>;

        if (pathname === "/api/x402/catalog") {
          computeResponse = () => enrichedCatalog() as unknown as Record<string, unknown>;
        } else if (pathname === "/api/x402/delta") {
          const since = url.searchParams.get("since") ?? undefined;
          if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", "since must be YYYY-MM-DD", "since")),
              { "cache-control": "no-store" },
            );
          }
          const decisionId = url.searchParams.get("decision_id") ?? undefined;
          if (decisionId && !/^[A-Za-z0-9_-]{4,64}$/.test(decisionId)) {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", "decision_id must be a valid decision identifier", "decision_id")),
              { "cache-control": "no-store" },
            );
          }
          canonicalRequestBody = [since ? `since=${since}` : "", decisionId ? `decision_id=${decisionId}` : ""].filter(Boolean).join("&");
          computeResponse = () => catalogDelta(since, undefined, decisionId) as unknown as Record<string, unknown>;
        } else if (pathname === "/api/x402/verify") {
          let body: VerifyRequirementsInputRaw;
          try {
            body = (await readJsonBody(req)) as VerifyRequirementsInputRaw;
          } catch {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", "Request body must be a valid JSON object")),
              { "cache-control": "no-store" },
            );
          }
          try {
            const validated = validateVerifyInput(body);
            if (!getBonusById(validated.offer_id) && !getOfferAsOf(validated.offer_id, validated.opened_date)) {
              return send(
                res,
                404,
                "application/json; charset=utf-8",
                JSON.stringify(errorEnvelope("not_found", `Unknown offer_id: ${validated.offer_id}`, "offer_id")),
                { "cache-control": "no-store" },
              );
            }
            canonicalRequestBody = JSON.stringify(validated);
          } catch (err) {
            if (err instanceof VerifyValidationError) {
              return send(
                res,
                err.code === "not_found" ? 404 : 400,
                "application/json; charset=utf-8",
                JSON.stringify(errorEnvelope(err.code === "not_found" ? "not_found" : "invalid_param", err.message, err.param, err.code)),
                { "cache-control": "no-store" },
              );
            }
            throw err;
          }
          computeResponse = () => verifyRequirements(body) as unknown as Record<string, unknown>;
        } else {
          let body: OptimizeInput;
          try {
            body = (await readJsonBody(req)) as OptimizeInput;
          } catch {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", "Request body must be a valid JSON object")),
              { "cache-control": "no-store" },
            );
          }
          try {
            const validated = validateEligibilityInput(body, "personal_bank_savings");
            canonicalRequestBody = JSON.stringify(validated);
          } catch (err) {
            if (err instanceof EligibilityValidationError) {
              return send(
                res,
                400,
                "application/json; charset=utf-8",
                JSON.stringify(errorEnvelope("invalid_param", err.message, err.param, err.code)),
                { "cache-control": "no-store" },
              );
            }
            throw err;
          }
          computeResponse = () => optimizeBonusStack(body) as unknown as Record<string, unknown>;
        }

        const outcome = await executePaidRoute({
          req,
          publicUrl: ctx.publicUrl,
          route: x402Route,
          canonicalRequestBody,
          computeResponse,
        });

        if (outcome.kind === "disabled" || outcome.kind === "settlement_unknown") {
          return send(res, outcome.status, "application/json; charset=utf-8", JSON.stringify(outcome.body, null, 2), {
            "cache-control": "no-store",
          });
        }
        if (outcome.kind === "challenge") {
          const hdrs: Record<string, string> = {
            "payment-required": outcome.paymentRequiredHeader,
            "access-control-expose-headers": "payment-required, payment-response",
            "cache-control": "no-store",
          };
          if (outcome.paymentResponseHeader) hdrs["payment-response"] = outcome.paymentResponseHeader;
          return send(res, 402, "application/json; charset=utf-8", JSON.stringify(outcome.body, null, 2), hdrs);
        }

        // Optional test-only fault injection to prove confirmed-payment interrupted-delivery recovery
        if (process.env.X402_ALLOW_TEST_FAULTS === "1" && req.headers["x-test-fail-delivery"] === "1") {
          res.destroy(new Error("simulated_delivery_interruption"));
          return;
        }

        const okHeaders: Record<string, string> = {
          "cache-control": "no-store",
          "access-control-expose-headers": "payment-required, payment-response, x-idempotent-replay, x-benefits-payment-method, x-benefits-credit-spent, x-benefits-credit-remaining",
        };
        if (outcome.paymentResponseHeader) okHeaders["payment-response"] = outcome.paymentResponseHeader;
        if (outcome.replayed) okHeaders["x-idempotent-replay"] = "true";
        if (outcome.paymentMethod) okHeaders["x-benefits-payment-method"] = outcome.paymentMethod;
        if (outcome.creditUnitsSpent != null) okHeaders["x-benefits-credit-spent"] = String(outcome.creditUnitsSpent);
        if (outcome.creditBalanceRemaining != null) okHeaders["x-benefits-credit-remaining"] = String(outcome.creditBalanceRemaining);

        confirmPaidDelivery(
          req,
          outcome.paymentKey,
          x402Route.path,
          outcome.settlementId,
          outcome.trafficClass,
          outcome.replayed,
        );
        return send(res, 200, "application/json; charset=utf-8", outcome.bodyText, okHeaders);
      }

      /* Apply-click choke point */
      const goMatch = pathname.match(/^\/go\/([A-Za-z0-9_-]+)$/);
      if (goMatch && (req.method === "GET" || req.method === "HEAD")) {
        const offer = getBonusById(goMatch[1]);
        if (!offer) return send(res, 404, "text/html; charset=utf-8", notFoundPage(ctx));
        const dest = resolveApplyUrl(offer);
        if (!dest) return send(res, 404, "text/html; charset=utf-8", notFoundPage(ctx));
        let destHost = "";
        try {
          destHost = new URL(dest).hostname;
        } catch {
          return send(res, 404, "text/html; charset=utf-8", notFoundPage(ctx));
        }
        if (req.method === "GET") {
          if (isBot(req)) recordFeedHit(req, `go:${offer.id}`);
          else recordApplyClick(req, offer.id, destHost);
        }
        res.writeHead(302, {
          location: dest,
          "cache-control": "no-store",
          "x-robots-tag": "noindex",
          "x-api-version": API_VERSION,
        });
        return res.end();
      }

      /* Layer 6 LEARN: privacy-preserving real-world outcome reporting (POST /api/outcomes) */
      if (pathname === "/api/outcomes") {
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST", "x-api-version": API_VERSION });
          res.end();
          return;
        }
        let body: OutcomeSubmissionRaw;
        try {
          body = (await readJsonBody(req)) as OutcomeSubmissionRaw;
        } catch {
          return send(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("invalid_param", "Request body must be a valid JSON object")),
            { "cache-control": "no-store" },
          );
        }
        try {
          const result = reportOutcome(body, { reporterKey: clientIp(req) || "anonymous" });
          recordFeedHit(req, "api/outcomes:post");
          return send(
            res,
            result.status === "recorded" ? 201 : 200,
            "application/json; charset=utf-8",
            JSON.stringify(result, null, 2),
            { "cache-control": "no-store" },
          );
        } catch (err) {
          if (err instanceof OutcomeValidationError) {
            const status = err.code === "not_found" ? 404 : 400;
            return send(
              res,
              status,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope(status === 404 ? "not_found" : "invalid_param", err.message, err.param, err.code)),
              { "cache-control": "no-store" },
            );
          }
          throw err;
        }
      }

      /* Universal always-improving candidate intake queue (POST /api/candidates) */
      if (pathname === "/api/candidates" && req.method === "POST") {
        let body: CandidateSubmissionRaw;
        try {
          body = (await readJsonBody(req)) as CandidateSubmissionRaw;
        } catch {
          return send(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("invalid_param", "Request body must be a valid JSON object")),
            { "cache-control": "no-store" },
          );
        }
        try {
          const result = submitOpportunityCandidate(body);
          recordFeedHit(req, "api/candidates:post");
          return send(
            res,
            result.status === "queued_for_verification" ? 201 : 200,
            "application/json; charset=utf-8",
            JSON.stringify(result, null, 2),
            { "cache-control": "no-store" },
          );
        } catch (err) {
          if (err instanceof CandidateValidationError) {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", err.message, err.param, err.code)),
              { "cache-control": "no-store" },
            );
          }
          throw err;
        }
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        return send(res, 405, "text/plain; charset=utf-8", "method not allowed");
      }

      /* Human pages */
      if (pathname === "/") {
        recordPageHit(req, "/");
        return send(res, 200, "text/html; charset=utf-8", landingPage(ctx), linkHdr);
      }
      if (pathname === "/agents") {
        recordPageHit(req, "/agents");
        return send(res, 200, "text/html; charset=utf-8", agentsPage(ctx), linkHdr);
      }
      if (pathname === "/traffic") {
        recordPageHit(req, "/traffic");
        return send(res, 200, "text/html; charset=utf-8", trafficPage(ctx, publicTrafficMeter(14)), {
          "cache-control": "public, max-age=30",
          ...linkHdr,
        });
      }
      if (pathname === "/about") {
        recordPageHit(req, "/about");
        return send(res, 200, "text/html; charset=utf-8", aboutPage(ctx), linkHdr);
      }
      if (pathname === "/privacy") {
        recordPageHit(req, "/privacy");
        return send(res, 200, "text/html; charset=utf-8", privacyPage(ctx), linkHdr);
      }
      if (pathname === "/terms") {
        recordPageHit(req, "/terms");
        return send(res, 200, "text/html; charset=utf-8", termsPage(ctx), linkHdr);
      }
      if (pathname === "/disclosure") {
        recordPageHit(req, "/disclosure");
        return send(res, 200, "text/html; charset=utf-8", disclosurePage(ctx), linkHdr);
      }
      if (pathname === "/contact") {
        recordPageHit(req, "/contact");
        return send(res, 200, "text/html; charset=utf-8", contactPage(ctx), linkHdr);
      }

      /* Internal metrics dashboard */
      if (pathname === "/internal") {
        const token = process.env.METRICS_TOKEN;
        if (!token) return send(res, 404, "text/html; charset=utf-8", notFoundPage(ctx));
        const auth = String(req.headers.authorization ?? "");
        const supplied = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const ok =
          supplied.length === token.length &&
          timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
        if (!ok) {
          res.writeHead(401, {
            "content-type": "text/plain; charset=utf-8",
            "www-authenticate": 'Bearer realm="internal"',
            "cache-control": "no-store",
          });
          return res.end("unauthorized");
        }
        return send(res, 200, "text/html; charset=utf-8", internalDashboard(ctx, dashboardData()));
      }

      if (pathname === "/bonuses") {
        const q: BrowseQuery = {
          type: url.searchParams.get("type") ?? "",
          state: url.searchParams.get("state") ?? "",
          min: url.searchParams.get("min") ?? "",
          dd: url.searchParams.get("dd") ?? "",
          q: url.searchParams.get("q") ?? "",
          sort: url.searchParams.get("sort") === "expiry" ? "expiry" : "value",
        };
        const filterStr = browseFilterSummary(url.searchParams);
        recordPageHit(req, "/bonuses", filterStr || undefined);
        return send(res, 200, "text/html; charset=utf-8", browsePage(ctx, q), linkHdr);
      }
      const detailMatch = pathname.match(/^\/bonuses\/([A-Za-z0-9_-]+)$/);
      if (detailMatch) {
        const html = detailPage(ctx, detailMatch[1]);
        if (!html) return send(res, 404, "text/html; charset=utf-8", notFoundPage(ctx));
        recordPageHit(req, `/bonuses/${detailMatch[1]}`);
        return send(res, 200, "text/html; charset=utf-8", html, linkHdr);
      }

      /* Agent manifests & LLM files */
      if (pathname === "/llms.txt") {
        recordFeedHit(req, "llms.txt");
        return send(res, 200, "text/plain; charset=utf-8", llmsText(ctx), linkHdr);
      }
      if (pathname === "/llms-full.txt") {
        recordFeedHit(req, "llms-full.txt");
        return send(res, 200, "text/plain; charset=utf-8", llmsFullText(ctx), linkHdr);
      }

      if (pathname === "/robots.txt") {
        recordFeedHit(req, "robots.txt");
        return send(res, 200, "text/plain; charset=utf-8", robotsText(ctx));
      }

      if (pathname === "/sitemap.xml") {
        recordFeedHit(req, "sitemap.xml");
        return send(res, 200, "application/xml; charset=utf-8", sitemapText(ctx));
      }

      if (pathname === "/server.json" || pathname === "/.well-known/mcp.json") {
        recordFeedHit(req, pathname.slice(1));
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(serverJson(ctx.publicUrl), null, 2));
      }
      if (pathname === "/auth.md") {
        recordFeedHit(req, "auth.md");
        return send(res, 200, "text/markdown; charset=utf-8", authMd(ctx.publicUrl));
      }
      if (pathname === "/pricing.md") {
        recordFeedHit(req, "pricing.md");
        return send(res, 200, "text/markdown; charset=utf-8", pricingMd(ctx.publicUrl));
      }
      if (pathname === "/okf" || pathname === "/okf/" || pathname === "/okf/index.md") {
        recordFeedHit(req, pathname.slice(1));
        return send(res, 200, "text/markdown; charset=utf-8", okfIndexMd(ctx));
      }
      if (pathname === "/skill.md") {
        recordFeedHit(req, "skill.md");
        return send(res, 200, "text/markdown; charset=utf-8", fs.readFileSync(path.join(ROOT, "skill", "benefits-city", "SKILL.md")));
      }
      if (pathname === "/docs") {
        recordPageHit(req, "/docs");
        return send(res, 200, "text/html; charset=utf-8", agentsPage(ctx), linkHdr);
      }

      /* Programmatic SEO pages */
      {
        const seoHtml = (html: string | null) => {
          if (html) recordPageHit(req, pathname);
          return html
            ? send(res, 200, "text/html; charset=utf-8", html, linkHdr)
            : send(res, 404, "text/html; charset=utf-8", notFoundPage(ctx));
        };
        if (pathname === "/banks") return seoHtml(banksIndexPage(ctx));
        if (pathname === "/states") return seoHtml(statesIndexPage(ctx));
        if (pathname === "/expiring-soon") return seoHtml(expiringPage(ctx));
        const m = pathname.match(/^\/(banks|states|best)\/([A-Za-z0-9-]+)$/);
        if (m) {
          const html = m[1] === "banks" ? issuerPage(ctx, m[2]) : m[1] === "states" ? statePage(ctx, m[2]) : bestPage(ctx, m[2]);
          return seoHtml(html);
        }
      }
      if (pathname === "/changelog") {
        recordPageHit(req, "/changelog");
        return send(res, 200, "text/html; charset=utf-8", changelogPage(ctx, changelog()), linkHdr);
      }
      if (pathname === "/changelog.json") {
        recordFeedHit(req, "changelog.json");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(changelogJson(ctx.publicUrl, changelog()), null, 2));
      }
      if (pathname === "/feed.xml") {
        recordFeedHit(req, "feed.xml");
        return send(res, 200, "application/atom+xml; charset=utf-8", changelogAtom(ctx.publicUrl, changelog()));
      }
      if (pathname === "/.well-known/ai-plugin-manifest.json" || pathname === "/.well-known/ai-plugin.json") {
        recordFeedHit(req, pathname.slice(1));
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(aiPluginManifest(ctx.publicUrl), null, 2));
      }
      if (pathname === "/.well-known/x402.json") {
        recordFeedHit(req, ".well-known/x402.json");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(x402Manifest(ctx.publicUrl), null, 2));
      }
      if (pathname === "/.well-known/ard.json" || pathname === "/ai-catalog.json") {
        recordFeedHit(req, pathname.slice(1));
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(ardJson(ctx.publicUrl), null, 2));
      }
      if (pathname === "/api/coverage") {
        recordFeedHit(req, "api/coverage");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(coverageScore(), null, 2));
      }
      if (pathname === "/api/service-quality") {
        recordFeedHit(req, "api/service-quality");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(serviceQualityJson(ctx.publicUrl), null, 2));
      }
      if (pathname === "/api/changes") {
        const since = url.searchParams.get("since") ?? undefined;
        if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
          return send(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("invalid_param", "since must be YYYY-MM-DD", "since")),
          );
        }
        const rawCursor = url.searchParams.get("cursor");
        let afterSnapshotId: number | undefined;
        if (rawCursor !== null && rawCursor !== "") {
          if (!/^\d+$/.test(rawCursor)) {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", "cursor must be a non-negative integer", "cursor")),
            );
          }
          afterSnapshotId = Number(rawCursor);
        }
        const decisionId = url.searchParams.get("decision_id") ?? undefined;
        if (decisionId && !/^[A-Za-z0-9_-]{4,64}$/.test(decisionId)) {
          return send(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("invalid_param", "decision_id must be a valid decision identifier", "decision_id")),
          );
        }
        recordFeedHit(req, "api/changes");
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(getMaterialChangesSince({ sinceDate: since, afterSnapshotId, decisionId }), null, 2),
        );
      }
      if (pathname === "/api/candidates") {
        const rawStatus = url.searchParams.get("status") ?? undefined;
        if (rawStatus && !(CANDIDATE_STATUSES as readonly string[]).includes(rawStatus)) {
          return send(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("invalid_param", `status must be one of: ${CANDIDATE_STATUSES.join(", ")}`, "status")),
          );
        }
        recordFeedHit(req, "api/candidates:get");
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(listOpportunityCandidates({ status: rawStatus as CandidateStatus | undefined }), null, 2),
          { "cache-control": "no-store" },
        );
      }
      if (pathname === "/api/credits/balance") {
        const fp = String(req.headers["x-benefits-agent-credit"] ?? url.searchParams.get("agent_fingerprint") ?? "").trim();
        recordFeedHit(req, "api/credits/balance");
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify({ ...getAgentCreditBalance(fp), pricing_units: CREDIT_PRICING_UNITS }, null, 2),
          { "cache-control": "no-store" },
        );
      }
      const histMatch = pathname.match(/^\/api\/history\/([A-Za-z0-9_-]+)$/);
      if (histMatch) {
        const offerId = histMatch[1];
        const asOf = url.searchParams.get("as_of") ?? undefined;
        if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
          return send(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("invalid_param", "as_of must be YYYY-MM-DD", "as_of")),
          );
        }
        recordFeedHit(req, `api/history:${offerId}`);
        if (asOf) {
          const snap = getOfferAsOf(offerId, asOf);
          if (!snap) {
            return send(
              res,
              404,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("not_found", `No historical terms snapshot for '${offerId}' on or before ${asOf}`)),
            );
          }
          return send(
            res,
            200,
            "application/json; charset=utf-8",
            JSON.stringify({ offer_id: offerId, as_of: asOf, snapshot: snap }, null, 2),
          );
        }
        let history = getOfferHistory(offerId);
        if (history.length === 0) {
          const live = getBonusById(offerId);
          if (live) {
            recordTermsSnapshot([live]);
            history = getOfferHistory(offerId);
          }
        }
        if (history.length === 0) {
          return send(
            res,
            404,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("not_found", `No historical terms snapshots found for '${offerId}'`)),
          );
        }
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify({ offer_id: offerId, count: history.length, snapshots: history }, null, 2),
        );
      }
      const outMatch = pathname.match(/^\/api\/outcomes\/([A-Za-z0-9_-]+)$/);
      if (outMatch) {
        const offerId = outMatch[1];
        if (!getBonusById(offerId)) {
          return send(
            res,
            404,
            "application/json; charset=utf-8",
            JSON.stringify(errorEnvelope("not_found", `Unknown offer_id: ${offerId}`, "id")),
          );
        }
        recordFeedHit(req, `api/outcomes:${offerId}`);
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(getOfferOutcomeStats(offerId), null, 2),
        );
      }
      if (pathname === "/api/graph/summary") {
        recordFeedHit(req, "api/graph/summary");
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(getOpportunityGraphSummary(), null, 2),
        );
      }
      if (pathname === `/${INDEXNOW_KEY}.txt`) {
        recordFeedHit(req, "indexnow-key");
        return send(res, 200, "text/plain; charset=utf-8", INDEXNOW_KEY);
      }
      if (pathname === "/badge.svg") {
        recordFeedHit(req, "badge.svg");
        const all = listAll();
        res.writeHead(200, {
          "content-type": "image/svg+xml; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=3600",
          "x-api-version": API_VERSION,
        });
        return res.end(badgeSvg(all.length, checkRange(all).newest));
      }
      if (pathname === "/traffic-badge.svg") {
        recordFeedHit(req, "traffic-badge.svg");
        const meter = publicTrafficMeter(14);
        res.writeHead(200, {
          "content-type": "image/svg+xml; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=60",
          "x-api-version": API_VERSION,
        });
        return res.end(trafficBadgeSvg(meter.agent_hits_24h, meter.mcp_calls_24h, meter.metrics_active));
      }
      if (pathname === "/api/insights") {
        recordFeedHit(req, "api/insights");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(insights(listAll(), ctx.publicUrl), null, 2));
      }
      if (pathname === "/api/traffic") {
        const rawDays = url.searchParams.get("days");
        let days = 14;
        if (rawDays !== null && rawDays !== "") {
          if (!/^\d+$/.test(rawDays)) {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", "days must be an integer between 1 and 90", "days")),
            );
          }
          days = Number(rawDays);
          if (days < 1 || days > 90) {
            return send(
              res,
              400,
              "application/json; charset=utf-8",
              JSON.stringify(errorEnvelope("invalid_param", "days must be between 1 and 90", "days")),
            );
          }
        }
        recordFeedHit(req, "api/traffic");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(publicTrafficMeter(days), null, 2), {
          "cache-control": "public, max-age=30",
        });
      }
      if (pathname === "/openapi.json") {
        recordFeedHit(req, "openapi.json");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(openapiJson(ctx.publicUrl), null, 2));
      }
      if (pathname === "/.well-known/agent.json" || pathname === "/.well-known/agent-card.json") {
        recordFeedHit(req, pathname.slice(1));
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(agentJson(ctx.publicUrl), null, 2));
      }
      if (pathname === "/.well-known/mcp/server-card.json") {
        recordFeedHit(req, pathname.slice(1));
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(serverCard(ctx.publicUrl, await describeMcpTools()), null, 2));
      }

      if (pathname === "/.well-known/openai-apps-challenge") {
        recordFeedHit(req, pathname.slice(1));
        const token = (process.env.OPENAI_APPS_CHALLENGE_TOKEN ?? "").trim();
        if (!token) return send(res, 404, "text/plain; charset=utf-8", "not configured\n");
        return send(res, 200, "text/plain; charset=utf-8", token);
      }

      /* JSON APIs */
      if (pathname === "/api") {
        recordFeedHit(req, "api");
        return send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(
            {
              name: "benefits-city",
              version: SERVER_VERSION,
              description:
                "US bank account, savings, brokerage and credit card signup bonuses — human site + agent-native feed + live AI agent traffic meter. An AI Agent City project.",
              site: {
                landing: bp(ctx, "/"),
                browse: bp(ctx, "/bonuses"),
                bonus_detail: bp(ctx, "/bonuses/:id"),
                agent_docs: bp(ctx, "/agents"),
                live_traffic: bp(ctx, "/traffic"),
              },
              endpoints: {
                llms_txt: bp(ctx, "/llms.txt"),
                llms_full_txt: bp(ctx, "/llms-full.txt"),
                service_descriptor: bp(ctx, "/api"),
                server_json: bp(ctx, "/server.json"),
                auth_md: bp(ctx, "/auth.md"),
                pricing_md: bp(ctx, "/pricing.md"),
                stats: bp(ctx, "/api/stats"),
                traffic: bp(ctx, "/api/traffic"),
                bonuses_feed: bp(ctx, "/api/bonuses.json"),
                bonus_by_id: bp(ctx, "/api/bonuses/:id"),
                search: bp(ctx, "/api/search"),
                expiring: bp(ctx, "/api/expiring"),
                compare: bp(ctx, "/api/compare"),
                service_quality: bp(ctx, "/api/service-quality"),
                changes: bp(ctx, "/api/changes"),
                terms_history: bp(ctx, "/api/history/:id"),
                outcomes_submit: bp(ctx, "/api/outcomes"),
                outcomes_by_offer: bp(ctx, "/api/outcomes/:id"),
                opportunity_graph: bp(ctx, "/api/graph/summary"),
                x402_manifest: bp(ctx, "/.well-known/x402.json"),
              },
              mcp: {
                transports: ["streamable-http", "stdio"],
                http_endpoint: `${ctx.publicUrl}/mcp`,
                stdio_command: "node dist/mcp-server.js (after npm run build)",
                tools: [
                  "search_bonuses",
                  "get_bonus",
                  "expiring_soon",
                  "compare_bonuses",
                  "optimize_bonus_stack",
                  "get_agent_traffic",
                  "benefits_api_docs",
                  "benefits_examples",
                ],
              },
              cli: "npm run cli -- <search|get|expiring|compare> [flags]  (JSON on stdout)",
            },
            null,
            2,
          ),
        );
      }
      if (pathname === "/api/stats") {
        recordFeedHit(req, "api/stats");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(getStats(), null, 2));
      }
      if (pathname === "/api/bonuses.json") {
        recordFeedHit(req, "api/bonuses.json");
        return send(res, 200, "application/json; charset=utf-8", JSON.stringify(listAll().map(toPublic), null, 2));
      }
      const restRoutes: Record<string, (sp: URLSearchParams) => RestResult> = {
        "/api/search": restSearch,
        "/api/expiring": restExpiring,
        "/api/compare": restCompare,
      };
      if (restRoutes[pathname]) {
        recordFeedHit(req, pathname.slice(1));
        const r = restRoutes[pathname](url.searchParams);
        return send(res, r.status, "application/json; charset=utf-8", JSON.stringify(r.body, null, 2));
      }
      const apiMatch = pathname.match(/^\/api\/bonuses\/([A-Za-z0-9_-]+)$/);
      if (apiMatch) {
        const r = restById(apiMatch[1]);
        if (r.status === 200) recordFeedHit(req, `api/bonus:${apiMatch[1]}`);
        return send(res, r.status, "application/json; charset=utf-8", JSON.stringify(r.body, null, 2));
      }

      /* Static assets */
      if (pathname.startsWith("/assets/")) {
        if (serveAsset(pathname, res)) return;
        return send(res, 404, "text/plain; charset=utf-8", "not found");
      }

      return send(res, 404, "text/html; charset=utf-8", notFoundPage(ctx));
    } catch (err) {
      console.error(err);
      if (!res.headersSent) return send(res, 500, "text/plain; charset=utf-8", "internal server error");
      res.end();
    }
  })();
});
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  initMetrics();
  const server = createAppServer();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      closeMetrics();
      closeX402Store();
      closeHistoryStore();
      closeOutcomesStore();
      closeCandidatesStore();
      process.exit(0);
    });
  }
  server.listen(PORT, () => {
    console.log(`benefits-city listening on http://localhost:${PORT}${BASE_PATH || ""}`);
    console.log(`  site:    http://localhost:${PORT}${BASE_PATH || ""}/`);
    console.log(`  traffic: http://localhost:${PORT}${BASE_PATH || ""}/traffic`);
    console.log(`  mcp:     http://localhost:${PORT}${BASE_PATH || ""}/mcp`);
    console.log(`  feed:    http://localhost:${PORT}${BASE_PATH || ""}/api/bonuses.json`);
    console.log(`  llms:    http://localhost:${PORT}${BASE_PATH || ""}/llms.txt`);
    console.log(`  x402:    http://localhost:${PORT}${BASE_PATH || ""}/.well-known/x402.json`);
  });
}
