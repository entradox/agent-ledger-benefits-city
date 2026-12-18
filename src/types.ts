export type BonusType = "bank_account" | "credit_card" | "savings" | "brokerage";
export type BonusStatus = "active" | "expired" | "needs_review" | "no_current_bonus";
export type SourceType = "issuer" | "aggregator" | "unknown";
export type ExpiryStatus = "dated" | "no_published_end_date";

export interface OfferHistoryEntry {
  amount_usd: number;
  /** "YYYY-MM-DD" or null when unknown */
  valid_from: string | null;
  valid_to: string | null;
}

export interface Verification {
  /** issuer_page = we fetched the issuer's own page; aggregator_consensus = 3+ reputable listings agree */
  method: "issuer_page" | "aggregator_consensus";
  /** "YYYY-MM-DD" */
  verified_at: string;
  sources: string[];
}

/** Structured eligibility facts (nullable = unknown). Consumed by the later planner sub-project. */
export interface Eligibility {
  new_to_bank: boolean | null;
  once_per_lifetime: boolean | null;
  cooldown_months: number | null;
  issuer_rules: string[];
}

/** A single bank account, savings account, credit card, or brokerage signup bonus offer. */
export interface Bonus {
  /** kebab-case unique id, e.g. "chase-total-checking-400" */
  id: string;
  /** e.g. "Chase" */
  bank_or_issuer: string;
  /** e.g. "Total Checking" */
  product_name: string;
  bonus_type: BonusType;
  /** Advertised bonus in USD. For credit cards: estimated USD value of the points/miles bonus.
   *  This is the value a typical applicant receives by completing the stated requirements, and it is
   *  what ranking uses. A tiered offer stores its top tier in `bonus_max_usd`, never here. */
  bonus_amount_usd: number;
  /** Top tier of a tiered offer, when reaching it needs more than the stated requirements. */
  bonus_max_usd: number | null;
  /** Points/miles granted (credit cards), null otherwise */
  bonus_points: number | null;
  /** Annual fee in USD (credit cards), null if none/unknown */
  annual_fee_usd: number | null;
  /** BALANCE-TRANSFER TERMS (credit cards). null = the issuer's page does not state it, or we have
   *  not confirmed it there. Never 0 as a stand-in for unknown — 0 means the issuer states a 0% intro
   *  rate on transferred balances.
   *  `bt_intro_apr_pct`  intro APR applied to transferred balances, in percent
   *  `bt_intro_months`   length of that intro window, in months — the ranking axis for /best/balance-transfer
   *  `bt_fee_pct`        balance-transfer fee, percent of each transfer
   *  `bt_fee_min_usd`    the issuer's stated dollar floor on that fee, null when none is stated */
  bt_intro_apr_pct: number | null;
  bt_intro_months: number | null;
  bt_fee_pct: number | null;
  bt_fee_min_usd: number | null;
  /** Plain-English qualifying requirements */
  requirements: string[];
  /** Minimum opening deposit in USD, null if none/unknown */
  min_deposit_usd: number | null;
  direct_deposit_required: boolean;
  /** "YYYY-MM-DD" or null when the bank states no end date */
  expiry_date: string | null;
  /** "nationwide" or array of 2-letter US state codes */
  states_available: string | string[];
  /** The issuer's own offer/application page (never an affiliate URL) */
  application_url: string | null;
  /** Partner-tracked URL; used by /go/:id when present. NEVER published in feeds/MCP/CLI. */
  affiliate_url: string | null;
  /** Page where the live terms were confirmed */
  source_url: string | null;
  /** "YYYY-MM-DD" the terms were last confirmed */
  last_verified_date: string | null;
  offer_history: OfferHistoryEntry[];
  verification: Verification | null;
  status: BonusStatus;
  eligibility: Eligibility | null;
  /** Multi-category tags for cross-category promos so deduplicated offers appear in all relevant
   *  category filters without double-counting. */
  categories?: BonusType[];
  /** Explicit cents-per-point valuation basis for credit card points estimates (e.g. 1.6 cpp). */
  points_valuation_cents?: number | null;
  /** Served shape only — set by `toPublic()` in src/links.ts */
  source_type?: SourceType;
  source_domain?: string | null;
  headline_value_usd?: number;
  expiry_status?: ExpiryStatus;
  is_stale?: boolean;
  verification_age_days?: number | null;
  /** Served shape only — set by `toPublic()` in src/links.ts (isSponsored: true when affiliate_url
   *  is a valid http(s) URL). Never stored in seed data or the JSON db. */
  sponsored?: boolean;
  /** Served shape only — set by `toPublic()` in src/links.ts as `${publicBase()}/go/${id}` when
   *  resolveApplyUrl() finds a target. Never stored in seed data or the JSON db. */
  apply_url?: string | null;
  /** Served shape only — set by `toPublic()` in src/links.ts as `${publicBase()}/disclosure`
   *  (publicBase() reads the PUBLIC_URL env). Never stored in seed data or the JSON db. */
  disclosure_url?: string;
}

/** Raw shape accepted from seed JSON files (some fields optional, defaults applied). */
export type SeedBonus = Partial<Bonus> &
  Pick<Bonus, "id" | "bank_or_issuer" | "product_name" | "bonus_type" | "bonus_amount_usd">;
