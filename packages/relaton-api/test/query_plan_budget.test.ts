import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dv2FlavorKeySql from "../migrations/0015_documents_v2_flavor_idx.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import {
  collectionFilteredScanQuery,
  collectionScanWindowQuery,
  collectionFuzzyQuery,
  collectionMatchQuery,
  collectionScanQuery,
  collectionTextQuery,
} from "../src/lib/collection_search";
import { splitSqlStatements } from "./split-sql";

beforeAll(async () => {
  for (const sql of [storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, trigramSql, dv2FlavorKeySql, latencySql, realizationsSql, realizationsDigestSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
});

async function plan(sql: string, binds: Array<string | number>): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return (results ?? []).map((r) => String(r.detail));
}

// relaton-api-js#357: the hot read paths must stay on an index or a
// primary-key walk — a full table scan of a million-row projection is a
// rows-read budget breach even when a small test database answers it in
// microseconds. These guard the plans the migrations' indexes produce.
describe("rows-read budget: hot query plans (relaton-api-js#357)", () => {
  it("the key lookup is a primary-key search", async () => {
    const lines = await plan("SELECT key, flavor, file FROM documents_search WHERE key = ?1", ["ISO 9001:2015"]);
    expect(lines.join("\n")).toMatch(/SEARCH documents_search USING INDEX sqlite_autoindex_documents_search_1 \(key=\?\)/);
    expect(lines.join("\n")).not.toMatch(/SCAN documents_search/);
  });

  it("the flavor key listing walks the (flavor, key) indexes", async () => {
    const lines = await plan(
      `SELECT key FROM (
         SELECT key FROM documents_v2 WHERE flavor = ?1 AND key > ?2
         UNION
         SELECT key FROM document_realizations WHERE flavor = ?1 AND key > ?2
       ) ORDER BY key LIMIT ?3`,
      ["iso", "", 11],
    );
    const text = lines.join("\n");
    expect(text).toContain("idx_dv2_flavor_key");
    expect(text).toContain("idx_realizations_flavor_key");
    expect(text).not.toMatch(/SCAN documents_v2/);
    expect(text).not.toMatch(/SCAN document_realizations/);
  });

  it("the collection text lane never scans documents_search", async () => {
    const q = collectionTextQuery({ q: "measurement", cursor: null, limit: 20 });
    const lines = await plan(q.sql, q.binds);
    const text = lines.join("\n");
    // The `+s.rowid IN (...)` lane walks the key index in order and stops at
    // the page limit; the trigram subquery is the FTS match, not a table scan.
    expect(text).toMatch(/SCAN s USING INDEX sqlite_autoindex_documents_search_1/);
    expect(text).not.toMatch(/SCAN s (?!USING INDEX)/);
  });

  it("the dense-query fast path walks the key order in a bounded window", async () => {
    const q = collectionScanQuery({ q: "quality", cursor: null, limit: 20 }, 4000);
    const lines = await plan(q.sql, q.binds);
    const text = lines.join("\n");
    // Key-ordered index scan bounded by the LIMIT 4000 window, never a full
    // table scan (SQLite reports an index-ordered scan as SCAN ... USING INDEX).
    expect(text).toMatch(/SCAN documents_search USING INDEX sqlite_autoindex_documents_search_1/);
  });

  it("the fuzzy lane joins matches back by rowid, never scanning the projection", async () => {
    const q = collectionFuzzyQuery("measurement", 20);
    const lines = await plan(q.sql, q.binds);
    expect(lines.join("\n")).toMatch(/SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/);
    expect(lines.join("\n")).not.toMatch(/SCAN s\b/);
  });

  it("the filtered text window walks the flavor index in a bounded window", async () => {
    const q = collectionFilteredScanQuery({ q: "corrosion", cursor: null, limit: 20, flavor: "ietf" }, 8000);
    const text = (await plan(q.sql, q.binds)).join("\n");
    // The window is a LIMIT 8000 key-order scan of the flavor slice; the
    // trigram subquery is the FTS match, never a table scan.
    expect(text).toMatch(/SEARCH documents_search USING INDEX idx_ds_flavor_key \(flavor=\?\)/);
    expect(text).not.toMatch(/SCAN documents_search(?!_)/);
  });

  it("the flavor window check seeks the covering flavor index", async () => {
    const q = collectionScanWindowQuery({ flavor: "ietf", cursor: null }, 8000);
    const text = (await plan(q.sql, q.binds)).join("\n");
    expect(text).toMatch(/SEARCH documents_search USING COVERING INDEX idx_ds_flavor_key \(flavor=\?\)/);
  });

  it("the doctype-filtered text window walks the key order in a bounded window", async () => {
    const q = collectionFilteredScanQuery({ q: "standard", cursor: null, limit: 20, doctype: "standard" }, 8000);
    const text = (await plan(q.sql, q.binds)).join("\n");
    // The whole-key-order window is a LIMIT 8000 walk of the key index; ASCII
    // text is tested with instr, so no trigram subquery runs (relaton-api-js#359).
    expect(text).toMatch(/SCAN documents_search USING INDEX sqlite_autoindex_documents_search_1/);
    expect(text).not.toMatch(/documents_search_trigram/);
    expect(text).not.toMatch(/TEMP B-TREE/);
  });

  it("the key-order window check for a filter without a flavor walks the key index", async () => {
    const q = collectionScanWindowQuery({ cursor: null }, 8000);
    const text = (await plan(q.sql, q.binds)).join("\n");
    expect(text).toMatch(/SCAN documents_search USING (?:COVERING )?INDEX sqlite_autoindex_documents_search_1/);
  });

  it("the match-driven filtered query drives from the match set, not a slice walk", async () => {
    const q = collectionMatchQuery({ q: "corrosion", cursor: null, limit: 20, flavor: "ietf" });
    const text = (await plan(q.sql, q.binds)).join("\n");
    // The UNION of both lanes is materialized, each row is a primary-key
    // seek, and the flavor index is not walked.
    expect(text).toMatch(/SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/);
    expect(text).toMatch(/USE TEMP B-TREE FOR ORDER BY/);
    expect(text).not.toMatch(/idx_ds_flavor_key/);
    expect(text).not.toMatch(/SCAN s\b/);
  });
});
