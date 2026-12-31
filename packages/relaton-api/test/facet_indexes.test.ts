import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import facetIndexesSql from "../migrations/0019_documents_search_facet_indexes.sql?raw";
import facetCoverSql from "../migrations/0028_documents_search_facet_indexes.sql?raw";
import { splitSqlStatements } from "./split-sql";

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, latencySql, facetIndexesSql, facetCoverSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
});

async function planOf(sql: string, ...binds: unknown[]): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return (results ?? []).map((r) => r.detail);
}

function facetQuery(dimension: string, filter = ""): string {
  return `SELECT ${dimension} AS value, COUNT(*) AS count FROM documents_search
          WHERE ${filter ? `${filter} AND ` : ""}${dimension} IS NOT NULL
          GROUP BY +${dimension} ORDER BY count DESC LIMIT 12`;
}

describe("0019_documents_search_facet_indexes (#276)", () => {
  it.each([
    ["doctype", "idx_ds_doctype"],
    ["status", "idx_ds_status"],
  ])("counts the %s facet from a covering index", async (dimension, index) => {
    const plan = await planOf(facetQuery(dimension));
    expect(plan.some((line) => line.includes(`COVERING INDEX ${index}`))).toBe(true);
    expect(plan.some((line) => line === "SCAN documents_search")).toBe(false);
  });

  it.each([
    ["a text filter", "(docid LIKE ?1 OR title LIKE ?1)", "%ab%"],
    ["a year filter", "year >= ?1", 2000],
  ])("does not walk a facet index row by row under %s", async (_label, filter, bind) => {
    for (const dimension of ["doctype", "status"]) {
      const plan = await planOf(facetQuery(dimension, filter), bind);
      expect(plan.some((line) => /USING INDEX idx_ds_(doctype|status)\b/.test(line))).toBe(false);
    }
  });

  it("counts the flavor facet from an existing covering index", async () => {
    const plan = await planOf(facetQuery("flavor"));
    expect(plan.some((line) => /COVERING INDEX idx_ds_flavor(_key)?\b/.test(line))).toBe(true);
  });

  it("finds an entry row by flavor and file with idx_ds_flavor_file", async () => {
    const candidates = ["data/a.yaml", "a.yaml", "data/a.yml", "a.yml", "data/b.yaml", "b.yaml", "data/b.yml", "b.yml"];
    const plan = await planOf(
      `SELECT docid, file FROM documents_search WHERE flavor = ? AND file IN (${candidates.map(() => "?").join(", ")})`,
      "iso",
      ...candidates,
    );
    expect(plan.some((line) => line.includes("idx_ds_flavor_file") && line.includes("file=?"))).toBe(true);
  });
});

describe("0028_documents_search_facet_indexes (#395)", () => {
  it.each([
    ["flavor = 'iso'", ["publisher", "doctype", "year"], "idx_ds_flavor_facet"],
    ["year = 2020", ["publisher", "doctype", "year", "flavor"], "idx_ds_year_facet"],
    ["doctype = 'standard'", ["publisher", "year", "flavor"], "idx_ds_doctype_facet"],
  ])("answers the facets under %s from a covering composite index", async (filter, dimensions, index) => {
    for (const dimension of dimensions as string[]) {
      const plan = await planOf(facetQuery(dimension, filter as string));
      const text = plan.join("\n");
      expect(text, `${filter} / ${dimension}`).toContain(`COVERING INDEX ${index}`);
      expect(text, `${filter} / ${dimension}`).not.toMatch(/SCAN documents_search\b/);
    }
  });

  it("answers the equality-filtered dimension from a covering index", async () => {
    const cases: [string, string][] = [["flavor = 'iso'", "flavor"], ["doctype = 'standard'", "doctype"]];
    for (const [filter, dimension] of cases) {
      const text = (await planOf(facetQuery(dimension, filter))).join("\n");
      expect(text, `${filter} / ${dimension}`).toContain("COVERING INDEX");
      expect(text, `${filter} / ${dimension}`).not.toMatch(/SCAN documents_search\b/);
    }
  });

  it("answers a combined flavor and year filter from a covering index", async () => {
    for (const dimension of ["publisher", "doctype", "year", "flavor"]) {
      const text = (await planOf(facetQuery(dimension, "flavor = 'iso' AND year = 2020"))).join("\n");
      expect(text, dimension).toContain("COVERING INDEX");
      expect(text, dimension).not.toMatch(/SCAN documents_search\b/);
    }
  });

  it("answers the unfiltered publisher facet from the partial publisher index", async () => {
    const plan = await planOf(facetQuery("publisher"));
    expect(plan.join("\n")).toContain("COVERING INDEX idx_ds_publisher");
  });
});
