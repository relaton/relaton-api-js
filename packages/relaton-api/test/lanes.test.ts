import { describe, expect, it } from "vitest";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import { lanesFor } from "../src/pubid/lanes";

describe("lanesFor (#188 dual read)", { timeout: 60_000 }, () => {
  it("gives the pubid lane keys of a parsed id", async () => {
    const lanes = await lanesFor("ISO 9001:2015");
    expect(lanes.dated).toContain("ISO9001:2015");
    expect(lanes.undated).toContain("ISO9001");
    expect(lanes.allParts).toContain("ISO9001");
  });

  it("probes no key of the rows stored before #188", async () => {
    const lanes = await lanesFor("ISO 19105:2022");
    expect(lanes.undated).toEqual(["ISO19105"]);
    expect(lanes.allParts).toEqual(["ISO19105"]);
    expect(lanes.undated).not.toContain("ISO5");
  });

  it("reads the flavor hint: tgpp lane keys keep the 3GPP prefix", async () => {
    const lanes = await lanesFor("3GPP TR 00.01U:UMTS/3.0.0", "tgpp");
    expect(lanes.dated).toEqual(["3GPPTR00.01U:UMTS/3.0.0"]);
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

  it.each([
    ["EN 60052:2003", "ENIEC60052:2003", "ENIEC60052"],
    ["EN IEC 60052:2003", "EN60052:2003", "EN60052"],
    ["BS EN 60052:2003", "BSENIEC60052:2003", "BSENIEC60052"],
    ["BS EN IEC 60052:2003", "BSEN60052:2003", "BSEN60052"],
    ["EVS-EN 60052:2003", "EVS-ENIEC60052:2003", "EVS-ENIEC60052"],
    ["EVS-EN IEC 60052:2003", "EVS-EN60052:2003", "EVS-EN60052"],
  ])("reads both spellings of the IEC adoption %s", async (input, dated, undated) => {
    const lanes = await lanesFor(input);
    expect(lanes.dated).toContain(dated);
    expect(lanes.undated).toContain(undated);
    expect(lanes.allParts).toContain(undated);
  });

  it("adds no IEC spelling to a European norm that adopts no IEC standard", async () => {
    expect((await lanesFor("EN 13250:2000")).dated).toEqual(["EN13250:2000"]);
    expect((await lanesFor("EN ISO 9001:2015")).undated).toEqual(["ENISO9001"]);
  });
});
