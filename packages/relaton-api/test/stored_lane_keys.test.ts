import { describe, expect, it } from "vitest";
import { laneKeysFrom, laneKeysOf } from "@pubid/pubid/dist/lane-keys.js";
import { parseId, RESOLVE_FLAVORS } from "../src/pubid/engine";
import { deriveLegacyKeys } from "../src/pubid/keys";
import { workerLaneKeys } from "../src/pubid/lanes";
import { LANE_KEY_FLAVORS, laneKeysModeOf, pubidFlavorOf } from "../src/pubid/stored_lane_keys";
import { deriveSearchRow, searchRowOf } from "../src/lib/storage2";

const pubidKeys = workerLaneKeys("pubid");

async function parsedKeys(docid: string, pubidFlavor: string) {
  const parsed = await parseId(docid, pubidFlavor);
  if (!parsed.ok) throw new Error(`${docid} does not parse as ${pubidFlavor}`);
  return laneKeysOf(parsed.id);
}

describe("pubidFlavorOf", () => {
  it("maps the relaton collections to the pubid flavors", () => {
    expect(pubidFlavorOf("3gpp")).toBe("tgpp");
    expect(pubidFlavorOf("itu-r")).toBe("itu");
    expect(pubidFlavorOf("rfcs")).toBe("ietf");
    expect(pubidFlavorOf("rfcsubseries")).toBe("ietf");
    expect(pubidFlavorOf("iso")).toBe("iso");
  });

  it("gives no flavor for a collection with no worker grammar", () => {
    expect(pubidFlavorOf("eu")).toBeNull();
    expect(pubidFlavorOf("sae")).toBeNull();
    expect(pubidFlavorOf("etsi")).toBeNull();
  });

  it("lists the same flavors as the worker engine", () => {
    expect([...LANE_KEY_FLAVORS].sort()).toEqual([...RESOLVE_FLAVORS].sort());
  });
});

describe("laneKeysModeOf", () => {
  it("reads legacy only from the legacy setting", () => {
    expect(laneKeysModeOf("legacy")).toBe("legacy");
    expect(laneKeysModeOf(" Legacy ")).toBe("legacy");
    expect(laneKeysModeOf("pubid")).toBe("pubid");
    expect(laneKeysModeOf(undefined)).toBe("pubid");
    expect(laneKeysModeOf("")).toBe("pubid");
  });
});

describe("workerLaneKeys (#188 PR B)", { timeout: 60_000 }, () => {
  const cases: [string, string, string, Partial<{ dated: string; undated: string; all_parts: string }>][] = [
    ["iso", "iso", "ISO 19115:2003", { dated: "ISO19115:2003", undated: "ISO19115", all_parts: "ISO19115" }],
    ["iso", "iso", "ISO 19115-1:2014/Amd 1:2018", { undated: "ISO19115-1/AMD1", all_parts: "ISO19115/AMD1" }],
    ["iec", "iec", "IEC 62019:2016", { undated: "IEC62019" }],
    ["ietf", "ietf", "RFC 2045", { dated: "RFC2045", undated: "RFC2045", all_parts: "RFC2045" }],
    ["rfcs", "ietf", "RFC 2045", { undated: "RFC2045" }],
    ["itu", "itu", "ITU-T G.989.3 (05/2015)", { dated: "ITU-TG.989.3(05/2015)", undated: "ITU-TG.989.3" }],
    ["itu-r", "itu", "ITU-R BT.709-6 (06/2015)", { dated: "ITU-RBT.709-6(06/2015)", undated: "ITU-RBT.709-6" }],
    ["nist", "nist", "NIST SP 800-53r5", { dated: "NISTSP800-53R5" }],
    ["ieee", "ieee", "IEEE Std 802.3-2015", { dated: "IEEESTD802.3-2015", undated: "IEEESTD802.3" }],
    ["gost", "gost", "GOST R 1.0-2012", { undated: "GOSTR1.0" }],
    ["jis", "jis", "JIS X 0208:1997", { undated: "JISX0208" }],
  ];

  for (const [collection, pubidFlavor, docid, pins] of cases) {
    it(`writes the laneKeysOf keys of a ${collection} record: ${docid}`, async () => {
      const keys = await pubidKeys(docid, collection);
      expect(keys).toEqual(await parsedKeys(docid, pubidFlavor));
      expect(keys).toMatchObject(pins);
    });
  }

  it("keeps the 3GPP prefix in every lane of a 3gpp record", async () => {
    const docid = "3GPP TR 21.905:REL-10/10.0.0";
    const keys = await pubidKeys(docid, "3gpp");
    expect(keys).toEqual(await parsedKeys(docid, "tgpp"));
    expect(keys.dated).toBe("3GPPTR21.905:REL-10/10.0.0");
    expect(keys.undated.startsWith("3GPP")).toBe(true);
    expect(keys.all_parts.startsWith("3GPP")).toBe(true);
  });

  it("gives the laneKeysFrom keys of a docid that does not parse", async () => {
    const docid = "not an identifier 2015";
    expect(await pubidKeys(docid, "iso")).toEqual(laneKeysFrom(docid, {}));
  });

  it("gives the laneKeysFrom keys for a collection with no grammar", async () => {
    const docid = "Regulation (EU) 2016/679";
    expect(await pubidKeys(docid, "eu")).toEqual(laneKeysFrom(docid, {}));
  });

  it("writes the deriveLegacyKeys keys in the legacy mode", async () => {
    const legacy = deriveLegacyKeys("ISO 19115:2003");
    expect(await workerLaneKeys("legacy")("ISO 19115:2003", "iso")).toEqual({
      dated: legacy.norm, undated: legacy.undated, all_parts: legacy.allparts,
    });
  });
});

describe("searchRowOf", { timeout: 60_000 }, () => {
  const data = { docidentifier: [{ content: "ISO 19105:2022", primary: true }] };

  it("puts the lane keys of the primary docid in the row", async () => {
    const row = await searchRowOf("ISO 19105:2022", "iso", "data/x.yaml", data, pubidKeys);
    expect(row).toMatchObject({ norm: "ISO19105:2022", undated_norm: "ISO19105", allparts_norm: "ISO19105" });
    expect(row).toEqual(deriveSearchRow("ISO 19105:2022", "iso", "data/x.yaml", data, {
      dated: "ISO19105:2022", undated: "ISO19105", all_parts: "ISO19105",
    }));
  });

  it("derives the keys from the document key when no docid is given", async () => {
    const row = await searchRowOf("ISO 19105:2022", "iso", "data/x.yaml", {}, pubidKeys);
    expect(row.docid).toBeNull();
    expect(row.undated_norm).toBe("ISO19105");
  });
});
