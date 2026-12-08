import { describe, expect, it } from "vitest";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import { lanesFor } from "../src/pubid/lanes";
import { deriveKeys } from "../src/pubid/keys";

describe("lanesFor (#188 dual read)", { timeout: 60_000 }, () => {
  it("gives the pubid lane keys of a parsed id", async () => {
    const lanes = await lanesFor("ISO 9001:2015");
    expect(lanes.dated).toContain("ISO9001:2015");
    expect(lanes.undated).toContain("ISO9001");
    expect(lanes.allParts).toContain("ISO9001");
  });

  it("keeps the legacy keys next to the pubid keys", async () => {
    const input = "IEC 60601-1-10:2013/AMD1:2016";
    const legacy = deriveKeys(input);
    const lanes = await lanesFor(input);
    expect(lanes.allParts).toContain("IEC60601/AMD1");
    expect(lanes.allParts).toContain(legacy.allparts);
    expect(lanes.undated).toContain(legacy.undated);
    expect(lanes.dated).toContain(legacy.norm);
  });

  it("probes the new undated key and the over-stripped key that stored rows carry", async () => {
    const lanes = await lanesFor("ISO 19105:2022");
    expect(lanes.undated).toContain("ISO19105");
    expect(lanes.undated).toContain("ISO5");
    expect(lanes.allParts).toContain("ISO19105");
    expect(lanes.allParts).toContain("ISO5");
  });

  it("reads the flavor hint: tgpp renders without the 3GPP prefix", async () => {
    const lanes = await lanesFor("3GPP TR 00.01U:UMTS/3.0.0", "tgpp");
    expect(lanes.dated).toContain("TR00.01U:UMTS/3.0.0");
    expect(lanes.dated).toContain("3GPPTR00.01U:UMTS/3.0.0");
  });

  it("parses a PARG flavor in workerd", async () => {
    const lanes = await lanesFor("RFC 8446");
    expect(lanes.dated).toEqual(["RFC8446"]);
  });

  it("derives the keys of an unparsed input from the input as typed", async () => {
    const lanes = await lanesFor("  Foo Bar 12:2020 ");
    const typed = laneKeysFrom("Foo Bar 12:2020", {});
    expect(lanes.dated).toContain(typed.dated);
    expect(lanes.undated).toContain(typed.undated);
  });

  it("lists each key once and drops blank keys", async () => {
    const lanes = await lanesFor("ISO 9001:2015");
    for (const keys of [lanes.dated, lanes.undated, lanes.allParts]) {
      expect(new Set(keys).size).toBe(keys.length);
      expect(keys).not.toContain("");
    }
  });

  it("gives no keys for a blank input", async () => {
    expect(await lanesFor("   ")).toEqual({ dated: [], undated: [], allParts: [] });
  });
});
