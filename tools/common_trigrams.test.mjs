import { test } from "node:test";
import assert from "node:assert/strict";
import { countTrigrams, mostCommonTrigrams, trigramModule } from "./common_trigrams.mjs";

test("a trigram counts once for each text, in lower case", () => {
  const counts = countTrigrams(["ABCabc", "abc"]);
  assert.equal(counts.get("abc"), 2);
  assert.equal(counts.has("ABC"), false);
});

test("a trigram with a character outside printable ASCII is not counted", () => {
  assert.deepEqual([...countTrigrams(["aéb", "ГОСТ"]).keys()], []);
});

test("the most common trigrams come first, and equal counts are in text order", () => {
  assert.deepEqual(mostCommonTrigrams(new Map([["xyz", 1], ["bbb", 5], ["aaa", 5]]), 2), ["aaa", "bbb"]);
});

test("the module holds the trigrams in one escaped string", () => {
  assert.equal(trigramModule(['a"b', "cde"]), 'export const COMMON_TRIGRAMS =\n  "a\\"bcde";\n');
});
