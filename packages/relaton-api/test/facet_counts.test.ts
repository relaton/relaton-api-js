import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import facetIndexesSql from "../migrations/0019_documents_search_facet_indexes.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import facetCoverSql from "../migrations/0028_documents_search_facet_indexes.sql?raw";
import facetCountsSql from "../migrations/0029_documents_search_facet_counts.sql?raw";
import { availabilityFacet } from "../src/lib/availability";
import { facetCountSql, FACET_QUERY_DIMENSIONS, type FacetDimension } from "../src/lib/facets";
import { splitSqlStatements } from "./split-sql";

// The materialised facet counts (relaton-api-js#359): a q-less
// /v3/documents/facets answer reads documents_search_facet_counts
// (migration 0029), whose triggers keep it equal to the projection's
// GROUP BY on every write path.

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

const DOC = (docid: string, year: string | null, title: string, doctype: string | null = "standard") => ({
  ...(doctype === null ? {} : { doctype }),
  docidentifier: [{ content: docid, type: "ISO", primary: true }],
  title: [{ content: title, type: "main", language: ["en"] }],
  ...(year === null ? {} : { date: [{ type: "published", at: `${year}-01-01` }] }),
});

function row(key: string, year: string | null, title: string, doctype: string | null = "standard") {
  return { key, file: `data/${key.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.yaml`, data: DOC(key, year, title, doctype), keys: [key] };
}

async function ingest(flavor: string, rows: unknown[]) {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ flavor, repo: `relaton/relaton-data-${flavor}`, final: true, relatonVersion: "3.0.4", rows, blobs: {} }),
  }));
  expect(res.status).toBe(200);
  await res.text();
}

type FacetRow = { value: string | number; n: number };
type Facets = Record<string, FacetRow[]>;

let bust = 0;

// The q-less answer is edge-cached for a short window (relaton-api-js#384):
// a unique cache-buster makes each call read D1.
async function facets(qs: string): Promise<{ body: { facets: Facets } }> {
  const res = await SELF.fetch(`http://localhost/v3/documents/facets?${qs}${qs ? "&" : ""}cb=${++bust}`);
  expect(res.status).toBe(200);
  return { body: await res.json<{ facets: Facets }>() };
}

// The pre-materialisation answer, straight from the projection: the ground
// truth the route used to compute and must still equal.
async function truth(qs: string): Promise<Facets> {
  const params = new URLSearchParams(qs);
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (v: string | number) => `?${binds.push(v)}`;
  const flavor = params.get("flavor");
  const year = params.get("year");
  const doctype = params.get("doctype");
  if (flavor) conditions.push(`flavor = ${bind(flavor)}`);
  if (year) conditions.push(`year = ${bind(Number(year))}`);
  if (doctype) conditions.push(`doctype = ${bind(doctype)}`);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")} AND` : "WHERE";
  const out: Facets = {};
  for (const dimension of FACET_QUERY_DIMENSIONS) {
    const limit = dimension === "flavor" ? "" : "LIMIT 15";
    const { results } = await env.DB.prepare(
      `SELECT ${dimension} AS value, COUNT(*) AS n FROM documents_search ${where} ${dimension} IS NOT NULL GROUP BY +${dimension} ORDER BY n DESC ${limit}`,
    ).bind(...binds).all<FacetRow>();
    out[dimension] = results ?? [];
  }
  out.availability = availabilityFacet(out.flavor as { value: string; n: number }[]);
  return out;
}

function countsByValue(rows: FacetRow[]): Record<string, number> {
  return Object.fromEntries([...rows].sort((a, b) => String(a.value).localeCompare(String(b.value))).map((r) => [String(r.value), r.n]));
}

function expectSameCounts(actual: FacetRow[], expected: FacetRow[], label: string): void {
  expect(countsByValue(actual), label).toEqual(countsByValue(expected));
  const ns = actual.map((r) => r.n);
  expect(ns, `${label} ordered by count desc`).toEqual([...ns].sort((a, b) => b - a));
}

const BULK_ROWS = 300;

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, dropV1Sql, trigramSql, latencySql, realizationsSql, facetIndexesSql, storeProtocolSql, otherTitlesSql, realizationsDigestSql, otherTitlesFtsSql, facetCoverSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  // Rows written before migration 0029: the migration backfills their counts.
  await ingest("iso", [
    row("ISO 19115-1:2014", "2014", "Metadata"),
    row("ISO 19115-1:2018", "2018", "Metadata"),
    row("ISO 9001:2015", "2015", "Quality management systems"),
    row("ISO NOYEAR", null, "Undated guidance", "technical-report"),
    row("ISO NODOCTYPE", "2021", "Unclassified record", null),
  ]);
  await ingest("ietf", [
    row("RFC 8446", "2018", "The Transport Layer Security Protocol"),
    row("RFC 5246", "2008", "The Transport Layer Security Protocol"),
  ]);
  const numbers = `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ${BULK_ROWS})`;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO documents_v2 (key, flavor, file, data, indexed_at)
      ${numbers} SELECT printf('XSB %04d', n), 'bulk', 'data/' || n, '{}', '2026-01-01' FROM numbers`),
    env.DB.prepare(`INSERT INTO documents_search (key, flavor, file, docid, title, year, doctype, norm, undated_norm, allparts_norm)
      ${numbers} SELECT printf('XSB %04d', n), 'bulk', 'data/' || n, printf('XSB %04d', n), 'Bulk item', 2020, 'standard',
        'N' || n, 'N' || n, 'N' || n FROM numbers`),
  ]);
  await env.DB.batch(splitSqlStatements(facetCountsSql).map((s) => env.DB.prepare(s)));
});

describe("documents_search_facet_counts (migration 0029)", () => {
  it("backfills the counts of the rows written before it", async () => {
    const { results } = await env.DB.prepare(
      "SELECT SUM(n) AS total FROM documents_search_facet_counts",
    ).all<{ total: number }>();
    expect(results?.[0]?.total).toBe(BULK_ROWS + 7);
  });

  it.each([
    "",
    "flavor=iso",
    "flavor=ietf",
    "flavor=bulk",
    "year=2018",
    "year=2020",
    "doctype=standard",
    "doctype=technical-report",
    "flavor=iso&year=2018",
    "flavor=iso&doctype=standard",
    "year=2020&doctype=standard",
    "flavor=missing",
  ])("answers the same counts as the projection's GROUP BY under '%s'", async (qs) => {
    const [route, direct] = await Promise.all([facets(qs), truth(qs)]);
    for (const dimension of [...FACET_QUERY_DIMENSIONS, "availability"]) {
      expectSameCounts(route.body.facets[dimension] ?? [], direct[dimension] ?? [], `${qs || "(none)"} / ${dimension}`);
    }
    if (!qs) {
      // The flavor facet is cut to 15 in the answer; availability folds all.
      expect(route.body.facets.flavor!.some((f) => f.value === "bulk" && f.n === BULK_ROWS)).toBe(true);
    }
  });

  it("keeps a q facet on the projection", async () => {
    const q = facetCountSql({ q: "Metadata" }, "year", 15);
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).bind(...q.binds).all<{ detail: string }>()).results
      .map((r) => r.detail).join("\n");
    expect(plan).toMatch(/documents_search_trigram/);
    expect(plan).not.toContain("documents_search_facet_counts");
    // The q facet still counts only the matching projection rows.
    const res = await SELF.fetch("http://localhost/v3/documents/facets?q=Metadata");
    expect(res.status).toBe(200);
    const body = await res.json<{ facets: Facets }>();
    expect(countsByValue(body.facets.flavor ?? [])).toEqual({ iso: 2 });
  });

  it.each(FACET_QUERY_DIMENSIONS)("plans the q-less %s facet from the counts table", async (dimension) => {
    for (const filters of [{}, { flavor: "iso" }, { year: 2020 }, { doctype: "standard" }, { flavor: "iso", year: 2018, doctype: "standard" }]) {
      const q = facetCountSql(filters, dimension as FacetDimension, dimension === "flavor" ? null : 15);
      const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).bind(...q.binds).all<{ detail: string }>()).results
        .map((r) => r.detail).join("\n");
      expect(plan, JSON.stringify(filters)).toContain("documents_search_facet_counts");
      expect(plan, JSON.stringify(filters)).not.toMatch(/documents_search(?!_facet_counts)/);
    }
  });
});

describe("documents_search_facet_counts stays exact on every write path", () => {
  it("follows an ingest upsert that changes a facet column and adds a row", async () => {
    await ingest("iso", [
      row("ISO 9001:2015", "2016", "Quality management systems", "technical-report"),
      row("ISO 14001:2015", "2015", "Environmental management systems"),
    ]);
    for (const qs of ["", "flavor=iso", "year=2015", "year=2016", "doctype=technical-report", "doctype=standard&flavor=iso"]) {
      const [route, direct] = await Promise.all([facets(qs), truth(qs)]);
      for (const dimension of [...FACET_QUERY_DIMENSIONS, "availability"]) {
        expectSameCounts(route.body.facets[dimension] ?? [], direct[dimension] ?? [], `${qs || "(none)"} / ${dimension}`);
      }
    }
  });

  it("follows the set-components publisher update", async () => {
    const res = await SELF.fetch("http://localhost/admin/set-components", auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ components: [
        { key: "ISO 19115-1:2014", publisher: "ISO", number: "19115", part: "1" },
        { key: "ISO 19115-1:2018", publisher: "ISO", number: "19115", part: "1" },
      ] }),
    }));
    expect(res.status).toBe(200);
    const { body } = await facets("");
    expect(countsByValue(body.facets.publisher ?? [])).toEqual({ ISO: 2 });
    const direct = await truth("");
    expectSameCounts(body.facets.publisher ?? [], direct.publisher ?? [], "publisher");
    // Returning both rows to NULL empties the publisher facet again.
    await env.DB.batch([
      env.DB.prepare("UPDATE documents_search SET publisher = NULL WHERE key = ?").bind("ISO 19115-1:2014"),
      env.DB.prepare("UPDATE documents_search SET publisher = NULL WHERE key = ?").bind("ISO 19115-1:2018"),
    ]);
    expect(countsByValue((await facets("")).body.facets.publisher ?? [])).toEqual({});
  });

  it("ignores an update of a column that is not a facet dimension", async () => {
    const before = await env.DB.prepare("SELECT facet_key, n FROM documents_search_facet_counts ORDER BY facet_key").all();
    await env.DB.prepare("UPDATE documents_search SET embedded_at = '2027-01-01', other_titles = 'Autre titre' WHERE key = ?1")
      .bind("ISO 14001:2015").run();
    const after = await env.DB.prepare("SELECT facet_key, n FROM documents_search_facet_counts ORDER BY facet_key").all();
    expect(after.results).toEqual(before.results);
  });

  it("follows a delete of documents_search and the cascade from documents_v2", async () => {
    await ingest("iso", [row("ISO GONE:2020", "2020", "Temporary record", "technical-report")]);
    const beforeCount = (await env.DB.prepare("SELECT n FROM documents_search_facet_counts WHERE facet_key = json_array('iso', 2020, 'technical-report', NULL)").first<{ n: number }>())!.n;
    expect(beforeCount).toBe(1);
    // The reconcile cleanup deletes documents_v2 rows; the FK cascade removes
    // the projection row and its count.
    await env.DB.prepare("DELETE FROM documents_v2 WHERE key = ?1").bind("ISO GONE:2020").run();
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM documents_search WHERE key = ?1").bind("ISO GONE:2020").first<{ n: number }>();
    expect(rows!.n).toBe(0);
    const gone = await env.DB.prepare("SELECT COUNT(*) AS n FROM documents_search_facet_counts WHERE facet_key = json_array('iso', 2020, 'technical-report', NULL)").first<{ n: number }>();
    expect(gone!.n).toBe(0);
    const direct = await truth("");
    const route = await facets("");
    for (const dimension of [...FACET_QUERY_DIMENSIONS, "availability"]) {
      expectSameCounts(route.body.facets[dimension] ?? [], direct[dimension] ?? [], dimension);
    }
  });

  it("follows a direct delete of a projection row", async () => {
    await env.DB.prepare("DELETE FROM documents_search WHERE key = ?1").bind("ISO 14001:2015").run();
    const { body } = await facets("");
    const direct = await truth("");
    for (const dimension of [...FACET_QUERY_DIMENSIONS, "availability"]) {
      expectSameCounts(body.facets[dimension] ?? [], direct[dimension] ?? [], dimension);
    }
  });
});
