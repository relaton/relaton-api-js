import { normalizeCode, normKey } from "./norm_key.ts";

export { normalizeCode, normKey } from "./norm_key.ts";

// "ISO/IEC 31010" → "IEC31010" (primary publisher is the last segment)
export function lastPublisherKey(norm: string): string {
  return norm.replace(/^(?:[A-Z]{2,10}\/)+/, "");
}

const TRAILING_YEAR = /:(\d{4})(?=[^-]*$)/;
const PARENS_YEAR = /\((?:19|20)\d{2}\)$/;
const TRAILING_PART = /-\d+[A-Z]?$/;

export function undatedKey(norm: string): string {
  return norm.replace(TRAILING_YEAR, "").replace(PARENS_YEAR, "");
}

export function allPartsKey(norm: string): string {
  return undatedKey(norm).replace(TRAILING_PART, "");
}

import { undatedNorm } from "@pubid/pubid/dist/lane-keys.js";
import { parse, type Identifier } from "./index.ts";

export interface DerivedKeys {
  norm: string;
  undated: string;
  allparts: string;
  canonical: string;
}

const YEAR = /^(?:19|20)\d{2}$/;
const LEGACY_UNDATED = /:?(?:19|20)\d{2}(?=[^-]*$)/g;

function stripParsedDashYear(norm: string, year: string | undefined): string {
  if (!year || !YEAR.test(year)) return norm;
  return norm.replace(new RegExp(`-${year}(?![0-9:])`), "");
}

function undatedOf(norm: string, id: Identifier | null): string {
  return undatedNorm(stripParsedDashYear(norm, id?.year));
}

function legacyUndatedOf(norm: string): string {
  return norm.replace(LEGACY_UNDATED, "");
}

function keysWith(code: string, flavor: string | undefined, undatedRule: (norm: string, id: Identifier | null) => string): DerivedKeys {
  const id = parse(code, flavor);
  const canonical = id?.canonical ?? normalizeCode(code);
  const norm = normKey(canonical);
  const undated = undatedRule(norm, id);
  const part = id?.part;
  // Part stripping is structural: only a parsed part is stripped. The
  // regex fallback runs solely for codes pubid could not parse — a
  // trailing "-05" is a date day, not a part.
  const allparts = part
    ? undated.replace(new RegExp(`-${part}(?=[^-]*$)`), "")
    : id ? undated
    : allPartsKey(undated);
  return { norm, undated, allparts, canonical };
}

/**
 * The lookup keys of a code. `undated` strips a parsed dash-year and every
 * delimited year (`:2015`, `(2001)`, `(R2020)`), never the digits of a
 * document number. The rule is `undatedNorm` of `@pubid/pubid`, mirrored in
 * tools/gen_corpus.rb and pinned by the corpus tests.
 */
export function deriveKeys(code: string, flavor?: string): DerivedKeys {
  return keysWith(code, flavor, undatedOf);
}

/**
 * The keys that rows stored before the delimited-year rule carry: the
 * undated key drops every 19xx/20xx run, also inside a number
 * (`ISO19115` → `ISO5`). Read them until the stored keys are backfilled.
 */
export function deriveLegacyKeys(code: string, flavor?: string): DerivedKeys {
  return keysWith(code, flavor, legacyUndatedOf);
}
