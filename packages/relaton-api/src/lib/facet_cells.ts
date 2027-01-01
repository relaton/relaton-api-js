// Materialised facet cells for GET /v3/documents/facets (relaton-api-js#359).
//
// The no-`q` facet answer is a set of group-bys over documents_search
// (publisher, doctype, flavor, year, and the availability fold over every
// flavor present). Reading the table once per dimension cost ~5.2M rows
// (~1.5 s) unfiltered and ~1.35M rows (~0.7 s) under a doctype filter on the
// 1.3M-row corpus. The cells table (migration 0029) holds the count of every
// distinct (flavor, year, doctype, publisher) combination — ~4.8k rows live —
// kept current by the table's sync triggers, so the route reads the cells of
// its filter and aggregates them here.
//
// A database that predates migration 0029 has no cells table: readFacetCells
// answers null and the route falls back to the group-by queries, which answer
// the same facets from documents_search.

import { availabilityFacet, type Availability } from "./availability";

export interface FacetFilters {
  flavor?: string;
  year?: number;
  doctype?: string;
}

export interface FacetCell {
  flavor: string;
  year: number;
  doctype: string;
  publisher: string;
  n: number;
}

export interface FacetValue {
  value: string;
  n: number;
}

export interface YearFacetValue {
  value: number;
  n: number;
}

export interface DocumentFacets {
  publisher: FacetValue[];
  doctype: FacetValue[];
  flavor: FacetValue[];
  year: YearFacetValue[];
  availability: { value: Availability; n: number }[];
}

// The cells table cannot hold NULL in its primary key: an absent year,
// doctype or publisher is stored as 0 / '' (migration 0029).
export const FACET_CELL_NO_YEAR = 0;
export const FACET_CELL_NO_TEXT = "";

/** The facet dimensions the route reports, cut to this many values. */
export const FACET_DIM_LIMIT = 15;

/** The cells of one filter: every cell of documents_facet_cells matching it. */
export function facetCellsQuery(filters: FacetFilters): { sql: string; binds: (string | number)[] } {
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  if (filters.flavor) conditions.push(`flavor = ${bind(filters.flavor)}`);
  if (filters.year) conditions.push(`year = ${bind(filters.year)}`);
  if (filters.doctype) conditions.push(`doctype = ${bind(filters.doctype)}`);
  const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
  return {
    sql: `SELECT flavor, year, doctype, publisher, n FROM documents_facet_cells${where}`,
    binds,
  };
}

function missingCellsTable(error: unknown): boolean {
  return /no such table/i.test(String(error));
}

/**
 * The cells of the filter, or null when the database has no cells table (a
 * schema older than migration 0029 — the route then answers from
 * documents_search directly).
 */
export async function readFacetCells(db: D1Database, filters: FacetFilters): Promise<FacetCell[] | null> {
  const query = facetCellsQuery(filters);
  try {
    const { results } = await db.prepare(query.sql).bind(...query.binds).all<FacetCell>();
    return results ?? [];
  } catch (error) {
    if (missingCellsTable(error)) return null;
    throw error;
  }
}

function rankCounts<K extends string | number>(counts: Map<K, number>): { value: K; n: number }[] {
  return [...counts.entries()]
    .map(([value, n]) => ({ value, n }))
    .sort((a, b) => b.n - a.n || String(a.value).localeCompare(String(b.value)));
}

/**
 * The facet answer from the matching cells: per-dimension counts (each cut to
 * the top FACET_DIM_LIMIT, the flavor facet from every flavor present because
 * the availability facet is a fold of all of them), sorted by count then
 * value. The sentinels of the cells table read back as absent values, the
 * same rows the group-by queries exclude with `IS NOT NULL`.
 */
export function aggregateFacetCells(cells: FacetCell[]): DocumentFacets {
  const flavor = new Map<string, number>();
  const doctype = new Map<string, number>();
  const year = new Map<number, number>();
  const publisher = new Map<string, number>();
  const bump = <K extends string | number>(map: Map<K, number>, key: K, n: number): void => {
    map.set(key, (map.get(key) ?? 0) + n);
  };
  for (const cell of cells) {
    if (!cell.n) continue;
    bump(flavor, cell.flavor, cell.n);
    if (cell.doctype !== FACET_CELL_NO_TEXT) bump(doctype, cell.doctype, cell.n);
    if (cell.year !== FACET_CELL_NO_YEAR) bump(year, cell.year, cell.n);
    if (cell.publisher !== FACET_CELL_NO_TEXT) bump(publisher, cell.publisher, cell.n);
  }
  const flavorCounts = rankCounts(flavor);
  return {
    publisher: rankCounts(publisher).slice(0, FACET_DIM_LIMIT),
    doctype: rankCounts(doctype).slice(0, FACET_DIM_LIMIT),
    flavor: flavorCounts.slice(0, FACET_DIM_LIMIT),
    year: rankCounts(year).slice(0, FACET_DIM_LIMIT),
    availability: availabilityFacet(flavorCounts),
  };
}
