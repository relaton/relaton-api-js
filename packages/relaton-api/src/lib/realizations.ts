// ISO 690 Work + Manifestations (realizations) model (relaton-api-js#241).
//
// Per ISO 690:2021 clause 3 (work vs manifestation) and clauses 8.11.2.2–8.11.2.3
// (jointly and dual-published standards):
//   - A jointly published standard (e.g. ISO/IEC 27001:2013, ISO/IEC DIR 1) is
//     ONE Work in documents_v2, owned by its primary publisher (the publisher
//     named first in the identifier: ISO/IEC -> iso, IEC/ISO -> iec, BS ISO/IEC -> bsi).
//   - Every publishing body's edition (distinct cover page, style, intro, store
//     URI, and publisher-qualified reference such as "ISO/IEC DIR 1 (IEC)") is a
//     distinct Manifestation stored losslessly in document_realizations(key, flavor).
import type { StorageV2Doc } from "./storage2.ts";

// Leading SDO token (uppercase) -> canonical Relaton flavor.
// Only prefixes that unambiguously name one primary publisher belong here.
const PRIMARY_PREFIX_FLAVOR: Record<string, string> = {
  ISO: "iso",
  IEC: "iec",
  IEEE: "ieee",
  BS: "bsi",
  BSI: "bsi",
  CEN: "cen",
  CENELEC: "cen",
  ITU: "itu",
  IETF: "ietf",
  RFC: "ietf",
  BCP: "ietf",
  STD: "ietf",
  FYI: "ietf",
  NIST: "nist",
  FIPS: "nist",
  W3C: "w3c",
  OGC: "ogc",
  JIS: "jis",
  WES: "jis",
  GB: "gb",
  "3GPP": "3gpp",
  ETSI: "etsi",
  BIPM: "bipm",
  JCGM: "jcgm",
  CIE: "cie",
  OIML: "oiml",
  IHO: "iho",
  ECMA: "ecma",
  OASIS: "oasis",
  CCSDS: "ccsds",
  CC: "calconnect",
  IANA: "iana",
  OMG: "omg",
  SAE: "sae",
  GOST: "gost",
  IALA: "iala",
  UN: "un",
  WMO: "wmo",
};

/**
 * The primary publisher flavor of a canonical work key per ISO 690:2021
 * clause 8.11.2.2 (the co-publisher named first in the identifier).
 * Returns null when no known SDO prefix leads the key.
 */
export function primaryPublisherFlavor(key: string): string | null {
  const match = key.trim().match(/^([A-Za-z0-9]+)(?=[\s/\-:]|$)/);
  if (!match) return null;
  return PRIMARY_PREFIX_FLAVOR[match[1]!.toUpperCase()] ?? null;
}

/**
 * True when `flavor` is publishing a secondary manifestation of a Work whose
 * primary publisher is another flavor (e.g. `iec` or `bsi` ingesting
 * `ISO/IEC 27001:2013`, whose primary publisher is `iso`).
 */
export function isSecondaryRealization(key: string, flavor: string): boolean {
  const primary = primaryPublisherFlavor(key);
  return primary !== null && primary !== flavor;
}

export interface RealizationSummary {
  flavor: string;
  key: string;
  docid: string | null;
  file: string;
  primary: boolean;
  href: string;
  indexed_at: string;
}

type RawRealization = {
  key: string;
  flavor: string;
  file: string;
  data: string;
  docid: string | null;
  indexed_at: string;
};

function toDoc(row: { key: string; flavor: string; file: string; data: string; indexed_at: string }): StorageV2Doc {
  return {
    key: row.key,
    flavor: row.flavor,
    file: row.file,
    data: JSON.parse(row.data) as Record<string, unknown>,
    indexedAt: row.indexed_at,
  };
}

/**
 * Fetch a specific publisher's realization of a Work, falling back to
 * documents_v2 for single-realization rows not yet in document_realizations.
 */
export async function getRealization(
  db: D1Database,
  key: string,
  flavor: string,
): Promise<StorageV2Doc | null> {
  try {
    const row = await db
      .prepare(
        "SELECT key, flavor, file, data, indexed_at FROM document_realizations WHERE key = ?1 AND flavor = ?2",
      )
      .bind(key, flavor)
      .first<RawRealization>();
    if (row) return toDoc(row);
  } catch {
    // Table may be absent in minimal pre-0018 test schemas.
  }
  const fallback = await db
    .prepare("SELECT key, flavor, file, data, indexed_at FROM documents_v2 WHERE key = ?1 AND flavor = ?2")
    .bind(key, flavor)
    .first<RawRealization>();
  return fallback ? toDoc(fallback) : null;
}

/**
 * Match a publisher-qualified printed reference (e.g. "ISO/IEC DIR 1 (IEC)")
 * directly to its specific realization in document_realizations.
 */
export async function getRealizationByDocid(
  db: D1Database,
  docid: string,
): Promise<StorageV2Doc | null> {
  try {
    const { results } = await db
      .prepare(
        "SELECT key, flavor, file, data, docid, indexed_at FROM document_realizations WHERE docid = ?1 LIMIT 2",
      )
      .bind(docid)
      .all<RawRealization>();
    // Only pin to a specific realization when the docid uniquely identifies one
    // manifestation (e.g. "ISO/IEC DIR 1 (IEC)"), not when multiple share the same docid.
    if (results && results.length === 1) return toDoc(results[0]!);
  } catch {
    // Table may be absent in minimal pre-0018 test schemas.
  }
  return null;
}

/**
 * List every publisher realization of a Work, primary realization first.
 */
export async function listRealizations(
  db: D1Database,
  key: string,
  primaryFlavor: string,
): Promise<RealizationSummary[]> {
  let rows: { key: string; flavor: string; file: string; docid: string | null; indexed_at: string }[] = [];
  try {
    const res = await db
      .prepare("SELECT key, flavor, file, docid, indexed_at FROM document_realizations WHERE key = ?1")
      .bind(key)
      .all<{ key: string; flavor: string; file: string; docid: string | null; indexed_at: string }>();
    rows = res.results ?? [];
  } catch {
    // Table may be absent in minimal pre-0018 test schemas.
  }

  if (!rows.some((r) => r.flavor === primaryFlavor)) {
    const base = await db
      .prepare(
        `SELECT d.key, d.flavor, d.file, s.docid, d.indexed_at
         FROM documents_v2 AS d LEFT JOIN documents_search AS s ON s.key = d.key
         WHERE d.key = ?1`,
      )
      .bind(key)
      .first<{ key: string; flavor: string; file: string; docid: string | null; indexed_at: string }>();
    if (base) rows = [base, ...rows];
  }

  const encoded = encodeURIComponent(key);
  return rows
    .map((r) => ({
      flavor: r.flavor,
      key: r.key,
      docid: r.docid ?? null,
      file: r.file,
      primary: r.flavor === primaryFlavor,
      href: `/v3/documents/${encoded}?flavor=${encodeURIComponent(r.flavor)}`,
      indexed_at: r.indexed_at,
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.flavor.localeCompare(b.flavor));
}

/**
 * Batch lookup of realization flavors for a set of Work keys (for /v3/resolve
 * and /v3/search). Returns only keys with >1 realization, primary first.
 */
export async function multiRealizationFlavorsByKey(
  db: D1Database,
  keys: { key: string; flavor: string }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!keys.length) return out;
  const primaryOf = new Map(keys.map((k) => [k.key, k.flavor]));
  const uniqueKeys = [...primaryOf.keys()];

  try {
    const grouped = new Map<string, Set<string>>();
    for (let i = 0; i < uniqueKeys.length; i += 80) {
      const chunk = uniqueKeys.slice(i, i + 80);
      const { results } = await db
        .prepare(
          `SELECT key, flavor FROM document_realizations WHERE key IN (${chunk.map(() => "?").join(", ")})`,
        )
        .bind(...chunk)
        .all<{ key: string; flavor: string }>();
      for (const r of results ?? []) {
        let set = grouped.get(r.key);
        if (!set) {
          set = new Set<string>();
          grouped.set(r.key, set);
        }
        set.add(r.flavor);
      }
    }
    for (const [k, set] of grouped) {
      const primary = primaryOf.get(k);
      if (primary) set.add(primary);
      if (set.size > 1) {
        out.set(
          k,
          [...set].sort((a, b) => (a === primary ? -1 : b === primary ? 1 : a.localeCompare(b))),
        );
      }
    }
  } catch {
    // Table may be absent in minimal pre-0018 test schemas.
  }
  return out;
}
