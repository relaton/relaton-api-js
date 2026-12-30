import type { SearchRow } from "./storage2";
import type { PhaseTimings } from "./timing";
import { RARE_TRIGRAM_COUNT, rarestTrigrams } from "./rare_trigrams.ts";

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

function isAscii(text: string): boolean {
  return !/[^\x00-\x7F]/.test(text);
}

export interface TextMatch {
  expression: string;
  verifiedText: string | null;
}

/**
 * How the trigram index finds the records with `q` in the primary docid or
 * the main title. FTS5 reads the full posting list of each trigram of a
 * phrase, and those pages are usually cold. A long ASCII query thus uses only
 * its rarest trigrams. They can also match other records, so the caller must
 * test `verifiedText` on each row.
 */
export function textMatchOf(rawQuery: string): TextMatch {
  const q = withoutControlCharacters(rawQuery);
  const isLong = q.length >= TRIGRAM_LENGTH + RARE_TRIGRAM_COUNT;
  if (!isLong || !isAscii(q)) return { expression: trigramPhrase(q), verifiedText: null };
  const trigrams = rarestTrigrams(q).map(ftsPhrase);
  return { expression: `{docid title}: (${trigrams.join(" AND ")})`, verifiedText: q.toLowerCase() };
}

function containsText(alias: string, lowerCasedTextBind: string): string {
  return `(instr(lower(${alias}.docid), ${lowerCasedTextBind}) > 0 OR instr(lower(${alias}.title), ${lowerCasedTextBind}) > 0)`;
}

/**
 * False when the fuzzy lane can only repeat the records of a short first
 * page: a `norm` has no spaces, so a query with a space matches only the
 * docid and the title, which the text search already covers.
 */
export function canFuzzyLaneAddRecords(q: string, cursor: string | null): boolean {
  return q.length >= TRIGRAM_LENGTH && (cursor !== null || !q.includes(" "));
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

  if ([...withoutControlCharacters(filters.q)].length < TRIGRAM_LENGTH) {
    conditions.push(textCondition(filters.q, bind));
  } else {
    const match = textMatchOf(filters.q);
    conditions.push(
      `+s.rowid IN (SELECT rowid FROM documents_search_trigram WHERE documents_search_trigram MATCH ${bind(match.expression)})`,
    );
    if (match.verifiedText !== null) conditions.push(containsText("s", bind(match.verifiedText)));
  }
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

// D1 caps a statement at 100 bound parameters; a chunk of 80 rowids
// leaves room for the cursor, the four filters and the text.
const ROWID_CHUNK = 80;
const ADAPTIVE_FETCH_MAX = 2000;
// The bounded key-order scan's row window. A dense term fills its
// page well inside it; a sparse term reads at most this many rows and
// falls through to the trigram lanes.
const KEY_SCAN_ROWS = 4000;

function unindexedFilterConditions(
  filters: CollectionTextFilters,
  bind: (value: string | number) => string,
): string[] {
  const conditions: string[] = [];
  if (filters.cursor) conditions.push(`+s.key > ${bind(filters.cursor)}`);
  if (filters.flavor) conditions.push(`+s.flavor = ${bind(filters.flavor)}`);
  if (filters.year) conditions.push(`+s.year = ${bind(filters.year)}`);
  if (filters.doctype) conditions.push(`+s.doctype = ${bind(filters.doctype)}`);
  if (filters.status) conditions.push(`+s.status = ${bind(filters.status)}`);
  return conditions;
}

/**
 * The fuzzy lane of `/v3/documents?q=`: the trigram matches a full text page
 * did not hold (the lane runs only when the text search left the page short).
 *
 * No `ORDER BY rank`: FTS5 scores every match of the term before it can apply
 * the limit - 769 ms of D1 CPU for "management" at 99 rows read, where the
 * unordered scan answers in 13 ms (relaton-api-js#295). The lane is a
 * fallback for a normalized-token-only match, not a ranking.
 *
 * The scan is not filtered in SQL: a flavor filter on the join makes the
 * planner drive the trigram matches and read the whole match set (57k rows
 * for "management" in iso, relaton-api-js#295). The caller applies the scope
 * to the few rows the bounded scan returns. The scope columns come along for
 * that test.
 */
export function collectionFuzzyQuery(q: string, limit: number): BoundQuery {
  return {
    sql: `SELECT s.key, s.flavor, s.docid, s.title, s.year, s.doctype, s.status,
       snippet(documents_search_trigram, -1, '<mark>', '</mark>', '…', 12) AS highlight
 FROM documents_search_trigram t JOIN documents_search s ON s.rowid = t.rowid
 WHERE documents_search_trigram MATCH ?1 LIMIT ?2`,
    binds: [ftsPhrase(q), limit],
  };
}

/**
 * The dense-query fast path (relaton-api-js#295): walk documents_search in
 * key order and test the substring with instr. SQLite streams the bounded
 * subquery, so a common term stops as soon as the page fills; a sparse term
 * reads at most `maxRows` rows and returns a short page, and the caller then
 * runs the trigram lanes. D1 rejects a LIKE pattern longer than 50 bytes, and
 * instr has no such limit. lower() folds ASCII only; the caller restricts this path to ASCII
 * queries because the trigram tokenizer folds Unicode too.
 */
export function collectionScanQuery(
  filters: Pick<CollectionTextFilters, "q" | "cursor" | "limit">,
  maxRows: number,
): BoundQuery {
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  const inner: string[] = [];
  if (filters.cursor) inner.push(`key > ${bind(filters.cursor)}`);
  const maxRowsBind = bind(maxRows);
  const textBind = bind(withoutControlCharacters(filters.q).toLowerCase());
  const limitBind = bind(filters.limit + 1);
  const innerWhere = inner.length ? `WHERE ${inner.join(" AND ")}` : "";
  return {
    sql: `SELECT s.key, s.flavor, s.file, s.docid, s.title FROM (
       SELECT key, flavor, file, docid, title FROM documents_search ${innerWhere} ORDER BY key LIMIT ${maxRowsBind}
     ) s
     WHERE ${containsText("s", textBind)}
     ORDER BY s.key LIMIT ${limitBind}`,
    binds,
  };
}

/**
 * Fetch one chunk of the rowids the trigram probe found, in key order. The
 * probe already enumerated the matches, so no trigram MATCH runs again.
 *
 * The `+` keeps the filters and the sort off the indexes. Without it, SQLite
 * ignores the rowids and walks all the keys of the flavor for each chunk:
 * 736k rows read for "quality management" in iso (relaton-api-js#295).
 */
export function collectionRowidFetchQuery(rowids: number[], filters: CollectionTextFilters): BoundQuery {
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  const idPlaceholders = rowids.map((id) => bind(id)).join(", ");
  const conditions = [`s.rowid IN (${idPlaceholders})`, ...unindexedFilterConditions(filters, bind)];
  const { verifiedText } = textMatchOf(filters.q);
  if (verifiedText !== null) conditions.push(containsText("s", bind(verifiedText)));
  return {
    sql: `SELECT s.key, s.flavor, s.file, s.docid, s.title FROM documents_search s
      WHERE ${conditions.join(" AND ")} ORDER BY +s.key LIMIT ${bind(filters.limit + 1)}`,
    binds,
  };
}

/**
 * Adaptive collection search (relaton-api-js#246, #295):
 * - Short (<3 chars): LIKE fallback through collectionTextQuery.
 * - ASCII queries without filters batch a bounded key-order scan with
 *   the trigram rowid probe: a dense term fills the page in key order without
 *   walking the trigram index; a short page falls through to the lanes below.
 *   Non-ASCII queries and filtered queries keep the trigram lanes only (lower()
 *   folds ASCII only; filters need the projection columns).
 * - Rare/normal terms (<= 2000 trigram hits): fetch the probe's rowids in
 *   chunks (one D1 batch), key-sorted per chunk and merged; no second trigram
 *   MATCH runs.
 * - Very common terms (>=2001 hits, e.g. "ISO"): fall back to
 *   collectionTextQuery's +s.rowid key-order walk.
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

  const { expression } = textMatchOf(q);
  const probeSql = `SELECT rowid FROM documents_search_trigram
       WHERE documents_search_trigram MATCH ?1 LIMIT ?2`;
  const probeOf = (statement: D1PreparedStatement) => statement.bind(expression, ADAPTIVE_FETCH_MAX + 1);

  let probe: D1Result<{ rowid: number }> | undefined;
  const hasFilters = Boolean(filters.flavor || filters.year || filters.doctype || filters.status);
  if (!hasFilters && isAscii(q)) {
    const scan = collectionScanQuery({ q, cursor: filters.cursor, limit: filters.limit }, KEY_SCAN_ROWS);
    const batchRes = await db.batch([
      db.prepare(scan.sql).bind(...scan.binds),
      probeOf(db.prepare(probeSql)),
    ]);
    timings?.d1(batchRes);
    const scanRes = batchRes[0];
    const probeRes = batchRes[1];
    const rows = (scanRes?.results ?? []) as SearchRow[];
    // limit+1 rows in key order is the whole page (and the hasMore signal):
    // the bounded scan stopped early, so no fallback is needed.
    if (rows.length > filters.limit) return rows;
    probe = probeRes as D1Result<{ rowid: number }> | undefined;
  } else {
    probe = await probeOf(db.prepare(probeSql)).all<{ rowid: number }>();
    timings?.d1(probe);
  }
  const rowids = (probe?.results ?? []).map((r) => r.rowid);
  if (rowids.length === 0) return [];

  if (rowids.length <= ADAPTIVE_FETCH_MAX) {
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < rowids.length; i += ROWID_CHUNK) {
      const query = collectionRowidFetchQuery(rowids.slice(i, i + ROWID_CHUNK), filters);
      stmts.push(db.prepare(query.sql).bind(...query.binds));
    }
    const results = await db.batch(stmts);
    timings?.d1(results);
    const rows: SearchRow[] = [];
    for (const result of results) rows.push(...((result.results ?? []) as SearchRow[]));
    // Each chunk returns its smallest limit+1 keys. A row outside its
    // chunk's top has limit+1 smaller keys in that chunk, so it cannot be in
    // the global top; the merged top limit+1 is exact.
    rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return rows.slice(0, filters.limit + 1);
  }

  const query = collectionTextQuery(filters);
  return rowsOf(db.prepare(query.sql).bind(...query.binds));
}
