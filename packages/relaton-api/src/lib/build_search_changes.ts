import { projectDates, SEARCH_ROW_COLUMNS, type SearchRowV2 } from "./storage2.ts";

type SearchRowColumn = (typeof SEARCH_ROW_COLUMNS)[number];
type SearchRowValue = string | number | null;

const INSERT_ONLY_COLUMNS: ReadonlySet<SearchRowColumn> = new Set(["key", "publisher", "number", "part"]);

/** The `documents_search` columns that the build-search upsert updates on a conflict. */
export const UPDATED_SEARCH_COLUMNS: readonly SearchRowColumn[] = SEARCH_ROW_COLUMNS.filter((column) => !INSERT_ONLY_COLUMNS.has(column));

export type StoredSearchRow = Partial<Record<SearchRowColumn, SearchRowValue>>;

/** The select list that reads the stored search row of a page as `stored_<column>`, joined as `s`. */
export const STORED_SEARCH_SELECT = ["s.key AS stored_key", ...UPDATED_SEARCH_COLUMNS.map((column) => `s.${column} AS stored_${column}`)].join(", ");

export function storedSearchRowOf(joined: Record<string, unknown>): StoredSearchRow | null {
  if (joined.stored_key === null || joined.stored_key === undefined) return null;
  return Object.fromEntries(UPDATED_SEARCH_COLUMNS.map((column) => [column, (joined[`stored_${column}`] ?? null) as SearchRowValue]));
}

export function isSearchRowChanged(stored: StoredSearchRow | null, row: SearchRowV2): boolean {
  if (!stored) return true;
  return UPDATED_SEARCH_COLUMNS.some((column) => (stored[column] ?? null) !== (row[column] ?? null));
}

interface DateRow {
  type: string | null;
  on_date: string | null;
}

function datesSignature(dates: DateRow[]): string {
  return dates.map((date) => JSON.stringify([date.type ?? null, date.on_date ?? null])).sort().join("\n");
}

/** The dates signature of each document in the stored `dates` rows. */
export function storedDatesSignatures(rows: (DateRow & { document: string })[]): Map<string, string> {
  const byDocument = new Map<string, DateRow[]>();
  for (const row of rows) byDocument.set(row.document, [...(byDocument.get(row.document) ?? []), row]);
  return new Map([...byDocument].map(([document, dates]) => [document, datesSignature(dates)]));
}

export function isDatesChanged(storedSignature: string | undefined, data: Record<string, unknown>): boolean {
  const projected = projectDates(data).map((date) => ({ type: date.type, on_date: date.onDate }));
  return (storedSignature ?? "") !== datesSignature(projected);
}
