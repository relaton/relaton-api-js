// Storage v2 (TODO.api/02): the document unit is the model's JSON, read
// losslessly from documents_v2; the projection tables are mechanical views
// of that JSON and nothing here derives lookup keys — doc_keys carries the
// dataset-provided tokens verbatim.

// Deep paths: extension-free at the module level keeps plain node (CLI,
// harness) able to load the derivation, while the worker bundle resolves
// the same files.
import { normKey as normKeyOf } from "../pubid/keys.ts";
import type { LaneKeys } from "@pubid/pubid/dist/lane-keys.js";
import type { LaneKeysFor } from "../pubid/stored_lane_keys.ts";
import type { PhaseTimings } from "./timing";
import { docBodyOf, parseDocBody } from "./doc_bodies.ts";

export interface StorageV2Doc {
  key: string;
  flavor: string;
  file: string;
  data: Record<string, unknown>;
  indexedAt: string;
}

interface TitleEntry {
  content?: string | { content?: string };
  type?: string;
  language?: string[] | string;
}

interface DocidentifierEntry {
  content?: string;
  type?: string;
  primary?: boolean;
}

interface DateEntry {
  type?: string;
  at?: string;
  on?: string;
  from?: string;
  to?: string;
}

interface ContributorEntry {
  organization?: { name?: string; abbreviation?: string };
  person?: { name?: { completename?: string } };
  role?: { type?: string }[] | string[];
}

interface RelationEntry {
  type?: string;
  bibitem?: { docidentifier?: { content?: string }[]; id?: string };
}

interface ClassificationEntry {
  type?: string;
  value?: string;
}

function arrayify<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

// Datasets carry nested-content shapes (`content: { content: ... }`) and
// plain strings interchangeably; every projection column is TEXT, so each
// extractor reads through to the scalar and answers null for anything
// else. The lossless JSON stays authoritative in documents_v2.
export function scalarText(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (typeof entry === "number" || typeof entry === "boolean") return String(entry);
  if (Array.isArray(entry)) return entry.length ? scalarText(entry[0]) : null;
  if (entry && typeof entry === "object") {
    const content = (entry as { content?: unknown }).content;
    if (content !== undefined) return scalarText(content);
    const value = (entry as { value?: unknown }).value;
    if (value !== undefined && value !== null) {
      const text = scalarText(value);
      if (text !== null) return text;
    }
    // Role entries carry their value under `type` ({ type: "publisher" }).
    const type = (entry as { type?: unknown }).type;
    if (type !== undefined && type !== null) {
      const text = scalarText(type);
      if (text !== null) return text;
    }
    // v1.2-era datasets name identifier content `id` ({ id: "IANA x" }).
    const id = (entry as { id?: unknown }).id;
    if (id !== undefined && id !== null) {
      const text = scalarText(id);
      if (text !== null) return text;
    }
  }
  return null;
}

function titleText(t: TitleEntry): string {
  if (typeof t.content === "string") return t.content;
  if (typeof t.content === "object" && t.content !== null && typeof t.content.content === "string") {
    return t.content.content;
  }
  return "";
}

export function projectTitles(data: Record<string, unknown>): { lang: string | null; type: string | null; text: string }[] {
  const raw = data.title;
  const entries: TitleEntry[] = typeof raw === "string" ? [{ content: raw }] : arrayify(raw as TitleEntry | TitleEntry[]);
  return entries
    .map((t) => ({
      // The model defaults an absent title type to main — old datasets
      // (v1.2-era) carry `format` instead of `type` and no type at all.
      lang: scalarText(arrayify(t.language)[0]),
      type: scalarText(t.type) ?? "main",
      text: titleText(t),
    }))
    .filter((t): t is { lang: string | null; type: string; text: string } => t.text !== "");
}

const OTHER_TITLES_SEPARATOR = "\n";

/**
 * The titles of a document that its shown title does not hold, one on each
 * line, or an empty text. A title that is a part of a kept title is left out, because
 * a substring search finds it there. The order of the input has no effect.
 */
export function otherTitlesOf(titles: { text: string }[], shownTitle: string | null): string {
  const texts = titles
    .map((title) => title.text.replace(/\s+/g, " ").trim())
    .sort((a, b) => b.length - a.length || (a < b ? -1 : Number(a > b)));
  const searchable = [(shownTitle ?? "").replace(/\s+/g, " ").trim()];
  for (const text of texts) {
    if (!searchable.some((kept) => kept.includes(text))) searchable.push(text);
  }
  return searchable.slice(1).join(OTHER_TITLES_SEPARATOR);
}

// v1.5 names the field `docidentifier` with `content`; v1.2-era datasets
// name it `docid` with `id` — both are the same projection.
export function projectIdentifiers(data: Record<string, unknown>): { raw: string; type: string | null; isPrimary: number }[] {
  const raw = (data.docidentifier ?? data.docid) as DocidentifierEntry | DocidentifierEntry[] | undefined;
  return arrayify(raw)
    .map((d) => ({ raw: scalarText((d as { content?: unknown }).content ?? (d as { id?: unknown }).id), type: scalarText(d.type), isPrimary: d.primary === true ? 1 : 0 }))
    .filter((d): d is { raw: string; type: string | null; isPrimary: number } => d.raw !== null);
}

export function projectDates(data: Record<string, unknown>): { type: string | null; onDate: string | null }[] {
  return arrayify(data.date as DateEntry | DateEntry[])
    .map((d) => ({
      type: scalarText(d.type),
      onDate: scalarText(d.at) ?? scalarText(d.on) ?? scalarText(d.from) ?? scalarText(d.to)
        ?? scalarText((d as { value?: unknown }).value),
    }));
}

export function projectContributors(data: Record<string, unknown>): { role: string | null; name: string | null; orgAbbrev: string | null }[] {
  return arrayify(data.contributor as ContributorEntry | ContributorEntry[])
    .map((c) => {
      const roles = arrayify(c.role as unknown as ({ type?: string } | string)[]);
      const first = roles[0];
      return {
        role: scalarText(first),
        name: scalarText(c.organization?.name) ?? scalarText(c.person?.name?.completename),
        orgAbbrev: scalarText(c.organization?.abbreviation),
      };
    });
}

export function projectRelations(data: Record<string, unknown>): { type: string | null; target: string | null }[] {
  return arrayify(data.relation as RelationEntry | RelationEntry[])
    .map((r) => ({
      type: scalarText(r.type),
      target: scalarText(r.bibitem?.docidentifier?.[0]?.content) ?? scalarText((r.bibitem as { id?: unknown } | undefined)?.id),
    }));
}

export function projectClassifications(data: Record<string, unknown>): { type: string | null; value: string }[] {
  return arrayify(data.classification as ClassificationEntry | ClassificationEntry[])
    .map((c) => ({ type: scalarText(c.type), value: scalarText(c.value) }))
    .filter((c): c is { type: string | null; value: string } => c.value !== null);
}

// A documents_v2 key row plus whatever body state it carries: the inline
// body (empty once offloaded to R2), or the digest that addresses it in R2.
export interface DocRow {
  key: string;
  flavor: string;
  file: string;
  data: string | null;
  digest: string | null;
  indexed_at: string;
}

// The document a row names: the body from `data` when inline, else the R2
// object the row's digest addresses (#320), parsed into the stored model JSON.
export async function docOf(bucket: R2Bucket | undefined, row: DocRow | null | undefined): Promise<StorageV2Doc | null> {
  if (!row) return null;
  const data = parseDocBody(await docBodyOf(bucket, row));
  if (!data) return null;
  return { key: row.key, flavor: row.flavor, file: row.file, data, indexedAt: row.indexed_at };
}

const DOC_COLUMNS = "key, flavor, file, data, digest, indexed_at";

export async function getDocument(
  db: D1Database,
  key: string,
  bucket: R2Bucket,
  timings?: PhaseTimings,
): Promise<StorageV2Doc | null> {
  const stored = await db
    .prepare(`SELECT ${DOC_COLUMNS} FROM documents_v2 WHERE key = ?1`)
    .bind(key)
    .all<DocRow>();
  timings?.d1(stored);
  return docOf(bucket, stored.results?.[0]);
}

export async function getDocumentByLookupKey(db: D1Database, key: string, bucket: R2Bucket): Promise<StorageV2Doc | null> {
  const doc = await db
    .prepare(
      `SELECT d.key, d.flavor, d.file, d.data, d.digest, d.indexed_at
       FROM documents_v2 AS d JOIN doc_keys AS k ON k.document = d.key
       WHERE k.key = ?1 ORDER BY d.key LIMIT 1`,
    )
    .bind(key)
    .first<DocRow>();
  return docOf(bucket, doc);
}

// Exact primary-docidentifier match: datasets whose doc_keys carry only
// the undated canonical token still resolve their dated printed form
// (ISO 19115-1:2014 names a record keyed ISO 19115-1).
export async function getDocumentByDocid(db: D1Database, docid: string, bucket: R2Bucket): Promise<StorageV2Doc | null> {
  const doc = await db
    .prepare(
      `SELECT d.key, d.flavor, d.file, d.data, d.digest, d.indexed_at
       FROM documents_v2 AS d JOIN identifiers AS i ON i.document = d.key
       WHERE i.raw = ?1 ORDER BY i.is_primary DESC, d.key DESC LIMIT 1`,
    )
    .bind(docid)
    .first<DocRow>();
  return docOf(bucket, doc);
}

export interface SearchFilters {
  cursor?: string | null;
  flavor?: string | null;
  year?: number | null;
  doctype?: string | null;
  status?: string | null;
  title?: string | null;
  contributor?: string | null;
  relationType?: string | null;
  relationTarget?: string | null;
}

export interface SearchRow {
  key: string;
  flavor: string;
  file: string;
  docid?: string | null;
  title?: string | null;
}

const ALIASED_DOC_COLUMNS = "d.key, d.flavor, d.file, d.data, d.digest, d.indexed_at";
const ALIASED_KEY_COLUMNS = "d.key, d.flavor";

// On miss, run all fallback lookups in a single D1 batch instead of 4-8
// sequential round-trips (relaton-api-js#214).
function fallbackLookups(
  db: D1Database,
  columns: string,
  keyText: string,
  norm: string,
  slugRender: string | null,
): D1PreparedStatement[] {
  const byKey = (key: string) =>
    db.prepare(`SELECT ${columns} FROM documents_v2 AS d WHERE d.key = ?1`).bind(key);
  const byLookupKey = (lookupKey: string) => [...new Set([lookupKey, lookupKey.replace(/-/g, "")])].map((form) =>
    db.prepare(
      `SELECT ${columns}
       FROM documents_v2 AS d JOIN doc_keys AS k ON k.document = d.key
       WHERE k.key = ?1 ORDER BY d.key LIMIT 1`,
    ).bind(form));
  const byIdentifier = (identifier: string) =>
    db.prepare(
      `SELECT ${columns}
       FROM documents_v2 AS d JOIN identifiers AS i ON i.document = d.key
       WHERE i.raw = ?1 ORDER BY i.is_primary DESC, d.key DESC LIMIT 1`,
    ).bind(identifier);

  const lookups = [...byLookupKey(norm), byIdentifier(keyText)];
  if (slugRender) lookups.push(byKey(slugRender), ...byLookupKey(normKeyOf(slugRender)), byIdentifier(slugRender));
  return lookups;
}

export async function resolveDocumentByKey(
  db: D1Database,
  keyText: string,
  norm: string,
  slugRender: string | null,
  bucket: R2Bucket,
  timings?: PhaseTimings,
): Promise<StorageV2Doc | null> {
  // Fast PK lookup first (95%+ hit rate on canonical keys).
  const direct = await getDocument(db, keyText, bucket, timings);
  if (direct) return direct;
  return resolveDocumentByKeyFallback(db, keyText, norm, slugRender, bucket, timings);
}

/**
 * The fallback half of `resolveDocumentByKey`, for a caller that already knows
 * `keyText` is not a record key (relaton-api-js#394): the normalised lookup
 * keys (doc_keys), the record's identifiers and the pubid slug form, in one
 * D1 batch.
 */
export async function resolveDocumentByKeyFallback(
  db: D1Database,
  keyText: string,
  norm: string,
  slugRender: string | null,
  bucket: R2Bucket,
  timings?: PhaseTimings,
): Promise<StorageV2Doc | null> {
  const results = await db.batch<DocRow>(fallbackLookups(db, ALIASED_DOC_COLUMNS, keyText, norm, slugRender));
  timings?.d1(results);
  for (const res of results) {
    const doc = await docOf(bucket, res.results?.[0]);
    if (doc) return doc;
  }
  return null;
}

/**
 * The key and flavor of the record that `resolveDocumentByKey` finds, without
 * the read of its body. A record with a missing body still resolves.
 */
export async function resolveDocumentKey(
  db: D1Database,
  keyText: string,
  norm: string,
  timings?: PhaseTimings,
): Promise<Pick<DocRow, "key" | "flavor"> | null> {
  const direct = await db.prepare("SELECT key, flavor FROM documents_v2 WHERE key = ?1")
    .bind(keyText).all<Pick<DocRow, "key" | "flavor">>();
  timings?.d1(direct);
  return direct.results?.[0] ?? resolveFallbackDocumentKey(db, keyText, norm, timings);
}

/** The fallback half of `resolveDocumentKey`, for a caller that already knows that `keyText` is not a record key. */
export async function resolveFallbackDocumentKey(
  db: D1Database,
  keyText: string,
  norm: string,
  timings?: PhaseTimings,
): Promise<Pick<DocRow, "key" | "flavor"> | null> {
  const matches = await db.batch<Pick<DocRow, "key" | "flavor">>(
    fallbackLookups(db, ALIASED_KEY_COLUMNS, keyText, norm, null),
  );
  timings?.d1(matches);
  return matches.find((match) => match.results?.[0])?.results[0] ?? null;
}

export async function searchCollectionPages(
  db: D1Database,
  opts: { cursor?: string | null; flavor?: string | null; year?: number | null; doctype?: string | null; status?: string | null; limit: number },
  timings?: PhaseTimings,
): Promise<SearchRow[]> {
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  if (opts.cursor) conditions.push(`key > ${bind(opts.cursor)}`);
  if (opts.flavor) conditions.push(`flavor = ${bind(opts.flavor)}`);
  if (opts.year) conditions.push(`year = ${bind(opts.year)}`);
  if (opts.doctype) conditions.push(`doctype = ${bind(opts.doctype)}`);
  if (opts.status) conditions.push(`status = ${bind(opts.status)}`);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const page = await db
    .prepare(`SELECT key, flavor, file, docid, title FROM documents_search ${where} ORDER BY key LIMIT ${bind(opts.limit + 1)}`)
    .bind(...binds)
    .all<SearchRow>();
  timings?.d1(page);
  return page.results ?? [];
}

export async function listFlavorKeys(
  db: D1Database,
  opts: { flavor: string; cursor: string | null; limit: number },
): Promise<{ keys: string[]; total: number } | null> {
  const cursor = opts.cursor ?? "";
  let pageRes: D1Result<unknown> | undefined;
  let flavorRes: D1Result<unknown> | undefined;
  try {
    [pageRes, flavorRes] = await db.batch([
      db.prepare(
        `SELECT key FROM (
           SELECT key FROM documents_v2 WHERE flavor = ?1 AND key > ?2
           UNION
           SELECT key FROM document_realizations WHERE flavor = ?1 AND key > ?2
         ) ORDER BY key LIMIT ?3`,
      ).bind(opts.flavor, cursor, opts.limit + 1),
      db.prepare("SELECT doc_count FROM flavors_v2 WHERE flavor = ?1").bind(opts.flavor),
    ]);
  } catch {
    [pageRes, flavorRes] = await db.batch([
      db.prepare("SELECT key FROM documents_v2 WHERE flavor = ?1 AND key > ?2 ORDER BY key LIMIT ?3")
        .bind(opts.flavor, cursor, opts.limit + 1),
      db.prepare("SELECT doc_count FROM flavors_v2 WHERE flavor = ?1").bind(opts.flavor),
    ]);
  }
  const row = (flavorRes!.results ?? [])[0] as { doc_count: number } | undefined;
  if (!row) return null;
  return { keys: ((pageRes!.results ?? []) as { key: string }[]).map((r) => r.key), total: row.doc_count };
}

export async function searchDocumentPages(
  db: D1Database,
  opts: SearchFilters & { limit: number },
): Promise<SearchRow[]> {
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;

  if (opts.cursor) conditions.push(`s.key > ${bind(opts.cursor)}`);
  if (opts.flavor) conditions.push(`s.flavor = ${bind(opts.flavor)}`);
  if (opts.year) conditions.push(`s.year = ${bind(opts.year)}`);
  if (opts.doctype) conditions.push(`s.doctype = ${bind(opts.doctype)}`);
  if (opts.status) conditions.push(`s.status = ${bind(opts.status)}`);
  if (opts.title) {
    const pattern = bind(`%${opts.title}%`);
    conditions.push(`(s.title LIKE ${pattern} OR s.other_titles LIKE ${pattern})`);
  }
  if (opts.contributor) {
    conditions.push(
      `EXISTS (SELECT 1 FROM contributors c WHERE c.document = s.key AND (c.name LIKE ${bind(`%${opts.contributor}%`)} OR c.org_abbrev = ${bind(opts.contributor)}))`,
    );
  }
  if (opts.relationType || opts.relationTarget) {
    conditions.push(
      `EXISTS (SELECT 1 FROM relations r WHERE r.document = s.key
         AND (${opts.relationType ? `r.type = ${bind(opts.relationType)}` : "1"}
         AND ${opts.relationTarget ? `r.target LIKE ${bind(`%${opts.relationTarget}%`)}` : "1"}))`,
    );
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { results } = await db
    .prepare(`SELECT s.key, s.flavor, s.file FROM documents_search s ${where} ORDER BY s.key LIMIT ${bind(opts.limit + 1)}`)
    .bind(...binds)
    .all<SearchRow>();
  return results ?? [];
}

// The documents_search row for one document (migration 0009): the
// query-side projection derived mechanically from `data` — the same
// row the ingest upserts and the backfill walk rebuilds, so both paths
// cannot drift.
export interface SearchRowV2 {
  key: string;
  flavor: string;
  file: string;
  docid: string | null;
  title: string | null;
  other_titles: string;
  year: number | null;
  doctype: string | null;
  status: string | null;
  abstract: string | null;
  norm: string;
  undated_norm: string;
  allparts_norm: string;
  publisher: string | null;
  number: string | null;
  part: string | null;
  edition: string | null;
}

export const SEARCH_ROW_COLUMNS = [
  "key", "flavor", "file", "docid", "title", "other_titles", "year", "doctype", "status", "abstract",
  "norm", "undated_norm", "allparts_norm", "publisher", "number", "part", "edition",
] as const satisfies readonly (keyof SearchRowV2)[];

export function searchRowValues(row: SearchRowV2): (string | number | null)[] {
  return SEARCH_ROW_COLUMNS.map((column) => row[column]);
}

export function primaryDocidOf(data: Record<string, unknown>): string | null {
  const ids = projectIdentifiers(data);
  return (ids.find((i) => i.isPrimary === 1) ?? ids[0])?.raw ?? null;
}

/**
 * The document type (relaton-api-js#368): the live records carry it in
 * `ext.doctype.content` (`international-standard`, `rfc`,
 * `basic-publication`, …); a top-level `doctype` is the older dialect's place.
 */
export function doctypeOf(data: Record<string, unknown>): string | null {
  const ext = data.ext;
  const extDoctype = ext !== null && typeof ext === "object" && !Array.isArray(ext)
    ? scalarText((ext as { doctype?: unknown }).doctype)
    : null;
  return extDoctype ?? scalarText(data.doctype);
}

export function deriveSearchRow(
  key: string,
  flavor: string,
  file: string,
  data: Record<string, unknown>,
  laneKeys: LaneKeys,
): SearchRowV2 {
  const titles = projectTitles(data);
  const main = titles.find((t) => t.type === "main" && (t.lang === "en" || t.lang === null))
    ?? titles.find((t) => t.type === "main")
    ?? titles[0];
  const docid = primaryDocidOf(data);
  const dates = projectDates(data);
  const published = dates.find((d) => d.type === "published" && d.onDate) ?? dates.find((d) => d.onDate);
  const year = published?.onDate?.match(/^(\d{4})/)?.[1];
  const status = scalarText((data.status as { stage?: unknown } | undefined)?.stage);
  const abstract = scalarText(data.abstract)?.replace(/\s+/g, " ").trim().slice(0, 4000) || null;

  // Pubid components (publisher/number/part) are filled by the engine
  // backfill — tools/set_components.mjs runs the @pubid/pubid grammar,
  // which needs a real filesystem and cannot load in the worker. The
  // projection only writes what it derives from `data` itself.
  return {
    key,
    flavor,
    file,
    docid,
    title: main?.text ?? null,
    other_titles: otherTitlesOf(titles, main?.text ?? null),
    year: year ? Number(year) : null,
    doctype: doctypeOf(data),
    status: status ?? null,
    abstract,
    norm: laneKeys.dated,
    undated_norm: laneKeys.undated,
    allparts_norm: laneKeys.all_parts,
    publisher: null,
    number: null,
    part: null,
    edition: scalarText(data.edition),
  };
}

/** The search row of a record, with the lane keys of its primary docid (else its key). */
export async function searchRowOf(
  key: string,
  flavor: string,
  file: string,
  data: Record<string, unknown>,
  laneKeysFor: LaneKeysFor,
): Promise<SearchRowV2> {
  const laneKeys = await laneKeysFor(primaryDocidOf(data) ?? key, flavor);
  return deriveSearchRow(key, flavor, file, data, laneKeys);
}
