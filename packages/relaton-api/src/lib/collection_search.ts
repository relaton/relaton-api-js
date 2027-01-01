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

const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * The FTS5 MATCH expression of free text: alphanumeric tokens, prefix
 * matched, ANDed ("ISO 9001" → `iso* AND 9001*`). "" when the text has no
 * usable token, or is written in an unspaced script (a word boundary is not
 * there to find; those match by trigram).
 */
export function ftsTokenExpression(q: string): string {
  if (UNSPACED_SCRIPT.test(q)) return "";
  const tokens = q.match(/[\p{L}\p{N}]+/gu) ?? [];
  const usable = tokens.filter((w) => [...w].length >= 2 || /\d/.test(w)).slice(0, 8);
  if (!usable.length) return "";
  return usable.map((w) => `${w.toLowerCase()}*`).join(" AND ");
}

/**
 * The keyword-lane expression for the titles in other languages
 * (relaton-api-js#369): the free-text tokens, restricted to the
 * `other_titles` column of documents_search_fts. Null when the text has no
 * keyword tokens (then no other-language lane runs).
 */
export function otherTitlesMatch(q: string): string | null {
  const expr = ftsTokenExpression(q);
  return expr ? `{other_titles}: (${expr})` : null;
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
    const trigram = `+${alias}.rowid IN (SELECT rowid FROM documents_search_trigram WHERE documents_search_trigram MATCH ${bind(trigramPhrase(q))})`;
    const other = otherTitlesMatch(q);
    return other
      ? `(${trigram} OR +${alias}.rowid IN (SELECT rowid FROM documents_search_fts WHERE documents_search_fts MATCH ${bind(other)}))`
      : trigram;
  }
  const like = bind(`%${q}%`);
  return `(${alias}.docid LIKE ${like} OR ${alias}.title LIKE ${like} OR ${alias}.other_titles LIKE ${like})`;
}

/**
 * The match conditions of a text search: the trigram lane on the primary
 * docid and the main title, the keyword lane on the titles in other languages
 * (relaton-api-js#369), and — for a long ASCII query whose trigram expression
 * is the AND of its rarest trigrams — the text verification that discards
 * other rows the expression matched. `rid` names the rowid expression the
 * lanes test (a table rowid or a subquery column that carries it).
 */
function textMatchConditions(
  filters: CollectionTextFilters,
  bind: (value: string | number) => string,
  rid: string,
): string[] {
  const match = textMatchOf(filters.q);
  const trigram = `+${rid} IN (SELECT rowid FROM documents_search_trigram WHERE documents_search_trigram MATCH ${bind(match.expression)})`;
  const other = otherTitlesMatch(filters.q);
  const otherLane = other
    ? `+${rid} IN (SELECT rowid FROM documents_search_fts WHERE documents_search_fts MATCH ${bind(other)})`
    : null;
  const conditions = [otherLane ? `(${trigram} OR ${otherLane})` : trigram];
  if (match.verifiedText !== null) {
    const text = containsText("s", bind(match.verifiedText));
    // The rarest-trigram expression can match other rows: verify the text,
    // or accept a row the other-language keyword lane matched.
    const recheck = other
      ? `+${rid} IN (SELECT rowid FROM documents_search_fts WHERE documents_search_fts MATCH ${bind(other)})`
      : null;
    conditions.push(recheck ? `(${text} OR ${recheck})` : text);
  }
  return conditions;
}

/**
 * The text conditions of a key-order walk query. For ASCII text of a trigram
 * length or more, the trigram phrase match is the ASCII-folded substring test
 * itself (the equivalence the dense-query scan already relies on), so the walk
 * tests `instr(lower(...))` directly: the trigram subquery materializes its
 * whole match set before the walk reads its first row (83,182 rowids for
 * "standard", relaton-api-js#359). The other-language keyword lane stays a
 * subquery — its match set is the keyword index's own. Non-ASCII text keeps
 * the trigram lanes: lower() folds ASCII only.
 */
function walkTextConditions(
  filters: CollectionTextFilters,
  bind: (value: string | number) => string,
  rid: string,
): string[] {
  const q = withoutControlCharacters(filters.q);
  if (!isAscii(q) || [...q].length < TRIGRAM_LENGTH) return textMatchConditions(filters, bind, rid);
  const lowered = q.toLowerCase();
  const text = `(instr(lower(s.docid), ${bind(lowered)}) > 0 OR instr(lower(s.title), ${bind(lowered)}) > 0)`;
  const other = otherTitlesMatch(q);
  if (!other) return [text];
  const otherLane = `+${rid} IN (SELECT rowid FROM documents_search_fts WHERE documents_search_fts MATCH ${bind(other)})`;
  return [`(${text} OR ${otherLane})`];
}

/**
 * The key-ordered collection query for `/v3/documents?q=`. A `q` of three or
 * more characters goes through the trigram index on the primary docid and the
 * main title, and the keyword index on the titles in other languages
 * (other_titles, matched by words; relaton-api-js#369). The `+` keeps the
 * plan in key order: SQLite collects the matching rowids once, walks the key
 * index, and stops at the page limit, so neither a rare term nor a common
 * term fetches and sorts every row.
 */
export function collectionTextQuery(filters: CollectionTextFilters): BoundQuery {
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;

  if ([...withoutControlCharacters(filters.q)].length < TRIGRAM_LENGTH) {
    conditions.push(textCondition(filters.q, bind));
  } else {
    conditions.push(...walkTextConditions(filters, bind, "s.rowid"));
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
// The bounded flavor-slice window of a filtered text query (relaton-api-js#295).
// A term that occurs in the flavor fills the page well inside it: measured
// on the production corpus, "quality" in iso at 1,821 rows and even the
// most common terms in the largest flavors ("test" in eu, "standard" in iso)
// inside 8,000. A term sparse in the flavor would otherwise read the whole
// slice (184,860 rows for "corrosion" in ietf, 0 hits; 195,720 for "quality"
// with doctype international-standard) — it stops at this window and answers
// through collectionMatchQuery instead.
const FILTERED_SCAN_ROWS = 8000;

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
  if (verifiedText !== null) {
    const text = containsText("s", bind(verifiedText));
    const other = otherTitlesMatch(filters.q);
    conditions.push(other
      ? `(${text} OR +s.rowid IN (SELECT rowid FROM documents_search_fts WHERE documents_search_fts MATCH ${bind(other)}))`
      : text);
  }
  return {
    sql: `SELECT s.key, s.flavor, s.file, s.docid, s.title FROM documents_search s
      WHERE ${conditions.join(" AND ")} ORDER BY +s.key LIMIT ${bind(filters.limit + 1)}`,
    binds,
  };
}

/**
 * The bounded walk of a filtered text query (relaton-api-js#295, #359): the
 * first `maxRows` rows of the filter's key order (the flavor slice through
 * idx_ds_flavor_key when a flavor is given, the whole key order otherwise),
 * with the text conditions and the other filters applied to that window.
 *
 * While the term occurs inside the window this walks a few thousand rows and
 * fills the page (for ASCII text the walk tests the substring with instr, so
 * the trigram match set is never materialized); a term that is sparse or
 * absent stops at the window. The caller checks whether the window held the
 * whole remaining slice (collectionScanWindowQuery): when it did, the short
 * page is exact; when it did not, collectionMatchQuery answers exactly from
 * the matches instead of reading the rest of the slice (the flavor-slice walk
 * read 184,860 rows for "corrosion" in ietf, which has no such document).
 */
export function collectionFilteredScanQuery(filters: CollectionTextFilters, maxRows: number): BoundQuery {
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  const inner: string[] = [];
  if (filters.flavor) inner.push(`flavor = ${bind(filters.flavor)}`);
  if (filters.cursor) inner.push(`key > ${bind(filters.cursor)}`);
  const maxRowsBind = bind(maxRows);
  const where = inner.length ? `WHERE ${inner.join(" AND ")} ` : "";
  const conditions = walkTextConditions(filters, bind, "s.rid");
  if (filters.year) conditions.push(`s.year = ${bind(filters.year)}`);
  if (filters.doctype) conditions.push(`s.doctype = ${bind(filters.doctype)}`);
  if (filters.status) conditions.push(`s.status = ${bind(filters.status)}`);
  return {
    sql: `SELECT s.key, s.flavor, s.file, s.docid, s.title FROM (
       SELECT key, flavor, file, docid, title, year, doctype, status, rowid AS rid FROM documents_search
       ${where}ORDER BY key LIMIT ${maxRowsBind}
     ) s
     WHERE ${conditions.join(" AND ")} ORDER BY s.key LIMIT ${bind(filters.limit + 1)}`,
    binds,
  };
}

/**
 * Whether the walked slice still has a row after the bounded window: the
 * (maxRows + 1)th row after the cursor, of the flavor slice when a flavor is
 * given (a covering index seek over idx_ds_flavor_key) or of the whole key
 * order. True means collectionFilteredScanQuery saw only a prefix of the
 * slice. Bound parameters: optional flavor, optional cursor, maxRows.
 */
export function collectionScanWindowQuery(
  filters: Pick<CollectionTextFilters, "flavor" | "cursor">,
  maxRows: number,
): BoundQuery {
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  const inner: string[] = [];
  if (filters.flavor) inner.push(`flavor = ${bind(filters.flavor)}`);
  if (filters.cursor) inner.push(`key > ${bind(filters.cursor)}`);
  const where = inner.length ? `WHERE ${inner.join(" AND ")} ` : "";
  return {
    sql: `SELECT 1 AS more FROM documents_search ${where}ORDER BY key LIMIT 1 OFFSET ${bind(maxRows)}`,
    binds,
  };
}

/**
 * The match-driven filtered text query (relaton-api-js#295): the matches of
 * the trigram expression and of the other-language keyword lane (the UNION of
 * the two probes), joined back to their rows by rowid, filtered, verified and
 * key-ordered. The cost is the match set itself, independent of how large the
 * filter's slice is — the fallback for a term sparse or absent in a flavor,
 * and the answer for the year/doctype/status filters, whose indexes do not
 * carry the key order and so cannot stop a slice walk at the page.
 *
 * `CROSS JOIN` pins the join order: the match set drives, each row is a
 * primary-key seek, and `+s.key` sorts only the filtered survivors.
 */
export function collectionMatchQuery(filters: CollectionTextFilters): BoundQuery {
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  const match = textMatchOf(filters.q);
  const other = otherTitlesMatch(filters.q);
  const branches = [
    `SELECT rowid AS rid FROM documents_search_trigram WHERE documents_search_trigram MATCH ${bind(match.expression)}`,
  ];
  if (other) {
    branches.push(`SELECT rowid AS rid FROM documents_search_fts WHERE documents_search_fts MATCH ${bind(other)}`);
  }
  const conditions = ["s.rowid = m.rid", ...unindexedFilterConditions(filters, bind)];
  if (match.verifiedText !== null) {
    const text = containsText("s", bind(match.verifiedText));
    conditions.push(other
      ? `(${text} OR +s.rowid IN (SELECT rowid FROM documents_search_fts WHERE documents_search_fts MATCH ${bind(other)}))`
      : text);
  }
  return {
    sql: `SELECT s.key, s.flavor, s.file, s.docid, s.title FROM (${branches.join(" UNION ")}) m
      CROSS JOIN documents_search s WHERE ${conditions.join(" AND ")} ORDER BY +s.key LIMIT ${bind(filters.limit + 1)}`,
    binds,
  };
}

/**
 * The snippet of the other-language title that matched `q` (with `<mark>`
 * around the matched words), for the page's keys: what lets a reader see why
 * a result is in the list when its shown title is not the one that matched
 * (relaton-api-js#369). Keys whose `other_titles` does not match `q` are
 * absent from the map.
 */
export async function otherTitlesHighlights(
  db: D1Database,
  q: string,
  keys: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const expr = otherTitlesMatch(q);
  if (!expr || !keys.length) return out;
  for (let i = 0; i < keys.length; i += ROWID_CHUNK) {
    const group = keys.slice(i, i + ROWID_CHUNK);
    try {
      const { results } = await db.prepare(
        `SELECT s.key AS key, snippet(documents_search_fts, 3, '<mark>', '</mark>', '…', 12) AS hl
         FROM documents_search_fts f JOIN documents_search s ON s.rowid = f.rowid
         WHERE documents_search_fts MATCH ?1 AND s.key IN (${group.map((_, j) => `?${j + 2}`).join(", ")})`,
      ).bind(expr, ...group).all<{ key: string; hl: string | null }>();
      for (const row of results ?? []) {
        if (row.hl && row.hl.includes("<mark>")) out.set(row.key, row.hl);
      }
    } catch {
      // The keyword index may be empty during a rebuild, or absent in a
      // minimal schema: no highlight then.
    }
  }
  return out;
}

/**
 * Adaptive collection search (relaton-api-js#246, #295, #369):
 * - Short (<3 chars): LIKE fallback through collectionTextQuery (docid, shown
 *   title or other-language titles).
 * - ASCII queries without filters batch a bounded key-order scan with the
 *   trigram rowid probe (and the other-language keyword probe): a dense term
 *   fills the page in key order without walking the trigram index; a short
 *   page falls through to the lanes below. When the scan fills the page, the
 *   other-language lane's bounded rowids are merged in key order so a title
 *   in another language inside the same range is not lost. Non-ASCII queries
 *   and filtered queries keep the index lanes only (lower() folds ASCII only;
 *   filters need the projection columns).
 * - Rare/normal terms (<= 2000 hits across both probes): fetch the probes'
 *   rowids in chunks (one D1 batch), key-sorted per chunk and merged; no
 *   second MATCH runs.
 * - Very common terms (>=2001 hits, e.g. "ISO"): fall back to
 *   collectionTextQuery's key-order walk. For ASCII text the walk tests the
 *   substring with instr (walkTextConditions) instead of materializing the
 *   trigram match set, and the other-language lane is its keyword subquery.
 * - Very common terms with filters: a bounded walk of the filter's key order
 *   (collectionFilteredScanQuery, FILTERED_SCAN_ROWS) — the flavor slice
 *   through idx_ds_flavor_key when a flavor is given, the whole key order
 *   otherwise — answers when the term fills its page inside the window; when
 *   the window does not fill the page and the slice continues,
 *   collectionMatchQuery reads the match set instead of the rest of the
 *   slice. Non-ASCII text without a flavor goes straight to the match set.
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
  const otherExpr = otherTitlesMatch(q);
  const probeSql = `SELECT rowid FROM documents_search_trigram
       WHERE documents_search_trigram MATCH ?1 LIMIT ?2`;
  const probeOf = (statement: D1PreparedStatement) => statement.bind(expression, ADAPTIVE_FETCH_MAX + 1);
  const otherProbeSql = `SELECT rowid FROM documents_search_fts
       WHERE documents_search_fts MATCH ?1 LIMIT ?2`;
  const otherProbeOf = (statement: D1PreparedStatement) => statement.bind(otherExpr, ADAPTIVE_FETCH_MAX + 1);

  const fetchRowids = async (rowids: number[]): Promise<SearchRow[]> => {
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
    return rows;
  };

  let probe: D1Result<{ rowid: number }> | undefined;
  let otherProbe: D1Result<{ rowid: number }> | undefined;
  const hasFilters = Boolean(filters.flavor || filters.year || filters.doctype || filters.status);
  if (!hasFilters && isAscii(q)) {
    const scan = collectionScanQuery({ q, cursor: filters.cursor, limit: filters.limit }, KEY_SCAN_ROWS);
    const stmts = [db.prepare(scan.sql).bind(...scan.binds), probeOf(db.prepare(probeSql))];
    if (otherExpr) stmts.push(otherProbeOf(db.prepare(otherProbeSql)));
    const batchRes = await db.batch(stmts);
    timings?.d1(batchRes);
    const rows = (batchRes[0]?.results ?? []) as SearchRow[];
    probe = batchRes[1] as D1Result<{ rowid: number }> | undefined;
    otherProbe = otherExpr ? (batchRes[2] as D1Result<{ rowid: number }> | undefined) : undefined;
    // limit+1 rows in key order is the whole page (and the hasMore signal):
    // the bounded scan stopped early, so no fallback is needed — except for
    // the other-language lane, whose bounded hits inside the same range are
    // merged in key order (a dense other-language lane falls to the text
    // query's key-order walk over both indexes).
    if (rows.length > filters.limit) {
      const otherRowids = (otherProbe?.results ?? []).map((r) => r.rowid);
      if (!otherRowids.length) return rows;
      if (otherRowids.length > ADAPTIVE_FETCH_MAX) {
        const query = collectionTextQuery(filters);
        return rowsOf(db.prepare(query.sql).bind(...query.binds));
      }
      const otherRows = await fetchRowids(otherRowids);
      if (!otherRows.length) return rows;
      const merged = new Map<string, SearchRow>();
      for (const row of [...rows, ...otherRows]) if (!merged.has(row.key)) merged.set(row.key, row);
      return [...merged.values()]
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .slice(0, filters.limit + 1);
    }
  } else {
    const stmts = [probeOf(db.prepare(probeSql))];
    if (otherExpr) stmts.push(otherProbeOf(db.prepare(otherProbeSql)));
    const batchRes = await db.batch(stmts);
    timings?.d1(batchRes);
    probe = batchRes[0] as D1Result<{ rowid: number }> | undefined;
    otherProbe = otherExpr ? (batchRes[1] as D1Result<{ rowid: number }> | undefined) : undefined;
  }
  const rowids = [...new Set([
    ...(probe?.results ?? []).map((r) => r.rowid),
    ...(otherProbe?.results ?? []).map((r) => r.rowid),
  ])];
  if (rowids.length === 0) return [];

  if (rowids.length <= ADAPTIVE_FETCH_MAX) {
    return (await fetchRowids(rowids)).slice(0, filters.limit + 1);
  }

  if (hasFilters) {
    // A flavor filter walks the flavor's key slice; the year, doctype and
    // status filters walk the whole key order. For ASCII text the walk tests
    // the substring with instr, so a common term fills its page inside the
    // window; non-ASCII text has no flavor-less walk (lower() folds ASCII
    // only) and goes to the match set.
    if (filters.flavor || isAscii(q)) {
      const walk = collectionFilteredScanQuery(filters, FILTERED_SCAN_ROWS);
      const found = await rowsOf(db.prepare(walk.sql).bind(...walk.binds));
      if (found.length > filters.limit) return found;
      // A short page is exact only when the window saw the whole remaining
      // slice; otherwise the rest of the slice is read through the matches.
      const window = collectionScanWindowQuery(filters, FILTERED_SCAN_ROWS);
      const beyond = await db.prepare(window.sql).bind(...window.binds).all<{ more?: number }>();
      timings?.d1(beyond);
      if (!(beyond.results ?? []).length) return found;
    }
    const query = collectionMatchQuery(filters);
    return rowsOf(db.prepare(query.sql).bind(...query.binds));
  }

  const query = collectionTextQuery(filters);
  return rowsOf(db.prepare(query.sql).bind(...query.binds));
}
