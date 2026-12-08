import { describe, expect, it } from "vitest";
import { deriveSearchRow } from "../src/lib/storage2";

function rowFor(docid: string) {
  return deriveSearchRow(docid, "iso", "data/x.yaml", {
    docidentifier: [{ content: docid, primary: true }],
  });
}

describe("deriveSearchRow lane keys (#188)", () => {
  it("writes the keys that the stored rows carry until the backfill switches ingest", () => {
    const row = rowFor("ISO 19105:2022");
    expect(row.norm).toBe("ISO19105:2022");
    expect(row.undated_norm).toBe("ISO5");
    expect(row.allparts_norm).toBe("ISO5");
  });
});
