import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.resolve(__dirname, "..", "..", "seed-data");
const RELEASE_CUTOFF = "2026-12-14";

interface SeedBonus {
  id: string;
  expiry_date?: string | null;
  application_url?: string | null;
  source_url?: string | null;
  requirements?: string[];
}

function loadAllSeedOffers(): Array<{ file: string; offer: SeedBonus }> {
  const files = fs.readdirSync(SEED_DIR).filter((f) => f.endsWith(".json")).sort();
  const out: Array<{ file: string; offer: SeedBonus }> = [];
  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(SEED_DIR, file), "utf8")) as SeedBonus[];
    for (const offer of parsed) {
      out.push({ file, offer });
    }
  }
  return out;
}

describe("seed-data integrity (release-2026-12-14)", () => {
  const offers = loadAllSeedOffers();

  it("contains no expired offers prior to 2026-12-14", () => {
    const expired = offers.filter(
      ({ offer }) => offer.expiry_date != null && offer.expiry_date < RELEASE_CUTOFF,
    );
    assert.deepEqual(
      expired.map(({ offer }) => `${offer.id}:${offer.expiry_date}`),
      [],
    );
  });

  it("provides a non-empty source_url on every active offer", () => {
    const missing = offers.filter(({ offer }) => !offer.source_url);
    assert.deepEqual(
      missing.map(({ offer }) => offer.id),
      [],
    );
  });

  it("only allows null application_url when in-branch enrollment is documented", () => {
    const undocumented = offers.filter(({ offer }) => {
      if (offer.application_url) return false;
      const reqs = (offer.requirements ?? []).join(" ").toLowerCase();
      return !reqs.includes("in-branch");
    });
    assert.deepEqual(
      undocumented.map(({ offer }) => offer.id),
      [],
    );
  });
});
