import { describe, expect, it } from "vitest";
import corpus from "../../pubid-ts/test/corpus.json";
import { lanesFor, workerLaneKeys } from "../src/pubid/lanes";

interface CorpusEntry {
  flavor: string;
  input: string;
  parseable: boolean;
}

const storedKeysOf = workerLaneKeys();

async function laneMissesOf(entry: CorpusEntry): Promise<string[]> {
  const stored = await storedKeysOf(entry.input, entry.flavor);
  const probe = await lanesFor(entry.input, entry.flavor);
  const lanes: [string, string, string[]][] = [
    ["dated", stored.dated, probe.dated],
    ["undated", stored.undated, probe.undated],
    ["all_parts", stored.all_parts, probe.allParts],
  ];
  return lanes
    .filter(([, key, probed]) => key !== "" && !probed.includes(key))
    .map(([lane, key]) => `${entry.flavor} ${JSON.stringify(entry.input)} ${lane} ${key}`);
}

describe("the lane probe of a docid finds its stored keys (corpus)", { timeout: 120_000 }, () => {
  it("probes the stored dated, undated and all-parts keys of each parseable corpus entry", async () => {
    const entries = (corpus as CorpusEntry[]).filter((entry) => entry.parseable);
    const misses = (await Promise.all(entries.map(laneMissesOf))).flat();
    expect(misses).toEqual([]);
  });
});
