// The facet queries of GET /v3/documents/facets (relaton-api-js#359).
//
// A q-less facet answer is a GROUP BY over the whole documents_search
// projection under an optional flavor/year/doctype filter: four group-bys
// that read 5.3 M rows unfiltered (~1.5 s live) and 449k rows for
// ?doctype=standard (~0.7 s). Those counts are materialised in
// documents_search_facet_counts (migration 0029) — one row per distinct
// (flavor, year, doctype, publisher) combination, maintained by triggers on
// documents_search — so the answer reads a few thousand rows and equals the
// projection's counts exactly. A `q` facet still groups documents_search:
// the text match is dynamic and has no materialised form.
import { textCondition } from "./collection_search";

export interface FacetQueryFilters {
  q?: string;
  flavor?: string;
  year?: number;
  doctype?: string;
}

/** A facet query and its bound parameters. */
export interface FacetSql {
  sql: string;
  binds: (string | number)[];
}

/** The facet dimensions /v3/documents/facets answers, in response order. */
export const FACET_QUERY_DIMENSIONS = ["publisher", "doctype", "year", "flavor"] as const;
export type FacetDimension = (typeof FACET_QUERY_DIMENSIONS)[number];

// Each dimension is cut to this many values; the flavor facet keeps every
// flavour present because the availability facet folds them all.
export const FACET_DIMENSION_LIMIT = 15;

/**
 * The count query of one facet dimension under the route's filters. With no
 * `q`, it reads the materialised counts table; with a `q`, the projection
 * under the same text condition the collection search uses.
 */
export function facetCountSql(
  filters: FacetQueryFilters,
  column: FacetDimension,
  limit: number | null = FACET_DIMENSION_LIMIT,
): FacetSql {
  const binds: (string | number)[] = [];
  const bind = (value: string | number): string => `?${binds.push(value)}`;
  const conditions: string[] = [];
  if (filters.flavor) conditions.push(`flavor = ${bind(filters.flavor)}`);
  if (filters.year) conditions.push(`year = ${bind(filters.year)}`);
  if (filters.doctype) conditions.push(`doctype = ${bind(filters.doctype)}`);
  const materialised = filters.q === undefined;
  if (filters.q) conditions.push(textCondition(filters.q, bind, "documents_search"));
  conditions.push(`${column} IS NOT NULL`);
  const source = materialised ? "documents_search_facet_counts" : "documents_search";
  const count = materialised ? "SUM(n)" : "COUNT(*)";
  return {
    sql: `SELECT ${column} AS value, ${count} AS n FROM ${source} WHERE ${conditions.join(" AND ")} GROUP BY +${column} ORDER BY n DESC${limit === null ? "" : ` LIMIT ${limit}`}`,
    binds,
  };
}
