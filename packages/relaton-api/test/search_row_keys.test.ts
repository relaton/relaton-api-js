import { describe, expect, it } from "vitest";
import { searchRowOf } from "../src/lib/storage2";
import { workerLaneKeys } from "../src/pubid/lanes";

function rowFor(docid: string, mode: "pubid" | "legacy") {
  return searchRowOf(docid, "iso", "data/x.yaml", { docidentifier: [{ content: docid, primary: true }] }, workerLaneKeys(mode));
}

describe("searchRowOf lane keys (#188)", { timeout: 60_000 }, () => {
  it("writes the pubid lane keys", async () => {
    const row = await rowFor("ISO 19105:2022", "pubid");
    expect(row.norm).toBe("ISO19105:2022");
    expect(row.undated_norm).toBe("ISO19105");
    expect(row.allparts_norm).toBe("ISO19105");
  });

  it("writes the keys of the rows stored before #188 in the legacy mode", async () => {
    const row = await rowFor("ISO 19105:2022", "legacy");
    expect(row.norm).toBe("ISO19105:2022");
    expect(row.undated_norm).toBe("ISO5");
    expect(row.allparts_norm).toBe("ISO5");
  });
});
