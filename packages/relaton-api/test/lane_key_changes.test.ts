import { describe, expect, it } from "vitest";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import { emptyTally, tallyRow, tallyStoredRows, type StoredSearchRow } from "../src/lib/lane_key_changes";
import { workerLaneKeys } from "../src/pubid/lanes";

describe("tallyRow", () => {
  it("counts nothing when the keys are the same", () => {
    const tally = emptyTally();
    tallyRow(tally, "RFC 2045", "ietf", { norm: "RFC2045", undated_norm: "RFC2045", allparts_norm: "RFC2045" },
      laneKeysFrom("RFC 2045", {}));
    expect(tally).toEqual(emptyTally());
  });

  it("keeps at most the given number of samples for each flavor and column", () => {
    const tally = emptyTally();
    for (const key of ["A 1", "A 2", "A 3"]) tallyRow(tally, key, "x", null, laneKeysFrom(key, {}), 2);
    tallyRow(tally, "B 1", "y", null, laneKeysFrom("B 1", {}), 2);
    expect(tally.changed.x).toEqual({ rows: 3, norm: 3, undated_norm: 3, allparts_norm: 3 });
    const count = (flavor: string, column: string) =>
      tally.samples.filter((s) => s.flavor === flavor && s.column === column).length;
    expect(count("x", "norm")).toBe(2);
    expect(count("x", "undated_norm")).toBe(2);
    expect(count("x", "allparts_norm")).toBe(2);
    expect(count("y", "norm")).toBe(1);
  });
});

describe("tallyStoredRows", { timeout: 60_000 }, () => {
  const stored: StoredSearchRow[] = [
    { key: "ISO 19115:2003", flavor: "iso", docid: "ISO 19115:2003", norm: "ISO19115:2003", undated_norm: "ISO5", allparts_norm: "ISO5" },
    { key: "RFC 2045", flavor: "ietf", docid: "RFC 2045", norm: "RFC2045", undated_norm: "RFC", allparts_norm: "RFC" },
    { key: "3GPP TR 21.905:REL-10/10.0.0", flavor: "3gpp", docid: null,
      norm: "3GPPTR21.905:REL-10/10.0.0", undated_norm: "3GPPTR21.905:REL-10/10.0.0", allparts_norm: "3GPPTR21.905:REL-10/10.0.0" },
  ];

  it("walks the pages by key and counts the changed keys by flavor and column", async () => {
    const cursors: string[] = [];
    const readPage = async (cursor: string, limit: number) => {
      cursors.push(cursor);
      return stored.filter((row) => row.key > cursor).sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, limit);
    };
    const tally = await tallyStoredRows(readPage, workerLaneKeys("pubid"), 2);
    expect(tally.scanned).toBe(3);
    expect(cursors).toEqual(["", "ISO 19115:2003", "RFC 2045"]);
    expect(tally.changed).toEqual({
      iso: { rows: 1, norm: 0, undated_norm: 1, allparts_norm: 1 },
      ietf: { rows: 1, norm: 0, undated_norm: 1, allparts_norm: 1 },
    });
    expect(tally.samples).toContainEqual({ key: "RFC 2045", flavor: "ietf", column: "undated_norm", stored: "RFC", derived: "RFC2045" });
  });
});
