import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import facetCellsSql from "../migrations/0029_documents_facet_cells.sql?raw";
import { aggregateFacetCells, FACET_DIM_LIMIT, readFacetCells, type FacetCell } from "../src/lib/facet_cells";
import { availabilityFacet } from "../src/lib/availability";
import { splitSqlStatements } from "./split-sql";

// Materialised facet cells (relaton-api-js#359): the no-q /v3/documents/facets
// answer reads documents_facet_cells (migration 0029), whose sync triggers
// follow every write to documents_search. The group-by queries remain the
// fallback and the reference the cells must agree with.

interface FacetsBody {
  facets: {
    publisher: { value: string; n: number }[];
    doctype: { value: string; n: number }[];
    flavor: { value: string; n: number }[];
    year: { value: number; n: number }[];
    availability: { value: string; n: number }[];
  };
}

const record = (key: string, idType: string, title: string, year: string | null): Record<string, unknown> => ({
  doctype: "standard",
  docidentifier: [{ content: key, type: idType, primary: true }],
  title: [{ content: title, type: "main", language: ["en"] }],
  ...(year ? { date: [{ type: "published", at: `${year}-01-01` }] } : {}),
});

const RECORDS: Record<string, { key: string; file: string; year: string | null; title: string }[]> = {
  iso: [
    { key: "ISO 9001:2015", file: "data/iso-9001-2015.yaml", year: "2015", title: "Quality management systems" },
    { key: "ISO 14001:2015", file: "data/iso-14001-2015.yaml", year: "2015", title: "Environmental management systems" },
    { key: "ISO 19115-1:2014", file: "data/iso-19115-1-2014.yaml", year: "2014", title: "Metadata" },
    { key: "ISO 6709", file: "data/iso-6709.yaml", year: null, title: "Geographic point location" },
  ],
  ietf: [
    { key: "RFC 8446", file: "data/rfc8446.yaml", year: "2018", title: "TLS 1.3" },
    { key: "RFC 8447", file: "data/rfc8447.yaml", year: "2018", title: "IANA Registries" },
  ],
  astm: [
    { key: "ASTM D4175-23A", file: "data/astm-d4175-23a.yaml", year: "2023", title: "Standard Terminology" },
  ],
};

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function ingest(flavor: string, rows: { key: string; file: string; data: Record<string, unknown> }[]): Promise<void> {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor,
      repo: `relaton/relaton-data-${flavor}`,
      final: true,
      rows: rows.map((d) => ({ key: d.key, file: d.file, data: d.data, keys: [d.key.replace(/\s+/g, "")] })),
      blobs: {},
    }),
  }));
  if (!res.ok) throw new Error(`seed ${flavor}: ${res.status} ${await res.text()}`);
  await res.text();
}

/** The route's facet answer computed from documents_search with the group-by queries the cells replace. */
async function groupedFacets(query: { flavor?: string; year?: number; doctype?: string }): Promise<FacetsBody["facets"]> {
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (v: string | number): string => `?${binds.push(v)}`;
  if (query.flavor) conditions.push(`flavor = ${bind(query.flavor)}`);
  if (query.year) conditions.push(`year = ${bind(query.year)}`);
  if (query.doctype) conditions.push(`doctype = ${bind(query.doctype)}`);
  const withWhere = conditions.length ? `WHERE ${conditions.join(" AND ")} AND` : "WHERE";
  const facetStmt = (column: string) => env.DB.prepare(
    `SELECT ${column} AS value, COUNT(*) AS n FROM documents_search ${withWhere} ${column} IS NOT NULL GROUP BY +${column} ORDER BY n DESC LIMIT ${FACET_DIM_LIMIT}`,
  ).bind(...binds);
  const [publisherRes, doctypeRes, yearsRes, flavorRes] = await env.DB.batch<{ value: string | number; n: number }>([
    facetStmt("publisher"),
    facetStmt("doctype"),
    facetStmt("year"),
    env.DB.prepare(
      `SELECT flavor AS value, COUNT(*) AS n FROM documents_search ${withWhere} flavor IS NOT NULL GROUP BY +flavor ORDER BY n DESC`,
    ).bind(...binds),
  ]);
  const flavorCounts = (flavorRes?.results ?? []) as { value: string; n: number }[];
  return {
    publisher: (publisherRes?.results ?? []) as { value: string; n: number }[],
    doctype: (doctypeRes?.results ?? []) as { value: string; n: number }[],
    flavor: flavorCounts.slice(0, FACET_DIM_LIMIT),
    year: (yearsRes?.results ?? []) as { value: number; n: number }[],
    availability: availabilityFacet(flavorCounts),
  };
}

async function routeFacets(query = ""): Promise<FacetsBody["facets"]> {
  const res = await SELF.fetch(`http://localhost/v3/documents/facets${query ? `?${query}` : ""}`);
  expect(res.status).toBe(200);
  return (await res.json<FacetsBody>()).facets;
}

/** The facet answer compared without depending on the group-by ties of equal counts. */
function sortedFacets(facets: FacetsBody["facets"]): FacetsBody["facets"] {
  const byValue = (a: { value: string | number }, b: { value: string | number }) => String(a.value).localeCompare(String(b.value));
  return {
    publisher: [...facets.publisher].sort(byValue),
    doctype: [...facets.doctype].sort(byValue),
    flavor: [...facets.flavor].sort(byValue),
    year: [...facets.year].sort(byValue),
    availability: [...facets.availability].sort(byValue),
  };
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql, facetCellsSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  for (const [flavor, docs] of Object.entries(RECORDS)) {
    await ingest(flavor, docs.map((d) => ({
      key: d.key,
      file: d.file,
      data: record(d.key, flavor.toUpperCase(), d.title, d.year),
    })));
  }
});

describe("GET /v3/documents/facets from the materialised cells (relaton-api-js#359)", () => {
  it("aggregates the cells into the same facets the group-bys answer", async () => {
    for (const query of [{}, { flavor: "iso" }, { year: 2015 }, { doctype: "standard" }, { flavor: "iso", year: 2015 }]) {
      const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
      const served = await routeFacets(qs);
      const expected = await groupedFacets(query);
      expect(sortedFacets(served), qs || "unfiltered").toEqual(sortedFacets(expected));
    }
  });

  it("reports the unfiltered facets from the seeded corpus", async () => {
    const facets = await routeFacets();
    expect(facets.doctype).toEqual([{ value: "standard", n: 7 }]);
    expect(facets.flavor.map((f) => [f.value, f.n])).toEqual([["iso", 4], ["ietf", 2], ["astm", 1]]);
    expect(facets.year).toEqual([{ value: 2015, n: 2 }, { value: 2018, n: 2 }, { value: 2014, n: 1 }, { value: 2023, n: 1 }]);
    expect(facets.availability).toEqual([
      { value: "preview", n: 4 },
      { value: "open", n: 2 },
      { value: "commercial", n: 1 },
    ]);
    expect(facets.publisher).toEqual([]);
  });

  it("leaves the undated row out of the year facet but counts it in the flavor facet", async () => {
    const facets = await routeFacets("flavor=iso");
    expect(facets.flavor).toEqual([{ value: "iso", n: 4 }]);
    expect(facets.year.reduce((sum, y) => sum + y.n, 0)).toBe(3);
  });
});

describe("documents_facet_cells sync triggers", () => {
  it("follows raw inserts, updates and deletes of documents_search", async () => {
    // documents_search.key references documents_v2(key): the parents come first.
    for (const key of ["XSF T0001", "XSF T0002"]) {
      await env.DB.prepare(
        "INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, 'xsf', ?2, '{}', '2026-01-01')",
      ).bind(key, `data/${key.toLowerCase().replace(/\s+/g, "-")}.yaml`).run();
    }
    // A row with no year, doctype or publisher exercises every sentinel.
    await env.DB.prepare(
      `INSERT INTO documents_search (key, flavor, file, docid, title, norm, undated_norm, allparts_norm)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).bind("XSF T0001", "xsf", "data/xsf-t0001.yaml", "XSF T0001", "Trigger probe", "XSFT0001", "XSFT0001", "XSFT0001").run();
    const inserted = await env.DB.prepare(
      "SELECT flavor, year, doctype, publisher, n FROM documents_facet_cells WHERE flavor = 'xsf'",
    ).all<FacetCell>();
    expect(inserted.results).toEqual([{ flavor: "xsf", year: 0, doctype: "", publisher: "", n: 1 }]);

    // An update to a facet column moves the cell; an update to another column leaves it.
    await env.DB.prepare("UPDATE documents_search SET year = 2020, doctype = 'standard' WHERE key = 'XSF T0001'").run();
    await env.DB.prepare("UPDATE documents_search SET title = 'Trigger probe renamed' WHERE key = 'XSF T0001'").run();
    const moved = await env.DB.prepare(
      "SELECT flavor, year, doctype, publisher, n FROM documents_facet_cells WHERE flavor = 'xsf'",
    ).all<FacetCell>();
    expect(moved.results).toEqual([{ flavor: "xsf", year: 2020, doctype: "standard", publisher: "", n: 1 }]);

    // The ingest upsert (ON CONFLICT DO UPDATE) takes the update trigger too.
    await env.DB.prepare(
      `INSERT INTO documents_search (key, flavor, file, docid, title, year, doctype, norm, undated_norm, allparts_norm)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT (key) DO UPDATE SET flavor = excluded.flavor, year = excluded.year, doctype = excluded.doctype`,
    ).bind("XSF T0001", "xsf", "data/xsf-t0001.yaml", "XSF T0001", "Trigger probe renamed", 2021, "amendment", "XSFT0001", "XSFT0001", "XSFT0001").run();
    const upserted = await env.DB.prepare(
      "SELECT flavor, year, doctype, publisher, n FROM documents_facet_cells WHERE flavor = 'xsf'",
    ).all<FacetCell>();
    expect(upserted.results).toEqual([{ flavor: "xsf", year: 2021, doctype: "amendment", publisher: "", n: 1 }]);

    // A second row in the same cell increments it; deleting both drops the cell.
    await env.DB.prepare(
      `INSERT INTO documents_search (key, flavor, file, docid, title, year, doctype, norm, undated_norm, allparts_norm)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    ).bind("XSF T0002", "xsf", "data/xsf-t0002.yaml", "XSF T0002", "Trigger probe 2", 2021, "amendment", "XSFT0002", "XSFT0002", "XSFT0002").run();
    const doubled = await env.DB.prepare(
      "SELECT n FROM documents_facet_cells WHERE flavor = 'xsf' AND year = 2021 AND doctype = 'amendment'",
    ).first<{ n: number }>();
    expect(doubled?.n).toBe(2);

    await env.DB.prepare("DELETE FROM documents_search WHERE key IN ('XSF T0001', 'XSF T0002')").run();
    const removed = await env.DB.prepare("SELECT n FROM documents_facet_cells WHERE flavor = 'xsf'").all();
    expect(removed.results).toEqual([]);
    await env.DB.prepare("DELETE FROM documents_v2 WHERE key IN ('XSF T0001', 'XSF T0002')").run();
  });

  it("keeps the route's facets equal to the group-bys after the mutations", async () => {
    expect(sortedFacets(await routeFacets())).toEqual(sortedFacets(await groupedFacets({})));
    expect(sortedFacets(await routeFacets("flavor=iso"))).toEqual(sortedFacets(await groupedFacets({ flavor: "iso" })));
  });
});

describe("aggregateFacetCells", () => {
  it("cuts each dimension to the top values but folds every flavor into availability", () => {
    const cells: FacetCell[] = Array.from({ length: FACET_DIM_LIMIT + 2 }, (_, i) => ({
      flavor: i === 0 ? "ietf" : `f${String(i).padStart(2, "0")}`,
      year: 2020 + i,
      doctype: "standard",
      publisher: "",
      n: i === 0 ? 5 : 1,
    }));
    const facets = aggregateFacetCells(cells);
    expect(facets.flavor).toHaveLength(FACET_DIM_LIMIT);
    expect(facets.year).toHaveLength(FACET_DIM_LIMIT);
    expect(facets.flavor[0]).toEqual({ value: "ietf", n: 5 });
    expect(facets.availability).toEqual([
      { value: "unknown", n: FACET_DIM_LIMIT + 1 },
      { value: "open", n: 5 },
    ]);
    expect(facets.doctype).toEqual([{ value: "standard", n: 5 + FACET_DIM_LIMIT + 1 }]);
    expect(facets.publisher).toEqual([]);
  });

  it("reads the no-value sentinels as absent", () => {
    const facets = aggregateFacetCells([
      { flavor: "iso", year: 0, doctype: "", publisher: "", n: 2 },
      { flavor: "iso", year: 2020, doctype: "standard", publisher: "ISO", n: 3 },
    ]);
    expect(facets.year).toEqual([{ value: 2020, n: 3 }]);
    expect(facets.doctype).toEqual([{ value: "standard", n: 3 }]);
    expect(facets.publisher).toEqual([{ value: "ISO", n: 3 }]);
    expect(facets.flavor).toEqual([{ value: "iso", n: 5 }]);
  });
});

describe("a schema without the cells table", () => {
  it("falls back to the group-by queries and answers the same facets", async () => {
    const before = await routeFacets("year=2015");
    await env.DB.prepare("DROP TABLE documents_facet_cells").run();
    expect(await readFacetCells(env.DB, {})).toBeNull();
    expect(await routeFacets("year=2015")).toEqual(before);
  });
});

