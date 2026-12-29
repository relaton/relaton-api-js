import { COMMON_TRIGRAMS } from "./common_trigrams.ts";

export const RARE_TRIGRAM_COUNT = 6;
const TRIGRAM_LENGTH = 3;

const commonness = new Map<string, number>();
for (let start = 0; start < COMMON_TRIGRAMS.length; start += TRIGRAM_LENGTH) {
  commonness.set(COMMON_TRIGRAMS.slice(start, start + TRIGRAM_LENGTH), COMMON_TRIGRAMS.length - start);
}

/**
 * The trigrams of an ASCII text that the corpus holds least, at most
 * `RARE_TRIGRAM_COUNT`. Two of them never start at adjacent characters:
 * neighbors come from one word and select almost the same records. The corpus
 * order comes from `COMMON_TRIGRAMS` (`tools/common_trigrams.mjs`). An old
 * list changes only the speed.
 */
export function rarestTrigrams(text: string): string[] {
  const lowerCased = text.toLowerCase();
  const trigramAt = (start: number) => lowerCased.slice(start, start + TRIGRAM_LENGTH);
  const commonnessAt = (start: number) => commonness.get(trigramAt(start)) ?? 0;
  const starts = Array.from({ length: Math.max(0, lowerCased.length - TRIGRAM_LENGTH + 1) }, (_, start) => start)
    .sort((a, b) => commonnessAt(a) - commonnessAt(b));

  const chosen = new Map<string, number>();
  for (const start of starts) {
    if (chosen.size === RARE_TRIGRAM_COUNT) break;
    const isAdjacent = [...chosen.values()].some((other) => Math.abs(other - start) < 2);
    if (!isAdjacent && !chosen.has(trigramAt(start))) chosen.set(trigramAt(start), start);
  }
  return [...chosen.keys()];
}
