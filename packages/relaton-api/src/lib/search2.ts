// Query engine over documents_search (migration 0009) — the storage-v2
// projection of the v1 documents table. Same search semantics (filters,
// FTS with LIKE fallback, facets, sorting), pubid-aware lookup, and the
// collection/entry/home reads the cloud store needs.
import { canonicalize, yearOf } from "../pubid/index.ts";
import { lastPublisherKey, normKey, undatedKey } from "../pubid/keys.ts";
import { lanesFor, placeholders, type LaneProbe } from "../pubid/lanes.ts";
import { fuseLanes, LANE_CANDIDATES, RANK_CONTRACT, type RankedLanes } from "./rank";
export { LANE_CANDIDATES };
import { identifierCandidateRows } from "./resolve";
import { pageRealizationFlavorsByKey, realizationFlavorsColumn } from "./realizations";
import { availabilityCounts, availabilityOf, availabilityWhere, type Availability } from "./availability";
import { ftsPhrase, ftsTokenExpression } from "./collection_search";
import { supplementRows } from "./supplement_match";
import type { PhaseTimings } from "./timing";

// Build an FTS5 MATCH string from free text: alphanumeric tokens, prefix
// matched, ANDed ("ISO 9001" → `iso* AND 9001*`). Returns "" when the
// query has no usable tokens, or when abstract-only mode needs the LIKE
// fallback (column-filtered prefixes match too narrowly here). An
// unpopulated index yields zero rows, so ftsReady gates this path. The
// expression is not column-filtered: it matches docid, title, abstract and
// other_titles (migration 0027, relaton-api-js#369).
export function ftsMatch(q: string, abstractOnly = false): string {
  const expr = ftsTokenExpression(q);
  if (!expr) return "";
  return abstractOnly ? `{abstract}: (${expr})` : expr;
}

export interface SearchRowV2 {
  key: string;
  flavor: string;
  file: string;
  docid: string | null;
  title: string | null;
  year: number | null;
  doctype: string | null;
  status: string | null;
  abstract: string | null;
  norm: string;
  undated_norm: string;
  allparts_norm: string;
  publisher: string | null;
  number: string | null;
  part: string | null;
  edition: string | null;
}

export interface SearchParamsV2 {
  semantic?: boolean;
  q?: string;
  inAbstract?: boolean;
  flavor?: string;
  doctype?: string;
  status?: string;
  publisher?: string;
  number?: string;
  part?: string;
  edition?: string;
  yearFrom?: number | null;
  yearTo?: number | null;
  sort?: "relevance" | "year_desc" | "year_asc" | "docid";
  page?: number;
  size?: number;
}

export interface SearchHitV2 {
  key: string;
  flavor: string;
  file: string;
  docid: string | null;
  year: number | null;
  doctype: string | null;
  status: string | null;
  title: string | null;
  norm: string;
}

export interface FacetCountsV2 {
  [dimension: string]: { value: string; count: number }[];
}

export interface SearchResultV2 {
  items: SearchHitV2[];
  total: number;
  page: number;
  size: number;
  hasPrev: boolean;
  hasNext: boolean;
  facets: FacetCountsV2;
}

// Entry URL key for a dataset file: the manifest/entry address space is
// the file without its extension and without the data/ prefix (the same
// space the v1 r2_key shape produced).
export function entryKeyOf(file: string): string {
  return file.replace(/^data\//, "").replace(/\.(ya?ml|json|xml)$/i, "");
}

function buildWhere(
  p: SearchParamsV2,
  opts: { scopeFlavor?: string } = {},
  useFts = false,
): { where: string; bind: unknown[] } {
  const clauses: string[] = [];
  const bind: unknown[] = [];
  const push = (clause: string, ...values: unknown[]) => {
    clauses.push(clause);
    bind.push(...values);
  };

  if (opts.scopeFlavor) push("flavor = ?", opts.scopeFlavor);
  else if (p.flavor) push("flavor = ?", p.flavor);
  if (p.doctype) push("doctype = ?", p.doctype);
  if (p.status) push("status = ?", p.status);
  if (p.publisher) push("publisher = ? COLLATE NOCASE", p.publisher);
  // Prefix, not equality: dataset numbers carry their edition suffixes
  // ("802.3-2022"), and a user-typed "802.3" should hit every edition.
  if (p.number) push("number LIKE ?", `${p.number}%`);
  if (p.part) push("part = ? COLLATE NOCASE", p.part);
  if (p.edition) push("edition = ? COLLATE NOCASE", p.edition);
  if (p.yearFrom != null) push("year >= ?", p.yearFrom);
  if (p.yearTo != null) push("year <= ?", p.yearTo);
  if (p.q) {
    const match = useFts ? ftsMatch(p.q, p.inAbstract === true) : "";
    if (match) {
      push("rowid IN (SELECT rowid FROM documents_search_fts WHERE documents_search_fts MATCH ?)", match);
    } else {
      const like = `%${p.q}%`;
      if (p.inAbstract) push("(docid LIKE ? OR title LIKE ? OR other_titles LIKE ? OR norm LIKE ? OR undated_norm LIKE ? OR abstract LIKE ?)", like, like, like, like, like, like);
      else push("(docid LIKE ? OR title LIKE ? OR other_titles LIKE ? OR norm LIKE ? OR undated_norm LIKE ?)", like, like, like, like, like);
    }
  }

  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", bind };
}

export async function facetFor(
  db: D1Database,
  dimension: string,
  textWhere: { where: string; bind: unknown[] },
): Promise<{ value: string; count: number }[]> {
  const notNull = `${textWhere.where ? textWhere.where + " AND " : "WHERE "}${dimension} IS NOT NULL`;
  const { results } = await db.prepare(
    `SELECT ${dimension} AS value, COUNT(*) AS count FROM documents_search ${notNull}
     GROUP BY +${dimension} ORDER BY count DESC LIMIT 12`,
  ).bind(...textWhere.bind).all<{ value: string; count: number }>();
  return (results ?? []).map((r) => ({ value: r.value, count: r.count }));
}

// Hybrid search (v2): keyword results fused with semantic neighbours by
// reciprocal-rank fusion on the first page. Vectors carry { key, flavor }
// metadata (written by /admin/embed-search); an empty vector index simply
// degrades to keyword-only.
export async function hybridSearch(
  db: D1Database,
  env: { AI: Ai; VECTORIZE: VectorizeIndex } | undefined,
  params: SearchParamsV2,
  opts: { scopeFlavor?: string } = {},
): Promise<SearchResultV2> {
  const result = await searchDocuments(db, params, opts);
  const size = Math.min(100, Math.max(10, params.size ?? 25));
  if (!env || !params.q || !params.semantic || (params.page ?? 0) > 0 || result.items.length === 0) {
    return result;
  }
  const { semanticSearchV2, fuseRankings } = await import("./semantic");
  const hits = await semanticSearchV2(env, params.q, 50);
  if (!hits.length) return result;

  const { where, bind } = buildWhere(
    {
      flavor: params.flavor,
      doctype: params.doctype,
      status: params.status,
      yearFrom: params.yearFrom,
      yearTo: params.yearTo,
    },
    opts,
  );
  const placeholders = hits.map(() => "?").join(",");
  const { results } = await db.prepare(
    `SELECT key, flavor, file, docid, year, doctype, status, title, norm
     FROM documents_search WHERE key IN (${placeholders})${where ? ` AND ${where.replace(/^WHERE /, "")}` : ""}`,
  ).bind(...hits.map((h) => h.key), ...bind).all<SearchHitV2>();

  const byKey = new Map((results ?? []).map((r) => [r.key, r]));
  const secondary = hits.flatMap((h) => {
    const row = byKey.get(h.key);
    return row && !result.items.some((i) => i.key === row.key) ? [row] : [];
  });
  const fused = fuseRankings(
    result.items.map((i) => ({ ...i, id: i.key })),
    secondary.map((i) => ({ ...i, id: i.key })),
  ).slice(0, size);
  return { ...result, items: fused.map(({ id: _id, ...row }) => row) };
}

// --- Ranked search (issue #179) -----------------------------------------
// GET /v3/search under the rank contract (lib/rank, docs/search-rank-
// contract.md). Every lane reads documents_search with the same filter
// clause, so a filter never drops out of one lane; the semantic lane
// cannot filter at query time and is filtered in the hydrate step instead.

// How many raw FTS matches a lane takes before it scores or orders anything
// (relaton-api-js#402): see LANE_CANDIDATES in lib/rank.

/**
 * The keyword lane's SQL: `bm25()` over at most LANE_CANDIDATES raw matches
 * (the first matches of the FTS scan; for a filtered query the first matches
 * that pass the filter, joined before the candidate limit), then the top
 * `depth` joined to documents_search (relaton-api-js#249, #402). The snippet
 * of column 3 (other_titles) is the highlight when the match is in an
 * other-language title (#369).
 */
export function keywordLaneSql(filterSql: string, depth: number): string {
  // The stored realization flavours ride the same statement (relaton-api-js#359):
  // a correlated scalar subquery, applied to the ranked top `depth` rows only
  // (the filtered form wraps the ranking so the subquery never runs for the
  // LANE_CANDIDATES candidates).
  return filterSql
    ? `SELECT top.key, top.flavor, top.docid, top.title, top.year, top.doctype, top.status, top.hl_other,
              (SELECT GROUP_CONCAT(r.flavor) FROM document_realizations r WHERE r.key = top.key) AS realization_flavors
       FROM (
         SELECT key, flavor, docid, title, year, doctype, status, hl_other, score
         FROM (
           SELECT s0.key AS key, s0.flavor AS flavor, s0.docid AS docid, s0.title AS title,
                  s0.year AS year, s0.doctype AS doctype, s0.status AS status,
                  bm25(documents_search_fts) AS score,
                  snippet(documents_search_fts, 3, '<mark>', '</mark>', '…', 12) AS hl_other
           FROM documents_search_fts JOIN documents_search s0 ON s0.rowid = documents_search_fts.rowid
           WHERE documents_search_fts MATCH ?${filterSql}
           LIMIT ${LANE_CANDIDATES}
         ) ORDER BY score LIMIT ${depth}
       ) top`
    : `SELECT s.key, s.flavor, s.docid, s.title, s.year, s.doctype, s.status, f.hl_other,
              ${realizationFlavorsColumn("s")}
       FROM (
         SELECT rid, score, hl_other FROM (
           SELECT rowid AS rid, bm25(documents_search_fts) AS score,
                  snippet(documents_search_fts, 3, '<mark>', '</mark>', '…', 12) AS hl_other
           FROM documents_search_fts
           WHERE documents_search_fts MATCH ?
           LIMIT ${LANE_CANDIDATES}
         ) ORDER BY score LIMIT ${depth}
       ) f JOIN documents_search s ON s.rowid = f.rid
       ORDER BY f.score`;
}

/**
 * The trigram lane's SQL: the first `depth` matches of the trigram phrase in
 * FTS match order, joined to documents_search. Highlights come from the
 * display columns only (0 docid, 1 title): column 2 is the internal
 * normalized key, never shown to a reader. There is no `ORDER BY rank`: FTS5
 * rank initialises trigram term statistics over the whole index on every
 * query (tens of ms even for a handful of rows) and scored every match
 * before LIMIT for common terms (relaton-api-js#314, #402). A filter joins
 * before the limit so the first `depth` filtered matches are kept.
 */
export function trigramLaneSql(filterSql: string, depth: number): string {
  return filterSql
    ? `SELECT top.key, top.flavor, top.docid, top.title, top.year, top.hl_docid, top.hl_title,
              (SELECT GROUP_CONCAT(r.flavor) FROM document_realizations r WHERE r.key = top.key) AS realization_flavors
       FROM (
         SELECT s0.key AS key, s0.flavor AS flavor, s0.docid AS docid, s0.title AS title, s0.year AS year,
                snippet(documents_search_trigram, 0, '<mark>', '</mark>', '…', 12) AS hl_docid,
                snippet(documents_search_trigram, 1, '<mark>', '</mark>', '…', 12) AS hl_title
         FROM documents_search_trigram JOIN documents_search s0 ON s0.rowid = documents_search_trigram.rowid
         WHERE documents_search_trigram MATCH ?${filterSql}
         LIMIT ${depth}
       ) top`
    : `SELECT s.key, s.flavor, s.docid, s.title, s.year, f.hl_docid, f.hl_title,
              ${realizationFlavorsColumn("s")}
       FROM (
         SELECT rowid AS rid,
                snippet(documents_search_trigram, 0, '<mark>', '</mark>', '…', 12) AS hl_docid,
                snippet(documents_search_trigram, 1, '<mark>', '</mark>', '…', 12) AS hl_title
         FROM documents_search_trigram
         WHERE documents_search_trigram MATCH ?
         LIMIT ${depth}
       ) f JOIN documents_search s ON s.rowid = f.rid`;
}

/**
 * The facet rows of a filtered search: the unfiltered keyword lane's top
 * `depth` rows (the same bounded candidates, relaton-api-js#249, #402).
 */
export function keywordFacetSql(depth: number): string {
  return `SELECT s.flavor, s.doctype, s.status FROM (
            SELECT rid, score FROM (
              SELECT rowid AS rid, bm25(documents_search_fts) AS score
              FROM documents_search_fts
              WHERE documents_search_fts MATCH ?
              LIMIT ${LANE_CANDIDATES}
            ) ORDER BY score LIMIT ${depth}
          ) f JOIN documents_search s ON s.rowid = f.rid`;
}

export interface RankedParams {
  q: string;
  flavor?: string;
  doctype?: string;
  status?: string;
  year?: number | null;
  /** Only documents of this availability level (a flavour class, lib/availability). */
  availability?: Availability;
  /** Opt-in: only `true` runs the semantic lane; it needs the AI + VECTORIZE bindings. */
  semantic?: boolean;
  limit: number;
  offset: number;
}

export interface RankedHit {
  key: string;
  flavor: string;
  docid: string | null;
  title: string | null;
  year: number | null;
  score: number;
  pinned: boolean;
  lanes: RankedLanes;
  highlight?: string;
  realizations?: string[];
  availability?: Availability;
}

export interface RankedResult {
  items: RankedHit[];
  /** True when the semantic lane ran and answered. */
  semantic: boolean;
  /** Offset of the next page inside the window, or null at its end. */
  nextOffset: number | null;
  facets: FacetCountsV2;
}

interface HydratedRow {
  key: string;
  flavor: string;
  docid: string | null;
  title: string | null;
  year: number | null;
  /** GROUP_CONCAT of the stored realization flavours; absent when the row's
   * query did not carry the column (relaton-api-js#359). */
  realization_flavors?: string | null;
}

// D1 caps a statement at 100 bound parameters.
const HYDRATE_CHUNK = 80;

// The keyword lane carries the facet dimensions of its hits.
interface KeywordRow extends HydratedRow {
  doctype: string | null;
  status: string | null;
  /** The other_titles snippet of the keyword lane (a `<mark>` when it matched there). */
  hl_other?: string | null;
}

function filterClause(p: RankedParams, alias: string): { sql: string; bind: unknown[] } {
  const parts: string[] = [];
  const bind: unknown[] = [];
  if (p.flavor) { parts.push(`${alias}.flavor = ?`); bind.push(p.flavor); }
  if (p.doctype) { parts.push(`${alias}.doctype = ?`); bind.push(p.doctype); }
  if (p.status) { parts.push(`${alias}.status = ?`); bind.push(p.status); }
  if (p.year != null) { parts.push(`${alias}.year = ?`); bind.push(p.year); }
  if (p.availability) {
    const level = availabilityWhere(p.availability, `${alias}.flavor`);
    parts.push(level.sql);
    bind.push(...level.bind);
  }
  return { sql: parts.map((x) => ` AND ${x}`).join(""), bind };
}

export async function rankedSearch(
  db: D1Database,
  env: { AI: Ai; VECTORIZE: VectorizeIndex } | undefined,
  p: RankedParams,
  timings?: PhaseTimings,
): Promise<RankedResult> {
  const q = p.q.trim();
  const depth = RANK_CONTRACT.depth;
  const filter = filterClause(p, "s");
  const match = ftsMatch(q);
  const hasTrigram = q.length >= 3;
  const dims = ["flavor", "doctype", "status"] as const;
  const textOnly = buildWhere({ q }, {}, match.length > 0);
  const filterS0 = filterClause(p, "s0");

  // Run all D1 lanes (keyword, trigram, facets) in one batch in parallel with
  // the batched identity lanes and optional semantic lane (relaton-api-js#214).
  // Each lane scores or orders at most LANE_CANDIDATES matches
  // (relaton-api-js#402).
  const batchStmts: D1PreparedStatement[] = [];
  const kwIdx = match
    ? batchStmts.push(
        db.prepare(keywordLaneSql(filterS0.sql, depth)).bind(match, ...(filter.sql ? filterS0.bind : [])),
      ) - 1
    : -1;
  const triIdx = hasTrigram
    ? batchStmts.push(
        db.prepare(trigramLaneSql(filterS0.sql, depth)).bind(ftsPhrase(q), ...(filter.sql ? filterS0.bind : [])),
      ) - 1
    : -1;
  const facetStart = batchStmts.length;
  let facetIdx = -1;
  let availabilityFacetIdx = -1;
  if (match) {
    // Facets count the keyword-lane hits (the unfiltered top `depth` rows),
    // not a scan of every match (relaton-api-js#249). Without filters the
    // keyword lane rows already are that list; a filtered query asks for
    // the unfiltered hit list separately — the same bounded candidate query
    // as the unfiltered keyword lane (relaton-api-js#402).
    if (filter.sql) {
      facetIdx = batchStmts.push(db.prepare(keywordFacetSql(depth)).bind(match)) - 1;
    }
  } else {
    for (const dim of dims) {
      const notNull = `${textOnly.where ? textOnly.where + " AND " : "WHERE "}${dim} IS NOT NULL`;
      batchStmts.push(
        db.prepare(
          `SELECT ${dim} AS value, COUNT(*) AS count FROM documents_search ${notNull}
           GROUP BY +${dim} ORDER BY count DESC LIMIT 12`,
        ).bind(...textOnly.bind),
      );
    }
    // Availability is a flavour class (lib/availability): count every
    // flavour present, then fold — the top-12 flavor facet cannot be folded.
    availabilityFacetIdx = batchStmts.push(
      db.prepare(
        `SELECT flavor AS value, COUNT(*) AS count FROM documents_search
         ${textOnly.where ? textOnly.where + " AND " : "WHERE "}flavor IS NOT NULL
         GROUP BY +flavor`,
      ).bind(...textOnly.bind),
    ) - 1;
  }

  const [idRows, batchRes, semantic] = await Promise.all([
    identifierCandidateRows(db, q, timings, { realizations: true }),
    db.batch(batchStmts),
    (async (): Promise<string[]> => {
      if (!env || p.semantic !== true) return [];
      const run = async (): Promise<string[]> => {
        const { semanticSearchV2 } = await import("./semantic");
        return (await semanticSearchV2(env, q, depth)).map((h) => h.key);
      };
      // The semantic lane's own duration in Server-Timing (relaton-api-js#383).
      return timings ? await timings.measure("semantic", run) : await run();
    })(),
  ]);
  timings?.d1(batchRes);

  const rows = new Map<string, HydratedRow>();
  const keyword: string[] = [];
  const highlights = new Map<string, string>();
  if (kwIdx >= 0) {
    for (const r of (batchRes[kwIdx]?.results ?? []) as KeywordRow[]) {
      keyword.push(r.key);
      rows.set(r.key, r);
      if (r.hl_other && r.hl_other.includes("<mark>")) highlights.set(r.key, r.hl_other);
    }
  }

  const trigram: string[] = [];
  if (triIdx >= 0) {
    type TriRow = HydratedRow & { hl_docid: string | null; hl_title: string | null };
    for (const r of (batchRes[triIdx]?.results ?? []) as TriRow[]) {
      trigram.push(r.key);
      if (!rows.has(r.key)) {
        rows.set(r.key, {
          key: r.key, flavor: r.flavor, docid: r.docid, title: r.title, year: r.year,
          realization_flavors: r.realization_flavors ?? null,
        });
      }
      const highlight = [r.hl_docid, r.hl_title].find((h) => h?.includes("<mark>"));
      if (highlight && !highlights.has(r.key)) highlights.set(r.key, highlight);
    }
  }

  const identifier = idRows.map(({ row, tier }) => ({ key: row.key, flavor: row.flavor, tier }));
  const needsFilterHydrate = Boolean(p.doctype || p.status);
  const toHydrate: string[] = [];
  if (needsFilterHydrate) {
    for (const { row } of idRows) {
      if (!rows.has(row.key)) toHydrate.push(row.key);
    }
  } else {
    for (const { row } of idRows) {
      if (p.flavor && row.flavor !== p.flavor) continue;
      if (p.year != null && row.year !== p.year) continue;
      if (p.availability && availabilityOf(row.flavor) !== p.availability) continue;
      if (!rows.has(row.key)) rows.set(row.key, row);
    }
  }
  for (const k of semantic) {
    if (!rows.has(k)) toHydrate.push(k);
  }

  // Only hydrate keys not already returned by keyword/trigram/identity lanes.
  const uniqueHydrate = [...new Set(toHydrate)];
  if (uniqueHydrate.length) {
    const hydrateFilter = filterClause(p, "documents_search");
    const hydrateStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < uniqueHydrate.length; i += HYDRATE_CHUNK) {
      const chunk = uniqueHydrate.slice(i, i + HYDRATE_CHUNK);
      hydrateStmts.push(
        db.prepare(
          `SELECT key, flavor, docid, title, year, ${realizationFlavorsColumn("documents_search")} FROM documents_search
           WHERE key IN (${chunk.map(() => "?").join(", ")})${hydrateFilter.sql}`,
        ).bind(...chunk, ...hydrateFilter.bind),
      );
    }
    const hydrated = await db.batch<HydratedRow>(hydrateStmts);
    timings?.d1(hydrated);
    for (const res of hydrated) {
      for (const r of res.results ?? []) rows.set(r.key, r);
    }
  }

  const kept = (keys: string[]) => keys.filter((k) => rows.has(k));

  const fused = fuseLanes(
    {
      identifier: identifier.filter((i) => rows.has(i.key)),
      keyword: kept(keyword),
      trigram: kept(trigram),
      semantic: kept(semantic),
    },
    { yearOf: (k) => rows.get(k)?.year ?? null },
  );

  const pageHits = fused.slice(p.offset, p.offset + p.limit);
  // The stored realization flavours came with the lane rows (relaton-api-js#359):
  // only co-published Work keys need the sibling lookup, so most pages add no
  // D1 round trip after the lane batch.
  const pageKeys = pageHits.map((h) => ({ key: h.key, flavor: rows.get(h.key)!.flavor }));
  const prefetched = new Map(pageHits.map((h) => [h.key, rows.get(h.key)!.realization_flavors]));
  const realizationsByKey = await (timings
    ? timings.measure("realizations", () => pageRealizationFlavorsByKey(db, pageKeys, prefetched, timings))
    : pageRealizationFlavorsByKey(db, pageKeys, prefetched));
  const items = pageHits.map((h): RankedHit => {
    const row = rows.get(h.key)!;
    const hit: RankedHit = {
      key: h.key, flavor: row.flavor, docid: row.docid, title: row.title, year: row.year,
      score: Number(h.score.toFixed(6)), pinned: h.pinned, lanes: h.lanes,
      availability: availabilityOf(row.flavor),
    };
    const highlight = highlights.get(h.key);
    if (highlight) hit.highlight = highlight;
    const realizations = realizationsByKey.get(h.key);
    if (realizations) hit.realizations = realizations;
    return hit;
  });

  const facets: FacetCountsV2 = match
    ? keywordFacets(
        ((filter.sql ? batchRes[facetIdx]?.results : batchRes[kwIdx]?.results) ?? []) as {
          flavor: string | null; doctype: string | null; status: string | null;
        }[],
      )
    : {
        ...Object.fromEntries(
          dims.map((dim, i) => [
            dim,
            ((batchRes[facetStart + i]?.results ?? []) as { value: string; count: number }[])
              .map((r) => ({ value: r.value, count: r.count })),
          ]),
        ),
        availability: availabilityCounts(
          (batchRes[availabilityFacetIdx]?.results ?? []) as { value: string; count: number }[],
        ),
      };

  const end = p.offset + p.limit;
  return { items, semantic: semantic.length > 0, nextOffset: end < fused.length ? end : null, facets };
}

// The keyword-hit facets: count the top `depth` keyword matches by the three
// dimensions, cut to the top 12 per dimension. Availability is folded from
// the same rows' flavours.
function keywordFacets(
  rows: { flavor: string | null; doctype: string | null; status: string | null }[],
): FacetCountsV2 {
  const dims = ["flavor", "doctype", "status"] as const;
  const counts = new Map<string, Map<string, number>>(dims.map((d) => [d, new Map<string, number>()]));
  for (const row of rows) {
    for (const dim of dims) {
      const value = row[dim];
      if (value == null) continue;
      const map = counts.get(dim)!;
      map.set(value, (map.get(value) ?? 0) + 1);
    }
  }
  return {
    ...Object.fromEntries(
      dims.map((dim) => [
        dim,
        [...counts.get(dim)!.entries()]
          .map(([value, count]) => ({ value, count }))
          .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
          .slice(0, 12),
      ]),
    ),
    availability: availabilityCounts(
      rows.flatMap((row) => (row.flavor == null ? [] : [{ value: row.flavor, count: 1 }])),
    ),
  };
}

export async function searchDocuments(
  db: D1Database,
  params: SearchParamsV2,
  opts: { scopeFlavor?: string } = {},
): Promise<SearchResultV2> {
  const page = Math.max(0, params.page ?? 0);
  const size = Math.min(100, Math.max(10, params.size ?? 25));
  const useFts = params.q ? await ftsReady(db) : false;
  const { where, bind } = buildWhere(params, opts, useFts);
  const sort = params.sort ?? "relevance";

  let order: string;
  const orderBind: unknown[] = [];
  if (sort === "relevance" && params.q) {
    order = `CASE WHEN docid = ? THEN 0 WHEN docid LIKE ? THEN 1 ELSE 2 END, year DESC, docid ASC`;
    orderBind.push(params.q, `${params.q}%`);
  } else {
    order = SORTS[sort] ?? "year DESC, docid ASC";
  }

  const textOnly = buildWhere(
    { q: params.q, yearFrom: params.yearFrom, yearTo: params.yearTo },
    opts,
    useFts,
  );
  const facetDims = opts.scopeFlavor ? (["doctype", "status"] as const) : (["flavor", "doctype", "status"] as const);
  const stmts: D1PreparedStatement[] = [
    db.prepare(`SELECT COUNT(*) AS n FROM documents_search ${where}`).bind(...bind),
    db
      .prepare(
        `SELECT key, flavor, file, docid, year, doctype, status, title, norm
         FROM documents_search ${where} ORDER BY ${order} LIMIT ${size + 1} OFFSET ${page * size}`,
      )
      .bind(...bind, ...orderBind),
    ...facetDims.map((dim) => {
      const notNull = `${textOnly.where ? textOnly.where + " AND " : "WHERE "}${dim} IS NOT NULL`;
      return db
        .prepare(
          `SELECT ${dim} AS value, COUNT(*) AS count FROM documents_search ${notNull}
           GROUP BY +${dim} ORDER BY count DESC LIMIT 12`,
        )
        .bind(...textOnly.bind);
    }),
  ];
  const batchRes = typeof db.batch === "function"
    ? await db.batch(stmts)
    : await Promise.all(stmts.map((s) => s.all()));
  const total = ((batchRes[0]?.results?.[0] as { n?: number } | undefined)?.n) ?? 0;
  const rows = (batchRes[1]?.results ?? []) as SearchHitV2[];
  const items = rows.slice(0, size);
  const facets: FacetCountsV2 = {};
  facetDims.forEach((dim, idx) => {
    facets[dim] = ((batchRes[2 + idx]?.results ?? []) as { value: string; count: number }[]).map((r) => ({
      value: r.value,
      count: r.count,
    }));
  });

  return { items, total, page, size, hasPrev: page > 0, hasNext: rows.length > size, facets };
}

const SORTS: Record<string, string> = {
  year_desc: "year DESC, docid ASC",
  year_asc: "year ASC, docid ASC",
  docid: "docid ASC",
};

export async function ftsReady(db: D1Database): Promise<boolean> {
  try {
    const row = await db.prepare("SELECT rowid FROM documents_search_fts LIMIT 1").first();
    return row !== null;
  } catch {
    return false;
  }
}

// Pubid-aware lookup (the v1 findDocument semantics) over documents_search,
// falling back to the dataset tokens in doc_keys.
export interface LookupOptionsV2 {
  code: string;
  year?: number | null;
  allParts?: boolean | null;
}

export interface FoundDocument extends SearchRowV2 {}

export async function findDocument(
  db: D1Database,
  opts: LookupOptionsV2,
): Promise<FoundDocument | null> {
  const keys = [normKey(opts.code)];
  const canon = canonicalize(opts.code);
  if (canon) {
    const canonKey = normKey(canon);
    if (!keys.includes(canonKey)) keys.push(canonKey);
  }
  const probeKeys = keys.flatMap((k) => [k, lastPublisherKey(k)])
    .filter((k, i, all) => k.length > 2 && all.indexOf(k) === i);
  if (!probeKeys.length) return null;

  const parsedYear = Number(yearOf(opts.code));
  const refYear = Number.isFinite(parsedYear) ? parsedYear : null;

  for (const k of probeKeys) {
    const row = await matchByNorm(db, k, opts, refYear);
    if (row) return row;
  }

  for (const k of probeKeys) {
    const row = await db
      .prepare(
        `SELECT s.* FROM documents_search AS s JOIN doc_keys AS t ON t.document = s.key
         WHERE t.key = ?1 ORDER BY s.year DESC, s.key ASC LIMIT 1`,
      )
      .bind(k)
      .first<SearchRowV2>();
    if (row) return row;
  }

  return matchByLanes(db, await lanesFor(opts.code), opts, refYear);
}

async function matchByLanes(
  db: D1Database,
  lanes: LaneProbe,
  opts: LookupOptionsV2,
  refYear: number | null,
): Promise<SearchRowV2 | null> {
  if (lanes.dated.length) {
    const r = await db
      .prepare(
        `SELECT * FROM documents_search WHERE norm IN (${placeholders(lanes.dated)})
         ORDER BY year DESC, key ASC LIMIT 1`,
      )
      .bind(...lanes.dated)
      .first<SearchRowV2>();
    if (r) return r;
  }
  if (opts.allParts && lanes.allParts.length) {
    const r = await db
      .prepare(
        `SELECT * FROM documents_search WHERE allparts_norm IN (${placeholders(lanes.allParts)})
         ORDER BY year DESC, key ASC LIMIT 1`,
      )
      .bind(...lanes.allParts)
      .first<SearchRowV2>();
    if (r) return r;
  }
  if (!lanes.undated.length) return null;

  const year = refYear ?? opts.year ?? null;
  const undated = placeholders(lanes.undated);
  if (year) {
    const dated = placeholders(lanes.dated, lanes.undated.length + 2);
    const r = await db
      .prepare(
        `SELECT * FROM documents_search AS s WHERE s.undated_norm IN (${undated})
         AND (s.year = ?${lanes.undated.length + 1}${lanes.dated.length ? ` OR s.norm IN (${dated})` : ""})
         ORDER BY s.year DESC, s.key ASC LIMIT 1`,
      )
      .bind(...lanes.undated, year, ...lanes.dated)
      .first<SearchRowV2>();
    if (r) return r;
  }

  const row = await db
    .prepare(
      `SELECT * FROM documents_search AS s WHERE s.undated_norm IN (${undated})
       ORDER BY s.year DESC, s.key ASC LIMIT 1`,
    )
    .bind(...lanes.undated)
    .first<SearchRowV2>();
  if (row || !lanes.supplement) return row;
  return (await supplementRows(db, lanes.supplement))[0] ?? null;
}

async function matchByNorm(
  db: D1Database,
  k: string,
  opts: LookupOptionsV2,
  refYear: number | null,
): Promise<SearchRowV2 | null> {
  if (opts.allParts) {
    const r = await db
      .prepare(
        `SELECT * FROM documents_search WHERE allparts_norm = ?1 ORDER BY year DESC, key ASC LIMIT 1`,
      )
      .bind(k)
      .first<SearchRowV2>();
    if (r) return r;
  }

  const embeddedYear = k.match(/:(\d{4})/)?.[1] ?? (refYear ? String(refYear) : undefined);
  const year = embeddedYear ? Number(embeddedYear) : (opts.year ?? null);

  if (year) {
    const r = await db
      .prepare(
        `SELECT * FROM documents_search AS s WHERE s.undated_norm = ?1 AND (s.year = ?2 OR s.norm = ?3)
         ORDER BY s.year DESC, s.key ASC LIMIT 1`,
      )
      .bind(undatedKey(k), year, k)
      .first<SearchRowV2>();
    if (r) return r;
  }

  return db
    .prepare(
      `SELECT * FROM documents_search AS s WHERE s.undated_norm = ?1
       ORDER BY s.year DESC, s.key ASC LIMIT 1`,
    )
    .bind(undatedKey(k))
    .first<SearchRowV2>();
}

// Cloud store reads over the v2 projection.
export interface EntryRowV2 {
  docid: string | null;
  file: string;
}

export async function findEntryRow(
  db: D1Database,
  collection: string,
  key: string,
): Promise<EntryRowV2 | null> {
  const bare = key.replace(/^data\//, "").replace(/\.(ya?ml|json|xml)$/i, "");
  // Dataset paths are slugs; a space-spelled key ("rfc 7231") still
  // resolves to the slugged file.
  const slugged = bare.replace(/\s+/g, "-");
  const candidates = [
    `data/${bare}.yaml`, `${bare}.yaml`, `data/${bare}.yml`, `${bare}.yml`,
    `data/${slugged}.yaml`, `${slugged}.yaml`, `data/${slugged}.yml`, `${slugged}.yml`,
  ];
  return db.prepare(
    `SELECT docid, file FROM documents_search WHERE flavor = ? AND file IN (${candidates.map(() => "?").join(", ")})`,
  ).bind(collection, ...candidates).first<EntryRowV2>();
}

// R2 blob key for a stored file — the same convention the ingest wrote
// (`<flavor>/<file without .yaml>`, holding bibdata XML).
export function blobKeyOf(flavor: string, file: string): string {
  return `${flavor}/${file.replace(/\.ya?ml$/i, "")}`;
}

export interface FlavorRowV2 {
  flavor: string;
  doc_count: number;
  last_modified: string | null;
  indexed_at: string;
}

export async function listFlavors(db: D1Database): Promise<FlavorRowV2[]> {
  const { results } = await db.prepare(
    "SELECT flavor, doc_count, last_modified, indexed_at FROM flavors_v2 ORDER BY flavor",
  ).all<FlavorRowV2>();
  return results ?? [];
}

export interface HomeFlavorRowV2 {
  flavor: string;
  doc_count: number;
  last_modified: string | null;
  indexed_at: string | null;
}

export async function homeFlavors(db: D1Database): Promise<HomeFlavorRowV2[]> {
  const { results } = await db.prepare(
    `SELECT s.flavor, COUNT(*) AS doc_count, MAX(f.last_modified) AS last_modified, MAX(f.indexed_at) AS indexed_at
     FROM documents_search AS s LEFT JOIN flavors_v2 AS f ON f.flavor = s.flavor
     GROUP BY s.flavor ORDER BY doc_count DESC`,
  ).all<HomeFlavorRowV2>();
  return results ?? [];
}
