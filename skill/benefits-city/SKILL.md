---
name: benefits-city
description: Find, compare, time-check, and evaluate eligibility for US bank-account, savings, credit-card, and brokerage signup bonuses; returns source-checked offers with expiry dates and tracked apply links. Use when a user asks which bonus fits their deposit/payroll, what is expiring, or how offers compare.
---

# Benefits City — how to finish the job

Tools say *what*; this says *how*. This is a globally accessible API for US financial offers (12 MCP tools, no API key required for free reads).

1. **Shortlist.** `search_bonuses` with the user's constraints: `bonus_type` (`bank_account` | `credit_card` | `savings` | `brokerage`), `state` (2-letter; nationwide offers always match), `min_bonus_amount_usd`, `direct_deposit_required`, `balance_transfer`. Results are sorted by bonus value, highest first (cards at estimated USD value). Commission is never an input to ordering.
2. **Check eligibility.** `optimize_bonus_stack` runs the shared deterministic, issuer-cited eligibility check (free top-3 preview; defaults to US personal checking & savings). Explicit `0` and `false` are enforced as hard constraints; omitted inputs return `needs_information` with follow-up questions rather than assuming eligibility. For up to 10 ranked offers, see `POST /api/x402/optimize` (`/.well-known/x402.json`).
3. **Check time.** `expiring_soon` (`days`). An offer with no stated end date is never listed there. Treat anything inside 14 days as urgent and say so.
4. **Compare.** `compare_bonuses` with 2–4 ids. Name the highest bonus and the earliest expiry.
5. **Confirm before recommending.** `get_bonus` for requirements, minimum deposit, direct-deposit rules, verification method (`issuer_page` vs `aggregator_consensus`), and `last_verified_date`. Quote the requirements; do not paraphrase money amounts.
6. **Self-serve docs & telemetry.** `benefits_api_docs`, `benefits_examples`, and `get_agent_traffic` are available anytime.
7. **Hand off.** Give the user `apply_url` (our tracked link). If `sponsored` is true, say the link is an affiliate link and that commissions never affect ranking (see `disclosure_url`).

Rules: credit-card `bonus_amount_usd` is an *estimated* USD value of points — say "est."; always show `source_url`, verification method, and `last_verified_date`; never imply issuer approval; this is information, not financial advice; if an offer is missing, say it is not in the dataset rather than guessing.
