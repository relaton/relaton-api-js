import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { bulkTriggerDropStatements, bulkTriggerRestoreStatements } from "../src/lib/ingest_sql";
import {
  rebuildSearchIndexes,
  searchHealth,
  searchHealthProblems,
  type RunQuery,
} from "../src/lib/search_index_rebuild";

const run: RunQuery = async (sql) => (await env.DB.prepare(sql).all<Record<string, unknown>>()).results ?? [];

async function exec(sql: string) {
  await env.DB.prepare(sql).run();
}

async function addSearchRow(n: number, title: string) {
  await env.DB
    .prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, 'iso', ?2, '{}', '2026-12-16T00:00:00Z')")
    .bind(`ISO ${n}`, `data/iso-${n}.yaml`)
    .run();
  await env.DB
    .prepare(
      `INSERT INTO documents_search (key, flavor, file, docid, title, norm, undated_norm, allparts_norm)
       VALUES (?1, 'iso', ?2, ?1, ?3, ?4, ?4, ?4)`,
    )
    .bind(`ISO ${n}`, `data/iso-${n}.yaml`, title, `ISO${n}`)
    .run();
}

async function wordHits(term: string) {
  const row = await env.DB
    .prepare("SELECT COUNT(*) AS n FROM documents_search_fts WHERE documents_search_fts MATCH ?1")
    .bind(term)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function trigramHits(term: string) {
  const row = await env.DB
    .prepare("SELECT COUNT(*) AS n FROM documents_search_trigram WHERE documents_search_trigram MATCH ?1")
    .bind(term)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const noWait = async () => {};

describe("search index rebuild", () => {
  beforeAll(async () => {
    for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql]) {
      await env.DB.batch(splitSqlStatements(sql).map((statement) => env.DB.prepare(statement)));
    }
  });

  beforeEach(async () => {
    for (const st of bulkTriggerDropStatements()) await exec(st.sql);
    await exec("INSERT INTO documents_search_fts(documents_search_fts) VALUES('delete-all')");
    await exec("INSERT INTO documents_search_trigram(documents_search_trigram) VALUES('delete-all')");
    await exec("DELETE FROM documents_search");
    await exec("DELETE FROM documents_v2");
    for (const st of bulkTriggerRestoreStatements()) await exec(st.sql);
    for (let n = 1; n <= 25; n++) await addSearchRow(n, `Information security part ${n}`);
  });

  it("reports a healthy index when the triggers kept it in step", async () => {
    const health = await searchHealth(run);
    expect(health).toEqual({ search_rows: 25, fts_rows: 25, trigram_rows: 25, triggers: 6 });
    expect(searchHealthProblems(health)).toEqual([]);
  });

  it("reports the gaps that a bulk wave leaves behind", async () => {
    for (const st of bulkTriggerDropStatements()) await exec(st.sql);
    for (let n = 26; n <= 30; n++) await addSearchRow(n, `Geographic information ${n}`);

    const health = await searchHealth(run);
    expect(health).toEqual({ search_rows: 30, fts_rows: 25, trigram_rows: 25, triggers: 0 });
    expect(searchHealthProblems(health)).toEqual([
      "documents_search_fts 25/30",
      "documents_search_trigram 25/30",
      "triggers 0/6",
    ]);
  });

  it("rebuilds both indexes in ranges and restores the triggers", async () => {
    for (const st of bulkTriggerDropStatements()) await exec(st.sql);
    await exec("UPDATE documents_search SET title = 'Geographic information metadata' WHERE key = 'ISO 3'");
    await exec("DELETE FROM documents_search WHERE key = 'ISO 4'");
    for (let n = 26; n <= 30; n++) await addSearchRow(n, `Geographic information ${n}`);

    const health = await rebuildSearchIndexes(run, { step: 7, wait: noWait });

    expect(health).toEqual({ search_rows: 29, fts_rows: 29, trigram_rows: 29, triggers: 6 });
    expect(await wordHits("geographic")).toBe(6);
    expect(await wordHits("security")).toBe(23);
    expect(await trigramHits("ISO27")).toBe(1);
    await exec("INSERT INTO documents_search_fts(documents_search_fts) VALUES('integrity-check')");
    await exec("INSERT INTO documents_search_trigram(documents_search_trigram) VALUES('integrity-check')");

    await addSearchRow(31, "Geographic information after the rebuild");
    expect(await wordHits("geographic")).toBe(7);
  });

  it("does not index a range twice when a request fails after it was stored", async () => {
    for (const st of bulkTriggerDropStatements()) await exec(st.sql);
    let isFirstFill = true;
    const flaky: RunQuery = async (sql) => {
      const rows = await run(sql);
      if (isFirstFill && sql.startsWith("INSERT INTO documents_search_fts(rowid")) {
        isFirstFill = false;
        throw new Error("Upstream service unavailable [code: 7009]");
      }
      return rows;
    };

    const health = await rebuildSearchIndexes(flaky, { step: 10, wait: noWait });

    expect(health.fts_rows).toBe(25);
    await exec("INSERT INTO documents_search_fts(documents_search_fts) VALUES('integrity-check')");
    expect(await wordHits("security")).toBe(25);
  });

  it("keeps the triggers dropped when a row arrives during the fill", async () => {
    for (const st of bulkTriggerDropStatements()) await exec(st.sql);
    let isFirstTrigramFill = true;
    const busy: RunQuery = async (sql) => {
      const rows = await run(sql);
      if (isFirstTrigramFill && sql.startsWith("INSERT INTO documents_search_trigram(rowid")) {
        isFirstTrigramFill = false;
        await addSearchRow(26, "Written by another job during the fill");
      }
      return rows;
    };

    await expect(rebuildSearchIndexes(busy, { step: 100, wait: noWait })).rejects.toThrow(
      "search indexes incomplete after the fill: documents_search_fts 25/26",
    );
    expect((await searchHealth(run)).triggers).toBe(0);
  });

  it("tries delete-all again when the request fails before it runs", async () => {
    let isFirstDeleteAll = true;
    const flaky: RunQuery = async (sql) => {
      if (isFirstDeleteAll && sql.includes("VALUES('delete-all')")) {
        isFirstDeleteAll = false;
        throw new Error("Upstream service unavailable [code: 7009]");
      }
      return run(sql);
    };

    const health = await rebuildSearchIndexes(flaky, { step: 10, wait: noWait });

    expect(searchHealthProblems(health)).toEqual([]);
    await exec("INSERT INTO documents_search_fts(documents_search_fts) VALUES('integrity-check')");
    expect(await wordHits("security")).toBe(25);
  });

  it("does not repeat delete-all when the failed request emptied the index", async () => {
    const deleteAllCalls: string[] = [];
    let isFirstDeleteAll = true;
    const lateFailure: RunQuery = async (sql) => {
      const rows = await run(sql);
      if (sql.includes("VALUES('delete-all')")) {
        deleteAllCalls.push(sql);
        if (isFirstDeleteAll) {
          isFirstDeleteAll = false;
          throw new Error("Upstream service unavailable [code: 7009]");
        }
      }
      return rows;
    };

    const health = await rebuildSearchIndexes(lateFailure, { step: 10, wait: noWait });

    expect(deleteAllCalls).toHaveLength(2);
    expect(searchHealthProblems(health)).toEqual([]);
  });

  it("checks the index again when the check after a failed delete-all also fails", async () => {
    let deleteAllFailures = 0;
    let countFailures = 0;
    const slow: RunQuery = async (sql) => {
      if (sql.includes("VALUES('delete-all')") && deleteAllFailures === 0) {
        deleteAllFailures += 1;
        await run(sql);
        throw new Error("Upstream service unavailable [code: 7009]");
      }
      if (sql.startsWith("SELECT COUNT(*) AS n FROM documents_search_fts_docsize") && countFailures === 0) {
        countFailures += 1;
        throw new Error("Upstream service unavailable [code: 7009]");
      }
      return run(sql);
    };

    const health = await rebuildSearchIndexes(slow, { step: 10, wait: noWait });

    expect(countFailures).toBe(1);
    expect(searchHealthProblems(health)).toEqual([]);
    await exec("INSERT INTO documents_search_fts(documents_search_fts) VALUES('integrity-check')");
  });

  it("checks what was stored before it fills a range again", async () => {
    for (const st of bulkTriggerDropStatements()) await exec(st.sql);
    let isFirstFill = true;
    let isFirstProbe = true;
    const slow: RunQuery = async (sql) => {
      if (isFirstFill && sql.startsWith("INSERT INTO documents_search_fts(rowid")) {
        isFirstFill = false;
        await run(sql);
        throw new Error("Upstream service unavailable [code: 7009]");
      }
      if (isFirstProbe && sql.startsWith("SELECT COALESCE(MAX(id), 0) AS n FROM documents_search_fts_docsize")) {
        isFirstProbe = false;
        throw new Error("Upstream service unavailable [code: 7009]");
      }
      return run(sql);
    };

    const health = await rebuildSearchIndexes(slow, { step: 10, wait: noWait });

    expect(isFirstProbe).toBe(false);
    expect(health.fts_rows).toBe(25);
    await exec("INSERT INTO documents_search_fts(documents_search_fts) VALUES('integrity-check')");
    expect(await wordHits("security")).toBe(25);
  });

  it("stops after repeated failures of delete-all", async () => {
    const broken: RunQuery = async (sql) => {
      if (sql.includes("VALUES('delete-all')")) throw new Error("Upstream service unavailable [code: 7009]");
      return run(sql);
    };

    await expect(rebuildSearchIndexes(broken, { step: 10, wait: noWait, attempts: 3 })).rejects.toThrow(
      /documents_search_fts delete-all failed 3 times/,
    );
    expect((await searchHealth(run)).triggers).toBe(0);
  });

  it("stops after repeated failures of one range", async () => {
    const broken: RunQuery = async (sql) => {
      if (sql.startsWith("INSERT INTO documents_search_trigram(rowid")) throw new Error("D1 DB is overloaded");
      return run(sql);
    };

    await expect(rebuildSearchIndexes(broken, { step: 10, wait: noWait, attempts: 3 })).rejects.toThrow(
      /documents_search_trigram rowid 1-10 failed 3 times/,
    );
  });
});
