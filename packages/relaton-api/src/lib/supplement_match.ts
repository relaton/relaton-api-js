import { supplementUndatedNorm } from "@pubid/pubid/dist/lane-keys.js";
import { parseId, type ParseResult } from "../pubid/engine.ts";
import { pubidFlavorOf } from "../pubid/stored_lane_keys.ts";
import type { SearchRowV2 } from "./storage2.ts";

const MAX_SUPPLEMENT_CANDIDATES = 200;
const SUPPLEMENT_FLAVORS: ReadonlySet<string> = new Set(["bsi", "cen_cenelec", "evs"]);
const BASE_NUMBER_END = /\d[+/]/;

/** The undated key of a bsi, cen_cenelec or evs supplement with its supplement years removed; null for any other identifier. */
export function supplementKeyOf(parsed: ParseResult): string | null {
  if (!parsed.ok) return null;
  try {
    return supplementUndatedNorm(parsed.id) ?? null;
  } catch {
    return null;
  }
}

export async function storedSupplementKeyOf(docid: string, flavor: string): Promise<string | null> {
  const pubidFlavor = pubidFlavorOf(flavor);
  if (!pubidFlavor || !SUPPLEMENT_FLAVORS.has(pubidFlavor)) return null;
  return supplementKeyOf(await parseId(docid, pubidFlavor));
}

function undatedRangeOf(supplementKey: string): [string, string] {
  const end = BASE_NUMBER_END.exec(supplementKey);
  const prefix = end ? supplementKey.slice(0, end.index + 2) : supplementKey;
  const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return [prefix, upper];
}

/**
 * The rows whose own supplement key is `supplementKey`, newest first. The
 * `idx_ds_undated` range only bounds the scan to the supplements of the same
 * base document; the key of each candidate decides the match, so a
 * corrigendum or another amendment number never matches.
 */
export async function supplementRows(db: D1Database, supplementKey: string): Promise<SearchRowV2[]> {
  const [lower, upper] = undatedRangeOf(supplementKey);
  const { results } = await db.prepare(
    `SELECT * FROM documents_search WHERE undated_norm >= ?1 AND undated_norm < ?2
     ORDER BY year DESC, key ASC LIMIT ?3`,
  ).bind(lower, upper, MAX_SUPPLEMENT_CANDIDATES).all<SearchRowV2>();
  const candidates = results ?? [];
  const keys = await Promise.all(candidates.map((row) => storedSupplementKeyOf(row.docid ?? row.key, row.flavor)));
  return candidates.filter((_, i) => keys[i] === supplementKey);
}
