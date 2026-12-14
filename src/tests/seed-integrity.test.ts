import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isServable } from "../db.js";
import type { Bonus } from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.resolve(__dirname, "..", "..", "seed-data");
const RELEASE_CUTOFF = "2026-12-14";

function loadAllSeedOffers(): Array<{ file: string; offer: Bonus }> {
  const files = fs.readdirSync(SEED_DIR).filter((f) => f.endsWith(".json")).sort();
  const out: Array<{ file: string; offer: Bonus }> = [];
  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(SEED_DIR, file), "utf8")) as Bonus[];
    for (const offer of parsed) {
      out.push({ file, offer });
    }
  }
  return out;
}

describe("seed-data integrity (release-2026-12-14)", () => {
  const offers = loadAllSeedOffers();
  const active = offers.filter(({ offer }) => isServable(offer, RELEASE_CUTOFF));

  it("explicitly marks all offers with expiry_date < 2026-12-14 as status='expired' and non-servable", () => {
    const unmarked = offers.filter(
      ({ offer }) =>
        offer.expiry_date != null &&
        offer.expiry_date < RELEASE_CUTOFF &&
        (offer.status !== "expired" || isServable(offer, RELEASE_CUTOFF)),
    );
    assert.deepEqual(
      unmarked.map(({ offer }) => `${offer.id}:${offer.expiry_date}:${offer.status ?? "unset"}`),
      [],
    );
  });

  it("provides a non-empty source_url on every servable offer", () => {
    const missing = active.filter(({ offer }) => !offer.source_url);
    assert.deepEqual(
      missing.map(({ offer }) => offer.id),
      [],
    );
  });

  it("only allows null application_url on servable offers when in-branch enrollment is documented", () => {
    const undocumented = active.filter(({ offer }) => {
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
