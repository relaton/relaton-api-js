import type { SearchRow } from "./storage2";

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

export async function searchCollectionByText(
  db: D1Database,
  filters: CollectionTextFilters,
): Promise<SearchRow[]> {
  const query = collectionTextQuery(filters);
  const { results } = await db.prepare(query.sql).bind(...query.binds).all<SearchRow>();
  return results ?? [];
}
