import test from "node:test";
import assert from "node:assert/strict";
import { setupDb } from "./helpers.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const seedDir = path.join(ROOT, "seed-data");

// Load real active offers from seed-data so the regression runs against the real catalog.
const realOffers = ["bank-account-bonuses.json", "savings-bonuses.json", "credit-card-bonuses.json", "brokerage-bonuses.json"]
  .flatMap((f) => JSON.parse(fs.readFileSync(path.join(seedDir, f), "utf8")));

await setupDb(realOffers);

const { optimizeBonusStack } = await import("../x402.js");

test("REGRESSION: zero or omitted monthly_spend_usd must never return positive-spend credit cards as fitting", () => {
  const inputs = [
    { state: "GA", available_cash_usd: 1000, monthly_spend_usd: 0, has_direct_deposit: false, has_business: false },
    { state: "GA", available_cash_usd: 1000, has_direct_deposit: false, has_business: false },
    { state: "GA", available_cash_usd: 1000, monthly_spend_usd: 1, has_direct_deposit: false, has_business: false },
  ];

  for (const input of inputs) {
    const plan = optimizeBonusStack(input);
    const cards = plan.offers.filter((o) => o.bonus_type === "credit_card");
    assert.equal(
      cards.length,
      0,
      `Expected 0 credit cards for input ${JSON.stringify(input)}, but got ${cards.map((c) => c.id).join(", ")} (total $${plan.total_estimated_usd})`,
    );
  }
});
