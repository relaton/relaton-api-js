import { test } from "node:test";
import assert from "node:assert/strict";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import { nodeLaneKeys } from "../packages/relaton-api/src/pubid/node_lane_keys.ts";

const pubidKeys = nodeLaneKeys();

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
  ["bsi", "BS 2742:Addendum No. 1:1972", {
    dated: "BS2742:ADDENDUMNO.1:1972", undated: "BS2742:ADDENDUMNO.1:1972", all_parts: "BS2742:ADDENDUMNO.1:1972",
  }],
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
  ["bsi", "BS 6034:1981:Addendum No. 1:1986", {
    undated: "BS6034:ADDENDUMNO.1:1986", all_parts: "BS6034:ADDENDUMNO.1:1986",
  }],
  ["bsi", "BS 449-2:1969 Addendum No. 1:1975", {
    undated: "BS449-2ADDENDUMNO.1:1975", all_parts: "BS449ADDENDUMNO.1:1975",
  }],
  ["etsi", "ETSI ETS 300 092-1/A1/C1 ed.1 (1994-04)", {
    undated: "ETSIETS300092-1/A1/C1ED.1", all_parts: "ETSIETS300092/A1/C1",
  }],
  ["ieee", "IEEE Std 802.16e-2005 and IEEE Std 802.16-2004/Cor. 1-2005", {
    undated: "IEEESTD802.16EANDIEEESTD802.16/COR.1", all_parts: "IEEESTD802ANDIEEESTD802/COR.1",
  }],
  ["bsi", "BS 7671:2018+A2:2022", {
    undated: "BS7671+A2:2022",
  }],
  ["cen_cenelec", "EN 13250:2000/A1:2005", {
    undated: "EN13250/A1:2005",
  }],
  ["evs", "EVS 807:2016+A1+A2:2022", {
    undated: "EVS807+A1+A2:2022",
  }],
  ["astm", "ASTM A945/A945M-16(2021)", {
    undated: "ASTMA945/A945M(2021)",
  }],
  ["csa", "CAN/CSA-IEC 61000-4-14-01/A1:03 (R2022)", {
    undated: "CAN/CSA-IEC61000-4-14-01/AMD1", all_parts: "CAN/CSA-IEC61000/AMD1",
  }],
  ["cie", "CIE 232:2019/Cor1:2020", {
    undated: "CIE232-COR1",
  }],
  ["ashrae", "ASHRAE Standard 16-1983 (RA2009) Errata", {
    undated: "ASHRAESTANDARD16ERRATA",
  }],
  ["sae", "SAE J3016_202609", { dated: "SAEJ3016_202609", undated: "SAEJ3016", all_parts: "SAEJ3016" }],
  ["sae", "SAE JA1000/1_199903", { undated: "SAEJA1000/1", all_parts: "SAEJA1000" }],
  ["nema", "ANSI NEMA C119.5-2024", { dated: "ANSI/NEMAC119.5-2024", undated: "ANSI/NEMAC119.5" }],
  ["calconnect", "CC 18011:2018", { dated: "CC18011:2018", undated: "CC18011" }],
  ["astm", "ASTM D4175 - 20a", { dated: "ASTMD4175-20A", undated: "ASTMD4175" }],
  ["aami", "AAMI TIR30:2011", { dated: "AAMITIR30:2011", undated: "AAMITIR30" }],
  ["ul", "UL 62368-1:2020", { dated: "UL62368-1:2020", undated: "UL62368-1" }],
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
