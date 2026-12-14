import type { RunQuery } from "./db_sizes.ts";
import { PRIMARY_REALIZATION_DATA } from "./realizations.ts";

export interface SlimTotals {
  rows: number;
  bytes: number;
  batches: number;
  last_rowid: string | null;
}

const DUPLICATE_OF_OWNER = `data <> '${PRIMARY_REALIZATION_DATA}' AND EXISTS (
  SELECT 1 FROM documents_v2 AS d
  WHERE d.key = document_realizations.key AND d.flavor = document_realizations.flavor
    AND d.data = document_realizations.data)`;

const integerLiteral = (value: string | number) => {
  const text = String(value);
  if (!/^-?\d+$/.test(text)) throw new Error(`not an integer rowid: ${text}`);
  return text;
};

/**
 * Replace the data copy of each primary realization with the
 * PRIMARY_REALIZATION_DATA marker, in rowid windows. A row changes only when
 * documents_v2 holds the same data for the same key and flavor. Without
 * `apply` it only counts the rows and the bytes that it would clear.
 */
export async function slimRealizations(
  query: RunQuery,
  opts: { apply: boolean; batchRows?: number; afterRowid?: string; onBatch?: (totals: SlimTotals) => void },
): Promise<SlimTotals> {
  const batchRows = Number(integerLiteral(opts.batchRows ?? 2_000));
  const totals: SlimTotals = { rows: 0, bytes: 0, batches: 0, last_rowid: null };
  let low = opts.afterRowid === undefined ? null : integerLiteral(opts.afterRowid);
  for (;;) {
    const after = low === null ? "" : `WHERE rowid > ${low}`;
    const [window] = await query(
      `SELECT CAST(MAX(rowid) AS TEXT) AS high, COUNT(*) AS n
       FROM (SELECT rowid FROM document_realizations ${after} ORDER BY rowid LIMIT ${batchRows})`,
    );
    if (!window || Number(window.n ?? 0) === 0) return totals;
    const high = integerLiteral(String(window.high));
    const range = `${low === null ? "" : `rowid > ${low} AND `}rowid <= ${high}`;
    const [found] = await query(
      `SELECT COUNT(*) AS n, SUM(LENGTH(CAST(data AS BLOB))) AS bytes
       FROM document_realizations WHERE ${range} AND ${DUPLICATE_OF_OWNER}`,
    );
    if (opts.apply && Number(found?.n ?? 0) > 0) {
      await query(
        `UPDATE document_realizations SET data = '${PRIMARY_REALIZATION_DATA}' WHERE ${range} AND ${DUPLICATE_OF_OWNER}`,
      );
    }
    totals.rows += Number(found?.n ?? 0);
    totals.bytes += Number(found?.bytes ?? 0);
    totals.batches += 1;
    totals.last_rowid = high;
    opts.onBatch?.(totals);
    low = high;
  }
}
