import { laneKeysFrom, laneKeysOf, type LaneKeys, type LaneKeySource } from "@pubid/pubid/dist/lane-keys.js";
import type { DerivedKeys } from "./keys.ts";

/**
 * The pubid flavors whose grammar the worker engine loads (`RESOLVE_FLAVORS`
 * of `engine.ts`). The write paths parse only these flavors, in the worker
 * and in the node CLI alike, so both write the same keys for a record.
 */
export const LANE_KEY_FLAVORS: readonly string[] = [
  "iso", "iec", "aami", "bsi", "bipm", "jis", "gost", "un", "amca", "csa", "evs", "isbn", "cen_cenelec", "oiml",
  "ietf", "itu", "jcgm", "ogc", "w3c", "oasis", "tgpp", "ecma", "iana", "cie", "calconnect", "gb", "easc", "iala",
  "iho", "plateau", "xsf", "api", "ashrae", "asme", "astm", "idf", "omg", "nist", "etsi", "ccsds", "ieee",
  "sae", "nema", "ul", "ansi",
];

const PUBID_FLAVOR_ALIASES: Readonly<Record<string, string>> = {
  "3gpp": "tgpp",
  "itu-r": "itu",
  rfcs: "ietf",
  rfcsubseries: "ietf",
};

/** The pubid flavor that parses the records of a relaton collection, or null. */
export function pubidFlavorOf(relatonFlavor: string): string | null {
  const flavor = PUBID_FLAVOR_ALIASES[relatonFlavor] ?? relatonFlavor;
  return LANE_KEY_FLAVORS.includes(flavor) ? flavor : null;
}

/** Parses a docid with one pubid flavor; null when the grammar does not read it. */
export type IdentifierParser = (docid: string, pubidFlavor: string) => Promise<LaneKeySource | null>;

/** The lane keys to store for the primary docid of a record of a relaton collection. */
export type LaneKeysFor = (docid: string, relatonFlavor: string) => Promise<LaneKeys>;

export function laneKeysOfDerived(keys: DerivedKeys): LaneKeys {
  return { dated: keys.norm, undated: keys.undated, all_parts: keys.allparts };
}

function parsedLaneKeys(parsed: LaneKeySource | null): LaneKeys | null {
  if (!parsed) return null;
  try {
    const keys = laneKeysOf(parsed);
    return keys.dated ? keys : null;
  } catch {
    return null;
  }
}

async function parseOrNull(parse: IdentifierParser, docid: string, pubidFlavor: string | null) {
  if (!pubidFlavor) return null;
  return parse(docid, pubidFlavor).catch(() => null);
}

/**
 * The lane-key derivation of the write paths (ingest, `/admin/build-search`,
 * the CLI bulk dump). A docid that the collection's
 * grammar reads gets `laneKeysOf(id)`; any other docid gets
 * `laneKeysFrom(docid, {})`, so the keys are never blank.
 */
export function laneKeysWriter(parse: IdentifierParser): LaneKeysFor {
  return async (docid, relatonFlavor) => {
    const parsed = await parseOrNull(parse, docid, pubidFlavorOf(relatonFlavor));
    return parsedLaneKeys(parsed) ?? laneKeysFrom(docid, {});
  };
}
