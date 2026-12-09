import { describe, expect, it } from "vitest";
import { workerLaneKeys } from "../src/pubid/lanes";
import { searchRowOf } from "../src/lib/storage2";

const DOCIDS: [string, string][] = [
  ["iso", "ISO 19115-1:2014/Amd 1:2018"], ["iec", "IEC 60601-1-10:2013/AMD1:2016"], ["ietf", "RFC 8446"],
  ["itu", "ITU-T G.989.3 (05/2015)"], ["itu-r", "ITU-R BT.709-6 (06/2015)"], ["nist", "NIST SP 800-53r5"],
  ["ieee", "IEEE Std 802.3-2015"], ["3gpp", "3GPP TR 21.905:REL-10/10.0.0"], ["gost", "GOST R 1.0-2012"],
  ["jis", "JIS X 0208:1997"], ["eu", "Regulation (EU) 2016/679"], ["w3c", "W3C REC-xml-20081126"],
];

const PAGE = Array.from({ length: 300 }, (_, i) => DOCIDS[i % DOCIDS.length]!);

async function pageMilliseconds(): Promise<number> {
  const laneKeysFor = workerLaneKeys("pubid");
  const started = performance.now();
  for (const [flavor, docid] of PAGE) {
    await searchRowOf(docid, flavor, "data/x.yaml", { docidentifier: [{ content: docid, primary: true }] }, laneKeysFor);
  }
  return performance.now() - started;
}

describe("lane-key cost of one /admin/build-search page", { timeout: 120_000 }, () => {
  it("derives a 300-row mixed page well under the Worker CPU limit", async () => {
    const cold = await pageMilliseconds();
    const warm = await pageMilliseconds();
    console.log(`lane keys, 300 rows: cold ${cold.toFixed(0)} ms, warm ${warm.toFixed(0)} ms`);
    expect(warm).toBeLessThan(10_000);
  });
});
