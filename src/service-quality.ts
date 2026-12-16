/**
 * Benefits City — Machine-Readable Service Quality Endpoint (/api/service-quality).
 *
 * Lets autonomous AI agents compare Benefits City against web search, browser crawling,
 * or competing MCP servers before deciding whether to invoke or pay.
 *
 * Rule: populate quality fields ONLY with live measured results — never fabricated SLAs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { coverageScore } from "./coverage-engine.js";
import { ELIGIBILITY_CONTRACT_VERSION } from "./eligibility.js";
import { historyStats } from "./history.js";
import { getOpportunityGraphSummary } from "./outcomes.js";
import { publicTrafficMeter } from "./metrics.js";
import { X402_ROUTES, x402Config, x402VerifiedRoutes } from "./x402.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadMeasuredBenchmark(): Record<string, unknown> | null {
  const file = path.join(ROOT, "data", "benchmark-latest.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function serviceQualityJson(publicUrl: string) {
  const base = publicUrl.replace(/\/+$/, "");
  const cov = coverageScore();
  const cfg = x402Config();
  const verified = x402VerifiedRoutes();
  const meter = publicTrafficMeter(14);
  const hist = historyStats();
  const graph = getOpportunityGraphSummary();
  const bench = loadMeasuredBenchmark();

  const totalOffers = cov.offers_tracked.total;
  const issuerSharePct =
    totalOffers > 0
      ? Math.round((cov.verification_health.issuer_confirmed_count / totalOffers) * 1000) / 10
      : 0;

  const avgMcpLatencyMs =
    meter.top_tools.length > 0
      ? Math.round(
          meter.top_tools.reduce((s, t) => s + t.avg_latency_ms * t.calls, 0) /
            Math.max(1, meter.top_tools.reduce((s, t) => s + t.calls, 0)),
        )
      : null;

  return {
    generated_at: new Date().toISOString(),
    service: "Benefits City",
    positioning: "Financial opportunity intelligence layer for autonomous AI agents",
    capability: "us_financial_bonus_eligibility_and_optimization",
    jurisdiction: "US",
    scope: "Globally accessible API for US financial offers",
    contract_version: ELIGIBILITY_CONTRACT_VERSION,
    independent_ranking_guaranteed: true,
    sponsored_placements_enabled: false,
    guarantees: {
      deterministic: true,
      issuer_evidence_required_for_actionable: true,
      validate_before_charge: true,
      idempotency_supported: true,
      concurrent_single_flight: true,
      interrupted_delivery_recovery: true,
      immutable_terms_history: true,
      sample_available_free: true,
    },
    payment: {
      protocol: "x402",
      version: 2,
      network: cfg.network,
      asset_symbol: "USDC",
      facilitator_mode: cfg.facilitatorMode,
      paid_enabled: cfg.enabled,
      routes: X402_ROUTES.map((r) => ({
        path: `${base}${r.path}`,
        method: r.method,
        price_usdc: r.price_usd,
        verification_status: verified.has(r.path) ? "verified" : "unverified",
      })),
    },
    freshness_metrics: {
      declared_scope: cov.declared_scope,
      total_active_offers: totalOffers,
      issuer_confirmed_count: cov.verification_health.issuer_confirmed_count,
      issuer_confirmed_share_pct: issuerSharePct,
      secondary_source_count: cov.verification_health.secondary_source_count,
      unverified_count: cov.verification_health.unverified_count,
      median_verification_age_days: cov.verification_health.median_verification_age_days,
      stale_over_30d_count: cov.verification_health.stale_over_30d_count,
      last_sweep_date: cov.verification_health.last_sweep_date,
    },
    historical_intelligence: hist,
    opportunity_graph: graph,
    latency_metrics: {
      window_days: meter.window_days,
      observed_mcp_avg_latency_ms: avgMcpLatencyMs,
      observed_agent_hits_24h: meter.agent_hits_24h,
    },
    observed_benchmark: bench ?? { status: "not_yet_run" },
    endpoints: {
      sample_free: `${base}/api/eligibility/sample`,
      coverage: `${base}/api/coverage`,
      changes_monitor: `${base}/api/changes`,
      terms_history: `${base}/api/history/{id}`,
      verify_x402: `${base}/api/x402/verify`,
      outcomes_submit: `${base}/api/outcomes`,
      outcomes_by_offer: `${base}/api/outcomes/{id}`,
      opportunity_graph: `${base}/api/graph/summary`,
      x402_manifest: `${base}/.well-known/x402.json`,
      mcp: `${base}/mcp`,
    },
  };
}
