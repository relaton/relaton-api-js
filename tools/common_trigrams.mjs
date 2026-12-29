#!/usr/bin/env node
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const TRIGRAM_LIMIT = 3000;

export function countTrigrams(texts, counts = new Map()) {
  for (const text of texts) {
    const lowerCased = text.toLowerCase();
    const trigrams = new Set();
    for (let start = 0; start + 3 <= lowerCased.length; start++) trigrams.add(lowerCased.slice(start, start + 3));
    for (const trigram of trigrams) {
      if (/^[\x20-\x7e]{3}$/.test(trigram)) counts.set(trigram, (counts.get(trigram) ?? 0) + 1);
    }
  }
  return counts;
}

export function mostCommonTrigrams(counts, limit = TRIGRAM_LIMIT) {
  return [...counts]
    .sort(([a, countOfA], [b, countOfB]) => countOfB - countOfA || (a < b ? -1 : 1))
    .slice(0, limit)
    .map(([trigram]) => trigram);
}

export function trigramModule(trigrams) {
  return `export const COMMON_TRIGRAMS =\n  ${JSON.stringify(trigrams.join(""))};\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const counts = new Map();
  for await (const text of createInterface({ input: process.stdin, crlfDelay: Infinity })) countTrigrams([text], counts);
  process.stdout.write(trigramModule(mostCommonTrigrams(counts)));
}
