import { describe, expect, it } from "vitest";
import { searchRowOf } from "../src/lib/storage2";
import { workerLaneKeys } from "../src/pubid/lanes";

function rowFor(docid: string) {
  return searchRowOf(docid, "iso", "data/x.yaml", { docidentifier: [{ content: docid, primary: true }] }, workerLaneKeys());
}

describe("searchRowOf lane keys (#188)", { timeout: 60_000 }, () => {
  it("writes the pubid lane keys", async () => {
    const row = await rowFor("ISO 19105:2022");
    expect(row.norm).toBe("ISO19105:2022");
    expect(row.undated_norm).toBe("ISO19105");
    expect(row.allparts_norm).toBe("ISO19105");
  });
});
