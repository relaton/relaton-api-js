// The dataset horizon of a 404 on `GET /v3/documents/{key}`
// (relaton-api-js#354).
//
// A 404 is an answer about the indexed dataset, not about the world: the key
// is absent from the dataset generation the flavor's `flavors_v2` row names.
// The response says which generation answered (`X-Relaton-Flavor`,
// `X-Relaton-Dataset-Last-Modified`, `X-Relaton-Dataset-Indexed-At`) and how
// much a client may trust the miss:
//
//   - `X-Relaton-Negative: authoritative` — the key is dated, and its whole
//     edition year predates the dataset's last modification
//     (`last_modified`). The dataset's holdings for that year are complete,
//     so a client may cache the miss without falling back to a live source.
//     The 404 is edge-cacheable for a short window.
//   - `X-Relaton-Negative: provisional` — an undated key, a key at or after
//     the horizon year, a key the grammar cannot date, or a flavor with no
//     dataset row. The dataset may simply not have ingested the document
//     yet; the miss is not cacheable as a negative, and a client falls back
//     to its own source as before.
//
// The horizon is the date of the flavor's last dataset commit
// (`flavors_v2.last_modified`), never `indexed_at`: re-indexing an old
// dataset says nothing about the source today.
import { editionYearOf, parseId } from "../pubid/engine.ts";
import type { PhaseTimings } from "./timing";

export interface NegativeHorizon {
  flavor: string;
  lastModified: string | null;
  indexedAt: string;
  authoritative: boolean;
}

// A short edge cache for an authoritative negative: long enough to absorb a
// reference corpus's repeated misses, short enough that a re-ingest of the
// flavor is never hidden for long.
export const AUTHORITATIVE_NEGATIVE_CACHE = "public, max-age=300";

// Whether a key's edition year is older than the dataset's horizon: the
// whole year is covered by the dataset's last modification. An undated key
// (null), a missing horizon, or a key in the horizon year itself is not
// authoritative — the dataset's crawl may lag the source by days.
export function isAuthoritativeYear(
  year: string | number | null,
  lastModified: string | null,
): boolean {
  if (year === null || year === undefined || !lastModified) return false;
  const yearNumber = Number(year);
  const horizonYear = Number(String(lastModified).slice(0, 4));
  return Number.isInteger(yearNumber) && Number.isInteger(horizonYear) && yearNumber < horizonYear;
}

// The dataset row for the key's flavor, with its parsed edition year.
// Returns null when the key names no known flavor/dataset — then the 404
// carries no horizon headers at all.
export async function datasetHorizon(
  db: D1Database,
  keyText: string,
  requestedFlavor: string | null,
  timings?: PhaseTimings,
): Promise<NegativeHorizon | null> {
  const parsed = await parseId(keyText, requestedFlavor ?? null);
  const flavor = requestedFlavor ?? (parsed.ok ? parsed.flavor : null);
  if (!flavor) return null;
  const res = await db.prepare(
    "SELECT last_modified, indexed_at FROM flavors_v2 WHERE flavor = ?1",
  ).bind(flavor).all<{ last_modified: string | null; indexed_at: string }>();
  timings?.d1(res);
  const row = res.results?.[0];
  if (!row) return null;
  const year = parsed.ok ? editionYearOf(parsed.id) : null;
  return {
    flavor,
    lastModified: row.last_modified ?? null,
    indexedAt: row.indexed_at,
    authoritative: isAuthoritativeYear(year, row.last_modified),
  };
}

// The 404 response headers for a horizon: absent when no dataset row
// answered, otherwise the generation and the verdict. Only an authoritative
// negative gets a `Cache-Control`.
export function horizonHeaders(horizon: NegativeHorizon | null): Record<string, string> {
  if (!horizon) return {};
  const headers: Record<string, string> = {
    "X-Relaton-Flavor": horizon.flavor,
    "X-Relaton-Dataset-Indexed-At": horizon.indexedAt,
    "X-Relaton-Negative": horizon.authoritative ? "authoritative" : "provisional",
  };
  if (horizon.lastModified) headers["X-Relaton-Dataset-Last-Modified"] = horizon.lastModified;
  if (horizon.authoritative) headers["Cache-Control"] = AUTHORITATIVE_NEGATIVE_CACHE;
  return headers;
}
