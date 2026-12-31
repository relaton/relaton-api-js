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
import { splitSqlStatements } from "./split-sql";

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, latencySql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
});

async function planOf(sql: string, ...binds: unknown[]): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return (results ?? []).map((r) => r.detail);
}

describe("0017_query_latency_indexes (#214)", () => {
  it("uses idx_identifiers_raw for docid lookups instead of scanning identifiers", async () => {
    const plan = await planOf(
      `SELECT d.key, d.flavor, d.file, d.data, d.indexed_at
       FROM documents_v2 AS d JOIN identifiers AS i ON i.document = d.key
       WHERE i.raw = ?1 ORDER BY i.is_primary DESC, d.key DESC LIMIT 1`,
      "ISO 9001:2015",
    );
    expect(plan.some((line) => line.includes("idx_identifiers_raw"))).toBe(true);
    expect(plan.some((line) => /\bSCAN\b/.test(line))).toBe(false);
  });

  it("uses idx_ds_norm_order without a temp B-tree sort for resolve prefilter", async () => {
    const plan = await planOf(
      `SELECT key, flavor, docid, title, year FROM documents_search
       WHERE norm = ?1 ORDER BY year DESC, key ASC LIMIT 25`,
      "iso90012015",
    );
    expect(plan.some((line) => line.includes("idx_ds_norm_order"))).toBe(true);
    expect(plan.some((line) => line.includes("TEMP B-TREE"))).toBe(false);
  });

  it("uses idx_ds_pubnum_order without a temp B-tree sort for publisher+number lane", async () => {
    const plan = await planOf(
      `SELECT key, flavor, docid, title, year FROM documents_search
       WHERE publisher = ?1 AND number = ?2 ORDER BY year DESC, key ASC LIMIT 25`,
      "ISO",
      "9001",
    );
    expect(plan.some((line) => line.includes("idx_ds_pubnum_order"))).toBe(true);
    expect(plan.some((line) => line.includes("TEMP B-TREE"))).toBe(false);
  });
});
