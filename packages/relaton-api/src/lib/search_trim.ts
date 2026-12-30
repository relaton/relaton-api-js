import type { RunQuery } from "./db_sizes.ts";

// The `titles` projection trim (relaton-api-js#355): serialized relaton
// records carry both a `title-main` and a `main` title with the same text
// and language; the ingest's `projectTitleRows` now writes one row (the
// `main` one), and this walk deletes the duplicate rows an earlier ingest
// left behind. Safe to run while serving: it only removes rows whose `main`
// twin stays (the only title type the read paths filter on, and the
// collection `q`/`title` LIKE matches are unaffected by the duplicate).
export interface TitleTrimTotals {
  rows: number;
  batches: number;
  last_key: string | null;
}

// `titles.type` qualified: the DELETE reads the table itself, and `titles`
// in the subquery is the outer row (the inner one is aliased `m`).
const DUPLICATE_TITLE = `titles.type = 'title-main' AND EXISTS (
  SELECT 1 FROM titles m
  WHERE m.document = titles.document AND m.type = 'main' AND m.text = titles.text
    AND COALESCE(m.lang, '') = COALESCE(titles.lang, ''))`;

/**
 * Delete the `title-main` rows that duplicate a `main` row of the same
 * document, language and text, in `documents_v2` key windows of `batchRows`
 * documents (the `IN` list stays well under D1's bind cap). Without `apply`
 * it only counts the rows it would delete. Resumable with `afterKey`.
 */
export async function dedupeTitleRows(
  query: RunQuery,
  opts: { apply: boolean; batchRows?: number; afterKey?: string; onBatch?: (totals: TitleTrimTotals) => void },
): Promise<TitleTrimTotals> {
  const batchRows = Math.max(1, Math.min(80, opts.batchRows ?? 40));
  const totals: TitleTrimTotals = { rows: 0, batches: 0, last_key: null };
  let after = opts.afterKey ?? "";
  for (;;) {
    const docs = await query(
      "SELECT key FROM documents_v2 WHERE key > ?1 ORDER BY key LIMIT ?2",
      [after, batchRows],
    );
    const keys = docs.map((row) => String(row.key));
    if (keys.length === 0) return totals;
    const placeholders = keys.map((_, i) => `?${i + 1}`).join(", ");
    const [found] = await query(
      `SELECT COUNT(*) AS n FROM titles WHERE document IN (${placeholders}) AND ${DUPLICATE_TITLE}`,
      keys,
    );
    const n = Number(found?.n ?? 0);
    if (opts.apply && n > 0) {
      await query(
        `DELETE FROM titles WHERE document IN (${placeholders}) AND ${DUPLICATE_TITLE}`,
        keys,
      );
    }
    totals.rows += n;
    totals.batches += 1;
    totals.last_key = keys[keys.length - 1]!;
    opts.onBatch?.(totals);
    if (keys.length < batchRows) return totals;
    after = totals.last_key;
  }
}
