/**
 * Benefits City — apply-link resolution, env-driven affiliate rail, sponsor slot, and public shaping.
 *
 * Invariants (enforced by src/tests/links.test.ts):
 *  - only http(s) URLs are ever redirected to;
 *  - the raw affiliate URL is never published — consumers get our /go/:id link;
 *  - nothing here (or anywhere) uses commission in ranking.
 */
import type { Bonus } from "./types.js";

export function isHttpUrl(v: unknown): v is string {
  if (typeof v !== "string" || !v) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Operational door for partner links: `AFFILIATE_URLS` as a JSON object of { recordId: "https://track/…" }.
 * It exists so a partner link can go live, be rotated, or be pulled the moment a network approves us —
 * an env change, not a data change plus a deploy. Nothing else about the rail changes: the URL is
 * consumed only by /go/:id and is never published in any surface (see isPublishedAffiliateInvariant).
 *
 * Precedence: an env entry WINS over the record's own `affiliate_url`, so a stale committed URL can be
 * replaced or withdrawn without touching seed data. Values that are not http(s) are ignored — this must
 * never become a way to redirect someone to a malformed or non-web target. Unknown ids are ignored.
 */
let affCacheKey: string | null = null;
let affCache: Record<string, string> = {};
let affEnvOverride: string | undefined = undefined;

/** Allow Cloudflare Workers (where secrets live on `env` rather than `process.env`) to inject AFFILIATE_URLS. */
export function setAffiliateUrlsOverride(raw: string | undefined): void {
  affEnvOverride = raw;
}

export function affiliateUrls(): Record<string, string> {
  const raw = affEnvOverride ?? process.env.AFFILIATE_URLS ?? "";
  if (raw === affCacheKey) return affCache;
  affCacheKey = raw;
  affCache = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && isHttpUrl(v)) affCache[k] = v;
        }
      }
    } catch {
      /* a malformed AFFILIATE_URLS must not break the site: no links become affiliate, everything
         keeps pointing at the issuer, and the disclosure stays in its honest non-affiliate state. */
    }
  }
  return affCache;
}

/** The partner URL that actually applies to this record: the env door if it names one, else the record. */
export function effectiveAffiliateUrl(b: Bonus): string | null {
  const fromEnv = affiliateUrls()[b.id];
  if (isHttpUrl(fromEnv)) return fromEnv;
  return isHttpUrl(b.affiliate_url) ? b.affiliate_url : null;
}

/** Destination for /go/:id: affiliate URL, else issuer page, else source page (first valid). */
export function resolveApplyUrl(b: Bonus): string | null {
  for (const c of [effectiveAffiliateUrl(b), b.application_url, b.source_url]) if (isHttpUrl(c)) return c;
  return null;
}

export function isSponsored(b: Bonus): boolean {
  return effectiveAffiliateUrl(b) !== null;
}

export function affiliateActive(bs: Bonus[]): boolean {
  return bs.some(isSponsored);
}

export interface SponsorSlot {
  name: string;
  tagline: string;
  url: string;
  cta: string;
}

/**
 * Optional env-driven Weekly Sponsor placement (`SPONSOR_NAME`, `SPONSOR_TAGLINE`, `SPONSOR_URL`,
 * optional `SPONSOR_CTA`). Rendered ONLY inside an FTC-labeled "Sponsored Partner" slot,
 * strictly separated from organic offer rankings.
 */
export function getSponsor(): SponsorSlot | null {
  const name = (process.env.SPONSOR_NAME ?? "").trim();
  const tagline = (process.env.SPONSOR_TAGLINE ?? "").trim();
  const url = (process.env.SPONSOR_URL ?? "").trim();
  const cta = (process.env.SPONSOR_CTA ?? "Learn more →").trim() || "Learn more →";
  if (!name || !tagline || !isHttpUrl(url)) return null;
  return { name, tagline, url, cta };
}

export function publicBase(): string {
  return (process.env.PUBLIC_URL ?? "https://aiagentscity.com/benefits").replace(/\/+$/, "");
}

const AGGREGATOR_HOST_TOKENS = [
  "doctorofcredit.com",
  "nerdwallet.com",
  "thepointsguy.com",
  "frequentmiler.com",
  "hustlermoneyblog.com",
  "bankrate.com",
  "pointsyeah.com",
  "thebonusstack.com",
  "bonusfolio.com",
  "dannydealguru.com",
  "finder.com",
  "awardwallet.com",
  "cnn.com",
  "cbsnews.com",
  "forbes.com",
  "cnbc.com",
  "creditkarma.com",
  "wallethub.com",
  "upgradedpoints.com",
  "uscreditcardguide.com",
  "bankbonus.com",
  "reddit.com",
];

/** Canonical slug redirects for deduplicated or value-aligned records. */
export const SLUG_REDIRECTS: Record<string, string> = {
  "wells-fargo-premier-checking-2000": "wells-fargo-premier-checking-2500",
  "wells-fargo-premier-wellstrade-2000": "wells-fargo-premier-checking-2500",
  "wells-fargo-premier-relationship-3500": "wells-fargo-premier-checking-2500",
  "bask-bank-checking-savings-300": "bask-bank-interest-savings-checking-300",
  "capital-one-360-checking-debit-250": "capital-one-360-checking-250",
  "chase-total-checking-tiered-900": "chase-total-checking-400",
  "chase-private-client-checking-3000": "chase-private-client-checking-1000",
  "santander-checking-500": "santander-checking-300",
};

export function resolveSlugRedirect(id: string): string | null {
  return SLUG_REDIRECTS[id] ?? null;
}

export function classifySourceUrl(url: string | null | undefined): {
  source_type: "issuer" | "aggregator" | "unknown";
  source_domain: string | null;
} {
  if (!url || !isHttpUrl(url)) return { source_type: "unknown", source_domain: null };
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const isAgg = AGGREGATOR_HOST_TOKENS.some((tok) => host === tok || host.endsWith(`.${tok}`));
    return { source_type: isAgg ? "aggregator" : "issuer", source_domain: host };
  } catch {
    return { source_type: "unknown", source_domain: null };
  }
}

export function verificationAgeDays(lastVerified: string | null | undefined, todayIso?: string): number | null {
  if (!lastVerified || !/^\d{4}-\d{2}-\d{2}$/.test(lastVerified)) return null;
  const ref = todayIso ?? new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const ms = Date.parse(`${ref}T00:00:00Z`) - Date.parse(`${lastVerified}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}

export interface CatalogAuditStats {
  generated_at: string;
  total_offers: number;
  fresh_verified_count: number;
  stale_over_30d_count: number;
  total_headline_value_usd: number;
  headline_value_method: string;
  issuer_sourced_count: number;
  aggregator_sourced_count: number;
  issuer_sourced_pct: number;
  oldest_verified_date: string | null;
  newest_verified_date: string | null;
  verification_age_histogram: {
    days_0_7: number;
    days_8_30: number;
    days_31_60: number;
    days_over_60: number;
    unknown: number;
  };
  by_type: Record<string, number>;
}

export function computeCatalogAuditStats(offers: Bonus[], todayIso?: string): CatalogAuditStats {
  let issuerCount = 0;
  let aggCount = 0;
  let freshCount = 0;
  let staleCount = 0;
  let oldest: string | null = null;
  let newest: string | null = null;
  const hist = { days_0_7: 0, days_8_30: 0, days_31_60: 0, days_over_60: 0, unknown: 0 };
  const byType: Record<string, number> = { bank_account: 0, credit_card: 0, savings: 0, brokerage: 0 };

  for (const o of offers) {
    byType[o.bonus_type] = (byType[o.bonus_type] ?? 0) + 1;
    const { source_type } = classifySourceUrl(o.source_url);
    if (source_type === "issuer") issuerCount += 1;
    else if (source_type === "aggregator") aggCount += 1;

    const v = o.last_verified_date;
    if (v) {
      if (!oldest || v < oldest) oldest = v;
      if (!newest || v > newest) newest = v;
    }
    const age = verificationAgeDays(v, todayIso);
    if (age == null) {
      hist.unknown += 1;
      staleCount += 1;
    } else if (age <= 7) {
      hist.days_0_7 += 1;
      freshCount += 1;
    } else if (age <= 30) {
      hist.days_8_30 += 1;
      freshCount += 1;
    } else if (age <= 60) {
      hist.days_31_60 += 1;
      staleCount += 1;
    } else {
      hist.days_over_60 += 1;
      staleCount += 1;
    }
  }

  const total = offers.length;
  const headlineTotal = Math.round(offers.reduce((s, o) => s + o.bonus_amount_usd, 0) * 100) / 100;
  return {
    generated_at: new Date().toISOString(),
    total_offers: total,
    fresh_verified_count: freshCount,
    stale_over_30d_count: staleCount,
    total_headline_value_usd: headlineTotal,
    headline_value_method: "Sum of headline_value_usd (primary bonus_amount_usd) across deduplicated, active, positive-bonus (> $0) offers.",
    issuer_sourced_count: issuerCount,
    aggregator_sourced_count: aggCount,
    issuer_sourced_pct: total > 0 ? Math.round((issuerCount / total) * 1000) / 10 : 0,
    oldest_verified_date: oldest,
    newest_verified_date: newest,
    verification_age_histogram: hist,
    by_type: byType,
  };
}

export type PublicBonus = Omit<Bonus, "affiliate_url"> & {
  source_type: "issuer" | "aggregator" | "unknown";
  source_domain: string | null;
  headline_value_usd: number;
  expiry_status: "dated" | "no_published_end_date";
  is_stale: boolean;
  verification_age_days: number | null;
  sponsored: boolean;
  apply_url: string | null;
  disclosure_url: string;
};

export function toPublic(b: Bonus): PublicBonus {
  const { affiliate_url: _hidden, ...rest } = b;
  const { source_type, source_domain } = classifySourceUrl(b.source_url);
  const age = verificationAgeDays(b.last_verified_date);
  return {
    ...rest,
    source_type,
    source_domain,
    headline_value_usd: b.bonus_amount_usd,
    expiry_status: b.expiry_date ? "dated" : "no_published_end_date",
    is_stale: age == null ? true : age > 30,
    verification_age_days: age,
    sponsored: isSponsored(b),
    apply_url: resolveApplyUrl(b) ? `${publicBase()}/go/${b.id}` : null,
    disclosure_url: `${publicBase()}/disclosure`,
  };
}

/** One-sentence disclosure used on the landing box, llms.txt and MCP docs. Wording is Morgan-reviewed. */
export function disclosureShort(live: boolean): string {
  return live
    ? "Some Apply links are affiliate links: we earn a commission if you open an account through them, at no extra cost to you. Commissions never influence which offers we list or how we order them."
    : "Apply links currently go to each issuer's own page, or to the bonus tracker where we confirmed the terms, and earn us nothing. If affiliate links are added later they will be labelled Sponsored, and commissions will not be used in deciding which offers we list or how we order them.";
}
