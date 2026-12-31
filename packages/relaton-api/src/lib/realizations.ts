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
import { docBodyOf, parseDocBody } from "./doc_bodies.ts";
import type { PhaseTimings } from "./timing";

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
  // Publisher families the datasets resell under the publisher's own
  // designation (relaton-data-bsi#4): a reseller's row (BSI resells
  // "ASTM D5585 - 21", "AAMI TIR30:2011 (2016)", "EN 13306:2016") is a
  // secondary realization of the publisher's Work, so it never takes the
  // Work's ownership from the publisher's own dataset.
  ASTM: "astm",
  ASME: "asme",
  AAMI: "aami",
  API: "api",
  UL: "ul",
  ANSI: "ansi",
  CSA: "csa",
  EN: "cen",
  CLC: "cen",
  CWA: "cen",
  HD: "cen",
  CISPR: "iec",
  IWA: "iso",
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

// Flavours that publish one another's documents under the same publisher:
// a retired dataset (ids, rfcs, rfcsubseries) is the same publisher, not a
// different publisher's realization, and itu-r is ITU's radio sector.
const PUBLISHER_FAMILY: Record<string, string> = {
  ids: "ietf",
  rfcs: "ietf",
  rfcsubseries: "ietf",
  "itu-r": "itu",
};

function publisherFamily(flavor: string): string {
  return PUBLISHER_FAMILY[flavor] ?? flavor;
}

const LEADING_PUBLISHERS = /^((?:[A-Za-z0-9]+)(?:\/[A-Za-z0-9]+)*)\s/;

/**
 * The publisher flavours named in the leading co-published prefix of a key:
 * "ISO/IEC 27001:2022" -> ["iso", "iec"]; a single-publisher key -> the one
 * flavour its prefix names ([] when no prefix is known).
 */
export function copublisherFlavors(key: string): string[] {
  const match = key.trim().match(LEADING_PUBLISHERS);
  if (!match) return [];
  const flavors = match[1]!
    .split("/")
    .map((token) => PRIMARY_PREFIX_FLAVOR[token.toUpperCase()] ?? null)
    .filter((flavor): flavor is string => flavor !== null);
  return [...new Set(flavors)];
}

/**
 * True when `flavor`'s realization of `key` is a resale: the Work belongs to
 * another publisher (the primary publisher of the designation, ISO 690:2021
 * clause 8.11.2.2), and `flavor` is neither that publisher nor a co-publisher
 * named in the designation. BSI's resold ASTM rows are the working case: the
 * BSI purchase page for "ASTM D4175 - 23a" is a reseller realization of the
 * ASTM Work.
 */
export function isResellerRealization(key: string, flavor: string): boolean {
  const primary = primaryPublisherFlavor(key);
  if (primary === null) return false;
  const family = publisherFamily(flavor);
  if (family === publisherFamily(primary)) return false;
  return !copublisherFlavors(key).map(publisherFamily).includes(family);
}

const COPUB_PREFIX = /^(?:[A-Z]{2,6}\s+)?[A-Z0-9]+(?:\/[A-Z0-9]+)+\s+/;
const YEAR_SUFFIX = /:((?:19|20)\d{2}(?:-\d{2})?)$/;
const PUB_VARIANT_SUFFIX =
  /\s+(?:\+\s+)?(?:ISO|IEC|IEEE|BSI|CEN|CENELEC)(?:\s+SUP)?$|\s+\((?:ISO|IEC|IEEE|BSI|CEN|CENELEC)\)$/i;

export interface WorkBase {
  base: string;
  year: string | null;
  isVariant: boolean;
}

/**
 * Derive the root Work base and edition year of a co-published document key
 * (relaton-api-js#245), stripping publisher-variant / supplement qualifiers
 * ("ISO/IEC DIR 1 IEC SUP", "ISO/IEC DIR 1 + IEC SUP:2023", "ISO/IEC DIR 1 (IEC)")
 * so cross-dataset siblings group under one Work. Returns null for single-publisher keys.
 */
export function workBaseAndYear(key: string): WorkBase | null {
  const trimmed = key.trim();
  if (!COPUB_PREFIX.test(trimmed)) return null;
  const yearMatch = trimmed.match(YEAR_SUFFIX);
  const year = yearMatch ? yearMatch[1]! : null;
  const withoutYear = yearMatch ? trimmed.slice(0, -yearMatch[0].length).trim() : trimmed;
  const stripped = withoutYear.replace(PUB_VARIANT_SUFFIX, "").trim();
  if (!stripped || !COPUB_PREFIX.test(stripped)) return null;
  return { base: stripped, year, isVariant: stripped !== withoutYear };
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

/**
 * The data value of a primary realization row: documents_v2 holds the data
 * for the same key and flavor, so the row stores no second copy.
 */
export const PRIMARY_REALIZATION_DATA = "";

// A primary realization row stores the PRIMARY_REALIZATION_DATA marker:
// documents_v2 holds its data. A secondary row's body lives in the BUCKET
// under its digest (relaton-api-js#370): the row's own digest, or the
// documents_v2 digest for a row written before the column existed (a row
// that still carries an inline body resolves through that body instead).
const REALIZATION_SELECT = `SELECT r.key, r.flavor, r.file,
    CASE WHEN r.data = '${PRIMARY_REALIZATION_DATA}' THEN d.data ELSE r.data END AS data,
    COALESCE(r.digest, d.digest) AS digest, r.docid, r.indexed_at
  FROM document_realizations AS r
  LEFT JOIN documents_v2 AS d
    ON r.data = '${PRIMARY_REALIZATION_DATA}' AND d.key = r.key AND d.flavor = r.flavor`;

type RawRealization = {
  key: string;
  flavor: string;
  file: string;
  data: string | null;
  digest?: string | null;
  docid: string | null;
  indexed_at: string;
};

// The document a realization row names: the inline body when the row carries
// one, else the body the primary row's digest addresses in R2 (#320).
async function toDoc(
  bucket: R2Bucket,
  row: { key: string; flavor: string; file: string; data: string | null; digest?: string | null; indexed_at: string },
): Promise<StorageV2Doc | null> {
  const data = parseDocBody(await docBodyOf(bucket, row));
  if (!data) return null;
  return { key: row.key, flavor: row.flavor, file: row.file, data, indexedAt: row.indexed_at };
}

type SummaryRow = {
  key: string;
  flavor: string;
  file: string;
  docid: string | null;
  indexed_at: string;
};

async function siblingWorkSummaryRows(db: D1Database, key: string): Promise<SummaryRow[]> {
  const target = workBaseAndYear(key);
  if (!target) return [];
  try {
    const res = await db
      .prepare(
        `SELECT d.key, d.flavor, d.file, s.docid, d.indexed_at
         FROM documents_v2 AS d LEFT JOIN documents_search AS s ON s.key = d.key
         WHERE d.key >= ?1 AND d.key < ?2 ORDER BY d.key LIMIT 50`,
      )
      .bind(target.base, `${target.base};`)
      .all<SummaryRow>();
    return (res.results ?? []).filter((r) => {
      const parsed = workBaseAndYear(r.key);
      return parsed !== null && parsed.base === target.base && parsed.year === target.year;
    });
  } catch {
    return [];
  }
}

/**
 * Fetch a specific publisher's realization of a Work, falling back to
 * documents_v2 and cross-dataset root-document siblings (relaton-api-js#245,
 * e.g. ISO/IEC DIR 1?flavor=iec -> ISO/IEC DIR 1 IEC SUP).
 */
export async function getRealization(
  db: D1Database,
  key: string,
  flavor: string,
  bucket: R2Bucket,
): Promise<StorageV2Doc | null> {
  try {
    const row = await db
      .prepare(
        `${REALIZATION_SELECT} WHERE r.key = ?1 AND r.flavor = ?2`,
      )
      .bind(key, flavor)
      .first<RawRealization>();
    // An offloaded row carries the empty marker and its digest: toDoc
    // resolves the body, and answers null when the row holds none.
    if (row) {
      const doc = await toDoc(bucket, row);
      if (doc) return doc;
    }
  } catch {
    // Table may be absent in minimal pre-0018 test schemas.
  }
  const fallback = await db
    .prepare("SELECT key, flavor, file, data, digest, indexed_at FROM documents_v2 WHERE key = ?1 AND flavor = ?2")
    .bind(key, flavor)
    .first<RawRealization>();
  if (fallback) return await toDoc(bucket, fallback);

  const target = workBaseAndYear(key);
  if (!target) return null;
  try {
    const res = await db
      .prepare(
        `SELECT key, flavor, file, data, digest, indexed_at FROM documents_v2
         WHERE key >= ?1 AND key < ?2 AND flavor = ?3 ORDER BY key LIMIT 25`,
      )
      .bind(target.base, `${target.base};`, flavor)
      .all<RawRealization>();
    const matching = (res.results ?? [])
      .filter((r) => {
        const p = workBaseAndYear(r.key);
        return p !== null && p.base === target.base && p.year === target.year;
      })
      .sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));
    return matching[0] ? await toDoc(bucket, matching[0]) : null;
  } catch {
    return null;
  }
}

/**
 * Fast-path single-batch lookup for GET /v3/documents/{key}: fetches the
 * primary document and its exact document_realizations rows in one D1 round-trip.
 */
export async function getDocumentWithExactRealizations(
  db: D1Database,
  key: string,
  bucket: R2Bucket,
  timings?: PhaseTimings,
): Promise<{ doc: StorageV2Doc | null; exactRows: SummaryRow[] | null }> {
  try {
    const results = await db.batch([
      db.prepare("SELECT key, flavor, file, data, digest, indexed_at FROM documents_v2 WHERE key = ?1").bind(key),
      db.prepare("SELECT key, flavor, file, docid, indexed_at FROM document_realizations WHERE key = ?1").bind(key),
    ]);
    timings?.d1(results);
    const [docRes, realRes] = results;
    const raw = (docRes?.results?.[0] ?? null) as RawRealization | null;
    const exactRows = (realRes?.results ?? []) as SummaryRow[];
    return { doc: raw ? await toDoc(bucket, raw) : null, exactRows };
  } catch {
    const raw = await db
      .prepare("SELECT key, flavor, file, data, digest, indexed_at FROM documents_v2 WHERE key = ?1")
      .bind(key)
      .first<RawRealization>();
    return { doc: raw ? await toDoc(bucket, raw) : null, exactRows: null };
  }
}

/**
 * Match a publisher-qualified printed reference (e.g. "ISO/IEC DIR 1 (IEC)")
 * directly to its specific realization in document_realizations.
 */
export async function getRealizationByDocid(
  db: D1Database,
  docid: string,
  bucket: R2Bucket,
  timings?: PhaseTimings,
): Promise<StorageV2Doc | null> {
  try {
    const res = await db
      .prepare(
        `${REALIZATION_SELECT} WHERE r.docid = ?1 LIMIT 2`,
      )
      .bind(docid)
      .all<RawRealization>();
    timings?.d1(res);
    const results = res.results;
    // Only pin to a specific realization when the docid uniquely identifies one
    // manifestation (e.g. "ISO/IEC DIR 1 (IEC)"), not when multiple share the same docid.
    if (results?.length === 1) {
      const doc = await toDoc(bucket, results[0]!);
      if (doc) return doc;
    }
  } catch {
    // Table may be absent in minimal pre-0018 test schemas.
  }
  return null;
}

/**
 * List every publisher realization of a Work, primary realization first.
 * Merges exact-key rows from document_realizations with cross-dataset
 * root-document siblings (relaton-api-js#245, e.g. ISO/IEC DIR 1 + IEC's
 * ISO/IEC DIR 1 IEC SUP), preferring one canonical row per publisher flavor.
 */
export async function listRealizations(
  db: D1Database,
  key: string,
  primaryFlavor: string,
  prefetchedExactRows?: SummaryRow[] | null,
): Promise<RealizationSummary[]> {
  let rows: SummaryRow[] = [];
  if (prefetchedExactRows !== undefined && prefetchedExactRows !== null) {
    rows = [...prefetchedExactRows];
  } else {
    try {
      const res = await db
        .prepare("SELECT key, flavor, file, docid, indexed_at FROM document_realizations WHERE key = ?1")
        .bind(key)
        .all<SummaryRow>();
      rows = res.results ?? [];
    } catch {
      // Table may be absent in minimal pre-0018 test schemas.
    }
  }

  const siblings = await siblingWorkSummaryRows(db, key);
  const byFlavor = new Map<string, SummaryRow>();
  const rankRow = (r: SummaryRow): number => {
    if (r.key === key) return 0;
    const p = workBaseAndYear(r.key);
    return p && !p.isVariant ? 1 : 2;
  };
  const consider = (r: SummaryRow) => {
    const existing = byFlavor.get(r.flavor);
    if (!existing) {
      byFlavor.set(r.flavor, r);
      return;
    }
    const cmp = rankRow(r) - rankRow(existing) || r.key.length - existing.key.length || r.key.localeCompare(existing.key);
    if (cmp < 0) byFlavor.set(r.flavor, r);
  };
  for (const r of rows) consider(r);
  for (const r of siblings) consider(r);

  if (!byFlavor.has(primaryFlavor)) {
    const base = await db
      .prepare(
        `SELECT d.key, d.flavor, d.file, s.docid, d.indexed_at
         FROM documents_v2 AS d LEFT JOIN documents_search AS s ON s.key = d.key
         WHERE d.key = ?1`,
      )
      .bind(key)
      .first<SummaryRow>();
    if (base) byFlavor.set(base.flavor, base);
  }

  return [...byFlavor.values()]
    .map((r) => ({
      flavor: r.flavor,
      key: r.key,
      docid: r.docid ?? null,
      file: r.file,
      primary: r.flavor === primaryFlavor,
      href: `/v3/documents/${encodeURIComponent(r.key)}?flavor=${encodeURIComponent(r.flavor)}`,
      indexed_at: r.indexed_at,
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.flavor.localeCompare(b.flavor));
}

/**
 * Batch lookup of realization flavors for a set of Work keys (for /v3/resolve
 * and /v3/search). Returns only keys with >1 realization, primary first.
 * Includes cross-dataset root-document siblings for co-published works (#245).
 */
export async function multiRealizationFlavorsByKey(
  db: D1Database,
  keys: { key: string; flavor: string }[],
  timings?: PhaseTimings,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!keys.length) return out;
  const primaryOf = new Map(keys.map((k) => [k.key, k.flavor]));
  const uniqueKeys = [...primaryOf.keys()];

  const grouped = new Map<string, Set<string>>();
  const addFlavor = (k: string, fl: string) => {
    let set = grouped.get(k);
    if (!set) {
      set = new Set<string>();
      grouped.set(k, set);
    }
    set.add(fl);
  };

  try {
    const stmts: D1PreparedStatement[] = [];
    const exactChunks: number[] = [];
    for (let i = 0; i < uniqueKeys.length; i += 80) {
      const chunk = uniqueKeys.slice(i, i + 80);
      exactChunks.push(stmts.length);
      stmts.push(
        db
          .prepare(`SELECT key, flavor FROM document_realizations WHERE key IN (${chunk.map(() => "?").join(", ")})`)
          .bind(...chunk),
      );
    }
    const copubBases = new Map<string, { base: string; keys: { key: string; year: string | null }[] }>();
    for (const k of uniqueKeys) {
      const parsed = workBaseAndYear(k);
      if (!parsed) continue;
      let entry = copubBases.get(parsed.base);
      if (!entry) {
        entry = { base: parsed.base, keys: [] };
        copubBases.set(parsed.base, entry);
      }
      entry.keys.push({ key: k, year: parsed.year });
    }
    const siblingQueries: { idx: number; entry: { base: string; keys: { key: string; year: string | null }[] } }[] = [];
    for (const entry of copubBases.values()) {
      siblingQueries.push({ idx: stmts.length, entry });
      stmts.push(
        db
          .prepare("SELECT key, flavor FROM documents_v2 WHERE key >= ?1 AND key < ?2 ORDER BY key LIMIT 50")
          .bind(entry.base, `${entry.base};`),
      );
    }

    const batchRes = await db.batch<{ key: string; flavor: string }>(stmts);
    timings?.d1(batchRes);
    for (const idx of exactChunks) {
      for (const r of batchRes[idx]?.results ?? []) addFlavor(r.key, r.flavor);
    }
    for (const { idx, entry } of siblingQueries) {
      const sibRows = batchRes[idx]?.results ?? [];
      for (const r of sibRows) {
        const parsed = workBaseAndYear(r.key);
        if (!parsed || parsed.base !== entry.base) continue;
        for (const target of entry.keys) {
          if (target.year === parsed.year) addFlavor(target.key, r.flavor);
        }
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
