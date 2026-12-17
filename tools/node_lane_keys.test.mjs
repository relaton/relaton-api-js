import { test } from "node:test";
import assert from "node:assert/strict";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import { nodeLaneKeys } from "../packages/relaton-api/src/pubid/node_lane_keys.ts";
import { deriveLegacyKeys } from "../packages/relaton-api/src/pubid/keys.ts";

const pubidKeys = nodeLaneKeys("pubid");

const PINS = [
  ["iso", "ISO 19115:2003", { dated: "ISO19115:2003", undated: "ISO19115", all_parts: "ISO19115" }],
  ["iso", "ISO 19115-1:2014/Amd 1:2018", { undated: "ISO19115-1/AMD1", all_parts: "ISO19115/AMD1" }],
  ["iec", "IEC 62019:2016", { undated: "IEC62019" }],
  ["ietf", "RFC 2045", { dated: "RFC2045", undated: "RFC2045", all_parts: "RFC2045" }],
  ["rfcs", "RFC 2045", { undated: "RFC2045" }],
  ["itu", "ITU-T G.989.3 (05/2015)", { dated: "ITU-TG.989.3(05/2015)", undated: "ITU-TG.989.3" }],
  ["itu-r", "ITU-R BT.709-6 (06/2015)", { dated: "ITU-RBT.709-6(06/2015)", undated: "ITU-RBT.709-6" }],
  ["nist", "NIST SP 800-53r5", { dated: "NISTSP800-53R5" }],
  ["ieee", "IEEE Std 802.3-2015", { dated: "IEEESTD802.3-2015", undated: "IEEESTD802.3", all_parts: "IEEESTD802" }],
  ["gost", "GOST R 1.0-2012", { undated: "GOSTR1.0" }],
  ["jis", "JIS X 0208:1997", { undated: "JISX0208" }],
  ["3gpp", "3GPP TR 21.905:REL-10/10.0.0", {
    dated: "3GPPTR21.905:REL-10/10.0.0", undated: "3GPPTR21.905:REL-10/10.0.0", all_parts: "3GPPTR21.905",
  }],
  ["ccsds", "CCSDS 350.9-G-2", { dated: "CCSDS350.9-G-2", undated: "CCSDS350.9-G-2", all_parts: "CCSDS350-G" }],
  ["etsi", "ETSI EN 300 386 V1.5.1 (2010-10)", {
    dated: "ETSIEN300386V1.5.1(2010-10)", undated: "ETSIEN300386V1.5.1", all_parts: "ETSIEN300386",
  }],
  ["bsi", "BS 2742:Addendum No. 1:1972", { dated: "BS2742:ADDENDUMNO.1:1972" }],
  ["ieee", "IEEE Std 844.1-2017/CSA C22.2 No. 293.1-17", {
    undated: "IEEESTD844.1/CSAC22.2NO.293.1", all_parts: "IEEESTD844/CSAC22.2NO.293.1",
  }],
  ["ieee", "IEEE Std 844.2-2017/CSA C293.2-17", {
    undated: "IEEESTD844.2/CSAC293.2", all_parts: "IEEESTD844/CSAC293.2",
  }],
  ["csa", "CAN/CSA-C22.2 NO. 60601-1:14 + A2:22 (R2022) (CONSOLIDATED)", {
    undated: "CAN/CSA-C22.2-60601-1+A2:22", all_parts: "CAN/CSA-C22.2-60601-1+A2:22",
  }],
  ["csa", "CAN/CSA-C22.2 NO. 60601-2-4:12 + A1:19 (R2021) (CONSOLIDATED)", {
    undated: "CAN/CSA-C22.2-60601-2-4+A1:19", all_parts: "CAN/CSA-C22.2-60601-2-4+A1:19",
  }],
  ["ieee", "IEEE Std 144-1971 (ANSI C37.24-1971)", {
    dated: "IEEESTD144-1971(ANSIC37.24-1971)", undated: "IEEESTD144(ANSIC37.24)", all_parts: "IEEESTD144(ANSIC37.24)",
  }],
];

for (const [collection, docid, pins] of PINS) {
  test(`the node path writes the worker's keys for a ${collection} record: ${docid}`, async () => {
    const keys = await pubidKeys(docid, collection);
    for (const [lane, value] of Object.entries(pins)) assert.equal(keys[lane], value, lane);
  });
}

test("the node path gives the laneKeysFrom keys of a docid that does not parse", async () => {
  assert.deepEqual(await pubidKeys("not an identifier 2015", "iso"), laneKeysFrom("not an identifier 2015", {}));
  assert.deepEqual(await pubidKeys("Regulation (EU) 2016/679", "eu"), laneKeysFrom("Regulation (EU) 2016/679", {}));
});

test("the node path writes the deriveLegacyKeys keys in the legacy mode", async () => {
  const legacy = deriveLegacyKeys("ISO 19115:2003");
  assert.deepEqual(await nodeLaneKeys("legacy")("ISO 19115:2003", "iso"), {
    dated: legacy.norm, undated: legacy.undated, all_parts: legacy.allparts,
  });
});
