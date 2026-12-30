import type { RunQuery } from "./db_sizes.ts";
import { otherTitlesOf } from "./storage2.ts";

export interface FlavorTitles {
  documents: number;
  bytes: number;
}

export interface OtherTitlesTotals extends FlavorTitles {
  scanned: number;
  unfilled: number;
  pages: number;
  last_key: string | null;
  flavors: Record<string, FlavorTitles>;
}

export interface MoveOptions {
  isApply: boolean;
  pageRows?: number;
  afterKey?: string;
  pause?: () => Promise<void>;
  onPage?: (totals: OtherTitlesTotals) => void;
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

const FILL_SQL = `UPDATE documents_search SET other_titles = filled.value
  FROM json_each(?1) AS filled
  WHERE documents_search.key = filled.key AND documents_search.other_titles IS NULL`;

async function titlesByDocument(query: RunQuery, firstKey: string, lastKey: string): Promise<Map<string, { text: string }[]>> {
  const rows = await query("SELECT document, text FROM titles WHERE document >= ?1 AND document <= ?2", [firstKey, lastKey]);
  const titles = new Map<string, { text: string }[]>();
  for (const row of rows) {
    const document = String(row.document);
    titles.set(document, [...(titles.get(document) ?? []), { text: String(row.text) }]);
  }
  return titles;
}

/**
 * Copy the titles that `documents_search.title` does not hold from the
 * `titles` table to `documents_search.other_titles`, in key order. It writes
 * only a row whose `other_titles` is NULL. An ingest always writes a text
 * (empty for no other titles), so its value stays. Without `isApply` it
 * only counts the documents and the bytes.
 */
export async function moveOtherTitles(query: RunQuery, options: MoveOptions): Promise<OtherTitlesTotals> {
  const pageRows = options.pageRows ?? 500;
  const totals: OtherTitlesTotals = { scanned: 0, unfilled: 0, documents: 0, bytes: 0, pages: 0, last_key: options.afterKey ?? null, flavors: {} };
  for (;;) {
    const page = await query(
      "SELECT key, flavor, title, other_titles FROM documents_search WHERE key > ?1 ORDER BY key LIMIT ?2",
      [totals.last_key ?? "", String(pageRows)],
    );
    if (page.length === 0) return totals;
    const lastKey = String(page.at(-1)!.key);
    const titles = await titlesByDocument(query, String(page[0]!.key), lastKey);
    const missing: Record<string, string> = {};
    for (const row of page) {
      if (row.other_titles !== null) continue;
      const key = String(row.key);
      const otherTitles = otherTitlesOf(titles.get(key) ?? [], row.title === null ? null : String(row.title));
      missing[key] = otherTitles;
      totals.unfilled += 1;
      if (otherTitles === "") continue;
      const flavor = totals.flavors[String(row.flavor)] ??= { documents: 0, bytes: 0 };
      for (const count of [totals, flavor]) {
        count.documents += 1;
        count.bytes += utf8Bytes(otherTitles);
      }
    }
    if (options.isApply && Object.keys(missing).length > 0) await query(FILL_SQL, [JSON.stringify(missing)]);
    totals.scanned += page.length;
    totals.pages += 1;
    totals.last_key = lastKey;
    options.onPage?.(totals);
    await options.pause?.();
  }
}

async function unfilledDocuments(query: RunQuery): Promise<number> {
  let unfilled = 0;
  let lastKey = "";
  for (;;) {
    const [page] = await query(
      `SELECT MAX(key) AS last_key, SUM(other_titles IS NULL) AS unfilled
       FROM (SELECT key, other_titles FROM documents_search WHERE key > ?1 ORDER BY key LIMIT 20000)`,
      [lastKey],
    );
    if (!page || page.last_key === null) return unfilled;
    unfilled += Number(page.unfilled);
    lastKey = String(page.last_key);
  }
}

export type UnusedProjection = "dates" | "titles";

export interface DropOptions {
  batchRows?: number;
  pause?: () => Promise<void>;
  onBatch?: (deletedRows: number) => void;
}

/**
 * Drop a projection table that no code reads. The rows go in rowid
 * windows, because one large request can pass the D1 limit (code 7009). The
 * index stays until the end: a delete in documents_v2 cascades through it.
 * `titles` stays while the `other_titles` of a document is NULL.
 */
export async function dropProjectionTable(
  query: RunQuery,
  table: UnusedProjection,
  options: DropOptions,
): Promise<{ dropped: boolean; rows: number }> {
  const existing = await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1", [table]);
  if (existing.length === 0) return { dropped: false, rows: 0 };
  if (table === "titles") {
    const unfilled = await unfilledDocuments(query);
    if (unfilled > 0) throw new Error(`titles stays: ${unfilled} documents have no other_titles yet. Run the fill first.`);
  }
  const batchRows = options.batchRows ?? 10_000;
  let rows = 0;
  for (;;) {
    const [batch] = await query(
      `SELECT CAST(MAX(rowid) AS TEXT) AS last_rowid, COUNT(*) AS n FROM (SELECT rowid FROM ${table} ORDER BY rowid LIMIT ?1)`,
      [String(batchRows)],
    );
    const batchSize = Number(batch?.n ?? 0);
    if (batchSize === 0) break;
    await query(`DELETE FROM ${table} WHERE rowid <= CAST(?1 AS INTEGER)`, [String(batch!.last_rowid)]);
    rows += batchSize;
    options.onBatch?.(rows);
    await options.pause?.();
  }
  await query(`DROP TABLE ${table}`);
  return { dropped: true, rows };
}
