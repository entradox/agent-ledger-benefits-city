#!/usr/bin/env node
/**
 * Benefits City — Private Local CLI Intent Funnel Report.
 *
 * Queries Cloudflare D1 (`agent_intent_events`) directly via authenticated local `wrangler d1 execute`.
 * NEVER exposed on the public website, public REST API, or MCP server.
 *
 * Usage:
 *   npm run intent:report                  # last 7 days, remote D1
 *   npm run intent:report -- --days 30     # last 30 days
 *   npm run intent:report -- --agents-only # exclude browser-or-other
 *   npm run intent:report -- --local       # query local wrangler D1 instead of remote
 */
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const daysIdx = args.indexOf("--days");
const days = daysIdx >= 0 && /^\d+$/.test(args[daysIdx + 1] ?? "") ? Math.max(1, Number(args[daysIdx + 1])) : 7;
const agentsOnly = args.includes("--agents-only");
const useLocal = args.includes("--local");
const dbName = process.env.BENEFITS_D1_NAME || "benefits-city-db";

const sinceDate = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
const whereBase = agentsOnly
  ? `day >= '${sinceDate}' AND agent_family != 'browser-or-other'`
  : `day >= '${sinceDate}'`;

function queryD1<T = Record<string, unknown>>(sql: string): T[] {
  const cliArgs = [
    "wrangler",
    "d1",
    "execute",
    dbName,
    useLocal ? "--local" : "--remote",
    "--json",
    "--command",
    sql,
  ];
  const raw = execFileSync("npx", cliArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const parsed = JSON.parse(raw) as Array<{ results?: T[] }>;
  return parsed?.[0]?.results ?? [];
}

function pct(num: number, den: number): string {
  if (!den) return "0.0%";
  return `${((num / den) * 100).toFixed(1)}%`;
}

function printTable(headers: string[], rows: Array<Array<string | number>>): void {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i] ?? "").length)),
  );
  const fmt = (cols: Array<string | number>) =>
    cols.map((c, i) => String(c ?? "").padEnd(widths[i])).join("  ");
  console.log(fmt(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(fmt(r));
}

function main(): void {
  console.log(
    `\nBenefits City — Private Agent Intent Funnel (${useLocal ? "LOCAL" : "REMOTE"} D1 · last ${days}d since ${sinceDate}${agentsOnly ? " · agents only" : ""})\n`,
  );

  // 1. Funnel conversion by stage
  const stageRows = queryD1<{ stage: string; events: number; sessions: number }>(
    `SELECT stage, COUNT(*) AS events, COUNT(DISTINCT day || ':' || session_hash) AS sessions
     FROM agent_intent_events
     WHERE ${whereBase}
     GROUP BY stage`,
  );
  const stageOrder = ["discovery", "lookup", "decision", "loop_closing"];
  const stageMap = new Map(stageRows.map((r) => [r.stage, r]));
  const totalEvents = stageRows.reduce((s, r) => s + Number(r.events), 0);
  if (totalEvents === 0) {
    console.log("No intent events recorded in this window yet.");
    console.log("Verify migration applied: npx wrangler d1 execute benefits-city-db --remote --file=cloudflare/schema.sql\n");
    return;
  }

  const discSessions = Number(stageMap.get("discovery")?.sessions ?? 0);
  const lookupSessions = Number(stageMap.get("lookup")?.sessions ?? 0);
  const decisionSessions = Number(stageMap.get("decision")?.sessions ?? 0);
  const loopSessions = Number(stageMap.get("loop_closing")?.sessions ?? 0);

  console.log("1) Intent Funnel (Discovery -> Lookup -> Decision -> Loop Closing)");
  printTable(
    ["Stage", "Events", "Unique Sessions", "Share of Events"],
    stageOrder.map((st) => {
      const r = stageMap.get(st);
      const ev = Number(r?.events ?? 0);
      const sess = Number(r?.sessions ?? 0);
      return [st, ev, sess, pct(ev, totalEvents)];
    }),
  );
  console.log(
    `   Conversion (sessions): discovery->lookup ${pct(lookupSessions, discSessions || lookupSessions)} | lookup->decision ${pct(decisionSessions, lookupSessions)} | decision->loop ${pct(loopSessions, decisionSessions)}\n`,
  );

  // 2. Agent families
  const famRows = queryD1<{
    agent_family: string;
    events: number;
    sessions: number;
    discovery: number;
    lookup: number;
    decision: number;
    loop_closing: number;
  }>(
    `SELECT agent_family,
            COUNT(*) AS events,
            COUNT(DISTINCT day || ':' || session_hash) AS sessions,
            SUM(CASE WHEN stage = 'discovery' THEN 1 ELSE 0 END) AS discovery,
            SUM(CASE WHEN stage = 'lookup' THEN 1 ELSE 0 END) AS lookup,
            SUM(CASE WHEN stage = 'decision' THEN 1 ELSE 0 END) AS decision,
            SUM(CASE WHEN stage = 'loop_closing' THEN 1 ELSE 0 END) AS loop_closing
     FROM agent_intent_events
     WHERE ${whereBase}
     GROUP BY agent_family
     ORDER BY events DESC`,
  );
  console.log("2) Agent Families");
  printTable(
    ["Family", "Events", "Sessions", "Discovery", "Lookup", "Decision", "Loop"],
    famRows.map((r) => [
      r.agent_family,
      Number(r.events),
      Number(r.sessions),
      Number(r.discovery),
      Number(r.lookup),
      Number(r.decision),
      Number(r.loop_closing),
    ]),
  );
  console.log("");

  // 3. Top actions & MCP tools
  const actionRows = queryD1<{ stage: string; protocol: string; action: string; events: number }>(
    `SELECT stage, protocol, action, COUNT(*) AS events
     FROM agent_intent_events
     WHERE ${whereBase}
     GROUP BY stage, protocol, action
     ORDER BY events DESC
     LIMIT 15`,
  );
  console.log("3) Top Actions & MCP Tools");
  printTable(
    ["Stage", "Protocol", "Action", "Events"],
    actionRows.map((r) => [r.stage, r.protocol, r.action, Number(r.events)]),
  );
  console.log("");

  // 4. x402 Monetization Funnel
  const x402Rows = queryD1<{ action: string; payment_outcome: string; events: number }>(
    `SELECT action, COALESCE(payment_outcome, 'unknown') AS payment_outcome, COUNT(*) AS events
     FROM agent_intent_events
     WHERE ${whereBase} AND protocol = 'x402'
     GROUP BY action, payment_outcome
     ORDER BY action ASC, events DESC`,
  );
  console.log("4) x402 Paid Route Funnel");
  if (x402Rows.length === 0) {
    console.log("   (no x402 hits in this window)\n");
  } else {
    printTable(
      ["Route", "Payment Outcome", "Events"],
      x402Rows.map((r) => [r.action, r.payment_outcome, Number(r.events)]),
    );
    console.log("");
  }

  // 5. Zero-Result Demand Gaps
  const zeroRows = queryD1<{ action: string; query_summary: string; misses: number }>(
    `SELECT action, COALESCE(query_summary, '(no params)') AS query_summary, COUNT(*) AS misses
     FROM agent_intent_events
     WHERE ${whereBase} AND stage = 'lookup' AND result_count = 0
     GROUP BY action, query_summary
     ORDER BY misses DESC
     LIMIT 12`,
  );
  console.log("5) Zero-Result Demand Gaps (what agents asked for that returned 0 offers)");
  if (zeroRows.length === 0) {
    console.log("   (none in this window)\n");
  } else {
    printTable(
      ["Action", "Query / Filters", "Zero-Result Hits"],
      zeroRows.map((r) => [r.action, r.query_summary, Number(r.misses)]),
    );
    console.log("");
  }

  // 6. Top Looked-Up Queries / Filters / Offers
  const topLookupRows = queryD1<{ action: string; query_summary: string; hits: number; avg_results: number | null }>(
    `SELECT action, query_summary, COUNT(*) AS hits, ROUND(AVG(result_count), 1) AS avg_results
     FROM agent_intent_events
     WHERE ${whereBase} AND stage IN ('lookup', 'decision') AND query_summary IS NOT NULL
     GROUP BY action, query_summary
     ORDER BY hits DESC
     LIMIT 12`,
  );
  console.log("6) Top Requested Filters & Offers");
  if (topLookupRows.length === 0) {
    console.log("   (none in this window)\n");
  } else {
    printTable(
      ["Action", "Query / Offer", "Hits", "Avg Results"],
      topLookupRows.map((r) => [r.action, r.query_summary, Number(r.hits), r.avg_results ?? "-"]),
    );
    console.log("");
  }
}

try {
  main();
} catch (err) {
  console.error("Failed to query D1 intent funnel:", (err as Error).message);
  process.exit(1);
}
