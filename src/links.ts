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

let cachedAffRaw: string | undefined;
let cachedAffMap: Record<string, string> = {};

/**
 * Env-driven affiliate map (`AFFILIATE_URLS='{"chase-total-checking-400":"https://..."}'`).
 * Lets partner links go live on Railway without editing seed JSON or redeploying.
 */
export function envAffiliateUrl(offerId: string): string | null {
  const raw = process.env.AFFILIATE_URLS ?? "";
  if (raw !== cachedAffRaw) {
    cachedAffRaw = raw;
    cachedAffMap = {};
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (isHttpUrl(v)) cachedAffMap[k] = v;
          }
        }
      } catch {
        /* ignore malformed env JSON */
      }
    }
  }
  return cachedAffMap[offerId] ?? null;
}

/** Destination for /go/:id: env affiliate URL, else record affiliate URL, else issuer page, else source page. */
export function resolveApplyUrl(b: Bonus): string | null {
  for (const c of [envAffiliateUrl(b.id), b.affiliate_url, b.application_url, b.source_url]) {
    if (isHttpUrl(c)) return c;
  }
  return null;
}

export function isSponsored(b: Bonus): boolean {
  return isHttpUrl(envAffiliateUrl(b.id)) || isHttpUrl(b.affiliate_url);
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

export type PublicBonus = Omit<Bonus, "affiliate_url"> & {
  sponsored: boolean;
  apply_url: string | null;
  disclosure_url: string;
};

export function toPublic(b: Bonus): PublicBonus {
  const { affiliate_url: _hidden, ...rest } = b;
  return {
    ...rest,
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
