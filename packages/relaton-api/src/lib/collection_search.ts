import type { SearchRow } from "./storage2";
import type { PhaseTimings } from "./timing";

export const TRIGRAM_LENGTH = 3;

export interface CollectionTextFilters {
  q: string;
  cursor: string | null;
  limit: number;
  flavor?: string;
  year?: number | null;
  doctype?: string;
  status?: string;
}

export interface BoundQuery {
  sql: string;
  binds: (string | number)[];
}

export function withoutControlCharacters(text: string): string {
  return text.replace(/\p{Cc}/gu, "");
}

export function ftsPhrase(text: string): string {
  return `"${withoutControlCharacters(text).replaceAll('"', '""')}"`;
}

export function trigramPhrase(q: string): string {
  return `{docid title}: ${ftsPhrase(q)}`;
}

export function textCondition(rawQuery: string, bind: (value: string | number) => string, alias = "s"): string {
  const q = withoutControlCharacters(rawQuery);
  if ([...q].length >= TRIGRAM_LENGTH) {
    return `+${alias}.rowid IN (SELECT rowid FROM documents_search_trigram WHERE documents_search_trigram MATCH ${bind(trigramPhrase(q))})`;
  }
  const like = bind(`%${q}%`);
  return `(${alias}.docid LIKE ${like} OR ${alias}.title LIKE ${like})`;
}

/**
 * The key-ordered collection query for `/v3/documents?q=`. A `q` of three or
 * more characters goes through the trigram index on the primary docid and the
 * main title. The `+` keeps the plan in key order: SQLite collects the
 * matching rowids once, walks the key index, and stops at the page limit,
 * so neither a rare term nor a common term fetches and sorts every row.
 */
export function collectionTextQuery(filters: CollectionTextFilters): BoundQuery {
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;

  conditions.push(textCondition(filters.q, bind));
  if (filters.cursor) conditions.push(`s.key > ${bind(filters.cursor)}`);
  if (filters.flavor) conditions.push(`s.flavor = ${bind(filters.flavor)}`);
  if (filters.year) conditions.push(`s.year = ${bind(filters.year)}`);
  if (filters.doctype) conditions.push(`s.doctype = ${bind(filters.doctype)}`);
  if (filters.status) conditions.push(`s.status = ${bind(filters.status)}`);

  return {
    sql: `SELECT s.key, s.flavor, s.file, s.docid, s.title FROM documents_search s
     WHERE ${conditions.join(" AND ")} ORDER BY s.key LIMIT ${bind(filters.limit + 1)}`,
    binds,
  };
}

const ADAPTIVE_DIRECT_MAX = 80;
const ADAPTIVE_JOIN_MAX = 500;

function filterConditions(
  filters: CollectionTextFilters,
  bind: (value: string | number) => string,
  alias = "s",
): string[] {
  const conditions: string[] = [];
  if (filters.cursor) conditions.push(`${alias}.key > ${bind(filters.cursor)}`);
  if (filters.flavor) conditions.push(`${alias}.flavor = ${bind(filters.flavor)}`);
  if (filters.year) conditions.push(`${alias}.year = ${bind(filters.year)}`);
  if (filters.doctype) conditions.push(`${alias}.doctype = ${bind(filters.doctype)}`);
  if (filters.status) conditions.push(`${alias}.status = ${bind(filters.status)}`);
  return conditions;
}

/**
 * Adaptive collection search (relaton-api-js#246):
 * - Short (<3 chars): LIKE fallback through collectionTextQuery.
 * - Rare/normal terms (<501 trigram hits): probe rowids first (~1-2ms), then
 *   direct rowid IN lookup (<=80 hits, ~3ms) or trigram-first JOIN (<=500 hits,
 *   ~13ms) instead of walking hundreds of thousands of documents_search rows.
 * - Very common terms (>=501 hits, e.g. "ISO"): fall back to collectionTextQuery's
 *   +s.rowid key-order walk (~40ms vs ~2.1s sorting 290k trigram hits).
 */
export async function searchCollectionByText(
  db: D1Database,
  filters: CollectionTextFilters,
  timings?: PhaseTimings,
): Promise<SearchRow[]> {
  const rowsOf = async (statement: D1PreparedStatement): Promise<SearchRow[]> => {
    const lane = await statement.all<SearchRow>();
    timings?.d1(lane);
    return lane.results ?? [];
  };
  const q = withoutControlCharacters(filters.q);
  if ([...q].length < TRIGRAM_LENGTH) {
    const query = collectionTextQuery(filters);
    return rowsOf(db.prepare(query.sql).bind(...query.binds));
  }

  const phrase = trigramPhrase(q);
  const probe = await db
    .prepare(
      `SELECT rowid FROM documents_search_trigram
       WHERE documents_search_trigram MATCH ?1 LIMIT ?2`,
    )
    .bind(phrase, ADAPTIVE_JOIN_MAX + 1)
    .all<{ rowid: number }>();
  timings?.d1(probe);
  const rowids = (probe.results ?? []).map((r) => r.rowid);
  if (rowids.length === 0) return [];

  if (rowids.length <= ADAPTIVE_DIRECT_MAX) {
    const binds: (string | number)[] = [];
    const bind = (value: string | number): string => `?${binds.push(value)}`;
    const idPlaceholders = rowids.map((id) => bind(id)).join(", ");
    const conditions = [`s.rowid IN (${idPlaceholders})`, ...filterConditions(filters, bind)];
    const sql = `SELECT s.key, s.flavor, s.file, s.docid, s.title FROM documents_search s
      WHERE ${conditions.join(" AND ")} ORDER BY s.key LIMIT ${bind(filters.limit + 1)}`;
    return rowsOf(db.prepare(sql).bind(...binds));
  }

  if (rowids.length <= ADAPTIVE_JOIN_MAX) {
    const binds: (string | number)[] = [];
    const bind = (value: string | number): string => `?${binds.push(value)}`;
    const conditions = [`documents_search_trigram MATCH ${bind(phrase)}`, ...filterConditions(filters, bind)];
    const sql = `SELECT s.key, s.flavor, s.file, s.docid, s.title
      FROM documents_search_trigram t JOIN documents_search s ON s.rowid = t.rowid
      WHERE ${conditions.join(" AND ")} ORDER BY s.key LIMIT ${bind(filters.limit + 1)}`;
    return rowsOf(db.prepare(sql).bind(...binds));
  }

  const query = collectionTextQuery(filters);
  return rowsOf(db.prepare(query.sql).bind(...query.binds));
}
