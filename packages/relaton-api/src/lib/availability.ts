// Availability and access metadata (relaton-api-js#322).
//
// `availability` answers "is this standard free?" from the evidence the
// records themselves carry — never guessed: a record with no recorded
// evidence either way is `unknown`.
//
//   open       the publisher publishes its documents free of charge. The
//              IETF family (ietf; the retired rfcs, rfcsubseries and ids
//              datasets hold the same RFCs and Internet-Drafts): the
//              record's own `src` link is the RFC Editor's info page
//              (www.rfc-editor.org) or the IETF Datatracker
//              (datatracker.ietf.org), both of which serve the full text
//              free.
//   preview    the publisher records a free preview link — the `obp`
//              source entry: the ISO Online Browsing Platform (iso.org/obp)
//              at 80,293 of the 80,429 ISO records at the 2026-12-27
//              census.
//   commercial the publisher's recorded `src` link is its own store page:
//              the flavour sells its documents (IEC's webstore.iec.ch,
//              BSI's shop.bsigroup.com, ASTM's astm.org resolver, SAE's
//              saemobilus.sae.org, ASME, AAMI, IEEE, JIS, NEMA, CIE and
//              EVS catalogues, the CEN/CENELEC standards catalogue).
//   unknown    no recorded evidence either way (the default).
//
// The classification is per flavour so the document field, the facet
// (GET /v3/documents/facets) and the search filter (?availability=) agree
// by construction: the facet and the filter count documents_search rows by
// flavour alone, never reading record bodies. Evidence that does not cover
// a whole flavour does not raise its level (IEC carries a preview link on
// 17,720 of 60,696 records at that census, so IEC stays commercial).
//
// `access` is the list of places the record can be obtained from: the
// record's own normalised link (the publisher's page; a preview link when
// one is recorded) and the realizations of the same Work filed by another
// publisher — a co-publisher's edition, or an authorised reseller's page
// (BSI resells ASTM/SAE/ASME/API/AAMI/ISO/IEC/ANSI designations under
// their own keys; relaton-data-bsi#4).

import { getRealization, isResellerRealization, type RealizationSummary } from "./realizations.ts";
import { getDocument, type StorageV2Doc } from "./storage2.ts";

export type Availability = "open" | "preview" | "commercial" | "unknown";

export const AVAILABILITY_VALUES = ["open", "preview", "commercial", "unknown"] as const;

// The flavours whose own recorded source link evidences the level.
// `open`: the IETF family (RFC Editor/Datatracker) plus the free public
// publishers the owner confirmed on 2026-12-28: ETSI, 3GPP, W3C, EU, IANA.
const OPEN_FLAVORS = ["ietf", "rfcs", "rfcsubseries", "ids", "etsi", "3gpp", "w3c", "eu", "iana"] as const;
const PREVIEW_FLAVORS = ["iso"] as const;
const COMMERCIAL_FLAVORS = [
  "aami", "asme", "astm", "bsi", "cen", "cie", "evs", "iec", "ieee", "jis", "nema", "sae",
] as const;

const FLAVORS_BY_AVAILABILITY: Record<Availability, readonly string[]> = {
  open: OPEN_FLAVORS,
  preview: PREVIEW_FLAVORS,
  commercial: COMMERCIAL_FLAVORS,
  unknown: [],
};

const FLAVOR_AVAILABILITY = new Map<string, Availability>([
  ...OPEN_FLAVORS.map((flavor) => [flavor, "open"] as [string, Availability]),
  ...PREVIEW_FLAVORS.map((flavor) => [flavor, "preview"] as [string, Availability]),
  ...COMMERCIAL_FLAVORS.map((flavor) => [flavor, "commercial"] as [string, Availability]),
]);

const CLASSIFIED_FLAVORS = [...FLAVOR_AVAILABILITY.keys()];

/** The availability of a flavor's documents (the default is `unknown`). */
export function availabilityOf(flavor: string): Availability {
  return FLAVOR_AVAILABILITY.get(flavor) ?? "unknown";
}

/**
 * The SQL condition selecting the documents of one availability level, on a
 * flavor column: `unknown` is every flavour the classification does not name.
 */
export function availabilityWhere(
  availability: Availability,
  column = "flavor",
): { sql: string; bind: string[] } {
  const flavors = [...FLAVORS_BY_AVAILABILITY[availability]];
  if (availability === "unknown") {
    return {
      sql: `${column} NOT IN (${CLASSIFIED_FLAVORS.map(() => "?").join(", ")})`,
      bind: CLASSIFIED_FLAVORS,
    };
  }
  if (!flavors.length) return { sql: "0 = 1", bind: [] };
  return { sql: `${column} IN (${flavors.map(() => "?").join(", ")})`, bind: flavors };
}

function foldAvailability(rows: { value: string; count: number }[]): { value: Availability; count: number }[] {
  const counts = new Map<Availability, number>();
  for (const row of rows) {
    const level = availabilityOf(row.value);
    counts.set(level, (counts.get(level) ?? 0) + row.count);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/** The /v3/documents/facets shape: per-flavour counts → availability counts as `{value, n}`. */
export function availabilityFacet(rows: { value: string; n: number }[]): { value: Availability; n: number }[] {
  return foldAvailability(rows.map((row) => ({ value: row.value, count: row.n })))
    .map(({ value, count }) => ({ value, n: count }));
}

/** The /v3/search facet shape: per-flavour counts → availability counts as `{value, count}`. */
export function availabilityCounts(rows: { value: string; count: number }[]): { value: Availability; count: number }[] {
  return foldAvailability(rows);
}

// --- access links ---------------------------------------------------------

export type AccessRole = "publisher" | "reseller" | "preview";

export interface AccessLink {
  role: AccessRole;
  url: string;
  /** The flavour whose record carries the link. */
  flavor: string;
  /** The realization's key (the document /v3/documents/{key} serves, with ?flavor= for a secondary realization). */
  key: string;
}

export interface RecordLinks {
  /** The publisher's own page (the normalised `src` source URL). */
  publisher: string | null;
  /** A recorded free preview link (the `obp` source entry). */
  preview: string | null;
}

const PREVIEW_TYPES = new Set(["obp", "preview"]);
const SKIPPED_TYPES = new Set(["rss", "email"]);

function sourceText(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  for (const field of ["content", "value", "url", "href"]) {
    const value = record[field];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object") {
      const nested = sourceText(value);
      if (nested) return nested;
    }
  }
  return null;
}

/** The normalised absolute http(s) URL, or null when the value is not one. */
export function normaliseUrl(raw: string): string | null {
  const text = raw.trim();
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * The record's own links: the publisher's page (the `src` source entry,
 * else the first document link, else a DOI link) and the recorded preview
 * link (the `obp` entry) — both normalised.
 */
export function recordLinksOf(data: Record<string, unknown>): RecordLinks {
  const raw = data.source ?? data.link;
  const entries: unknown[] = Array.isArray(raw) ? raw : raw ? [raw] : [];
  let src: string | null = null;
  let document: string | null = null;
  let doi: string | null = null;
  let preview: string | null = null;
  for (const entry of entries) {
    const object = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const type = typeof object.type === "string" ? object.type.toLowerCase() : "";
    const text = sourceText(entry);
    const url = text === null ? null : normaliseUrl(text);
    if (!url) continue;
    if (PREVIEW_TYPES.has(type)) {
      preview ??= url;
      continue;
    }
    if (SKIPPED_TYPES.has(type)) continue;
    if (type === "doi") {
      doi ??= url;
      continue;
    }
    if (type === "src") {
      src ??= url;
      continue;
    }
    document ??= url;
  }
  return { publisher: src ?? document ?? doi, preview };
}

/**
 * Rows sharing the document's normalised designation in another flavour:
 * a resold designation is keyed by the printed form (BSI's "ASTM D4175 -
 * 23a" beside ASTM's "ASTM D4175-23A"), so the two agree on
 * documents_search.norm rather than the key.
 */
async function normSiblingRows(db: D1Database, doc: StorageV2Doc): Promise<{ key: string; flavor: string }[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT key, flavor FROM documents_search
         WHERE norm = (SELECT norm FROM documents_search WHERE key = ?1)
           AND flavor != ?2
         LIMIT 8`,
      )
      .bind(doc.key, doc.flavor)
      .all<{ key: string; flavor: string }>();
    return results ?? [];
  } catch {
    return [];
  }
}

/**
 * The access links of a document: its own normalised page (and recorded
 * preview link), then every other realization of the same Work — same-key
 * realizations from document_realizations (co-publishers and same-key
 * resales) and the resold rows sharing its normalised designation (BSI's
 * printed-designation rows).
 */
export async function accessLinksFor(
  db: D1Database,
  bucket: R2Bucket,
  doc: StorageV2Doc,
  realizations: RealizationSummary[],
): Promise<AccessLink[]> {
  const links: AccessLink[] = [];
  const seen = new Set<string>();
  const add = (role: AccessRole, url: string | null, flavor: string, key: string): void => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    links.push({ role, url, flavor, key });
  };

  const own = recordLinksOf(doc.data);
  add(isResellerRealization(doc.key, doc.flavor) ? "reseller" : "publisher", own.publisher, doc.flavor, doc.key);

  for (const realization of realizations) {
    if (realization.flavor === doc.flavor) continue;
    const other = await getRealization(db, realization.key, realization.flavor, bucket);
    if (!other) continue;
    const role: AccessRole = isResellerRealization(realization.key, realization.flavor) ? "reseller" : "publisher";
    add(role, recordLinksOf(other.data).publisher, realization.flavor, realization.key);
  }

  for (const sibling of await normSiblingRows(db, doc)) {
    const other = await getDocument(db, sibling.key, bucket);
    if (!other) continue;
    const role: AccessRole = isResellerRealization(sibling.key, sibling.flavor) ? "reseller" : "publisher";
    add(role, recordLinksOf(other.data).publisher, sibling.flavor, sibling.key);
  }

  add("preview", own.preview, doc.flavor, doc.key);
  return links;
}
