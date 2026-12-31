import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import type { RunQuery } from "../src/lib/db_sizes";
import { dropProjectionTable, moveOtherTitles } from "../src/lib/titles_to_search";
import { splitSqlStatements } from "./split-sql";

let statements: string[] = [];

const runQuery: RunQuery = async (sql, params = []) => {
  statements.push(sql);
  const { results } = await env.DB.prepare(sql).bind(...params.map(String)).all<Record<string, unknown>>();
  return results ?? [];
};

const DOCUMENTS = [
  { key: "ISO 1", flavor: "iso", title: "Quality", titles: ["Quality", "Qualité"] },
  { key: "ISO 2", flavor: "iso", title: "Metadata", titles: ["Metadata"] },
  { key: "ISO \"3\"", flavor: "iso", title: "Safety", titles: ["Safety", "Sécurité", "安全"] },
  { key: "OIML 1", flavor: "oiml", title: "Mass", titles: ["Mass", "Masse des poids"] },
];

async function storedOtherTitles(): Promise<Record<string, string | null>> {
  const { results } = await env.DB.prepare("SELECT key, other_titles FROM documents_search ORDER BY key")
    .all<{ key: string; other_titles: string | null }>();
  return Object.fromEntries((results ?? []).map((r) => [r.key, r.other_titles]));
}

const objectNames = async (table: string) =>
  (await env.DB.prepare("SELECT name FROM sqlite_master WHERE tbl_name = ?1").bind(table).all<{ name: string }>()).results
    .map((r) => r.name);

beforeEach(async () => {
  await env.DB.batch(
    ["documents_search_fts", "documents_search_trigram", "documents_search", "doc_keys", "titles", "identifiers", "dates",
      "contributors", "relations", "classifications", "documents_v2", "flavors_v2"]
      .map((table) => env.DB.prepare(`DROP TABLE IF EXISTS ${table}`)),
  );
  for (const sql of [storageV2Sql, searchV2Sql, trigramSql, otherTitlesSql, otherTitlesFtsSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  await env.DB.batch(DOCUMENTS.flatMap((d) => [
    env.DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, ?2, ?1, '', 'now')").bind(d.key, d.flavor),
    env.DB.prepare(
      `INSERT INTO documents_search (key, flavor, file, title, norm, undated_norm, allparts_norm)
       VALUES (?1, ?2, ?1, ?3, ?1, ?1, ?1)`,
    ).bind(d.key, d.flavor, d.title),
    ...d.titles.map((text) => env.DB.prepare("INSERT INTO titles (document, type, text) VALUES (?1, 'main', ?2)").bind(d.key, text)),
  ]));
  statements = [];
});

const FILLED = { "ISO \"3\"": "Sécurité\n安全", "ISO 1": "Qualité", "ISO 2": "", "OIML 1": "Masse des poids" };

describe("moveOtherTitles", () => {
  it("counts the documents and the UTF-8 bytes of each flavor, and writes nothing", async () => {
    const totals = await moveOtherTitles(runQuery, { isApply: false, pageRows: 3 });
    expect(totals).toMatchObject({
      scanned: 4,
      unfilled: 4,
      documents: 3,
      bytes: 40,
      flavors: { iso: { documents: 2, bytes: 25 }, oiml: { documents: 1, bytes: 15 } },
      last_key: "OIML 1",
    });
    expect(statements.filter((sql) => !/^\s*SELECT/.test(sql))).toEqual([]);
    expect(Object.values(await storedOtherTitles())).toEqual([null, null, null, null]);
  });

  it("fills the column over page limits, and a second run finds nothing to write", async () => {
    await moveOtherTitles(runQuery, { isApply: true, pageRows: 2 });
    expect(await storedOtherTitles()).toEqual(FILLED);
    expect(await moveOtherTitles(runQuery, { isApply: true, pageRows: 2 })).toMatchObject({ scanned: 4, unfilled: 0, documents: 0 });
  });

  it("continues after the given key", async () => {
    await moveOtherTitles(runQuery, { isApply: true, pageRows: 2, afterKey: "ISO 1" });
    expect(await storedOtherTitles()).toEqual({ ...FILLED, "ISO \"3\"": null, "ISO 1": null });
  });

  it("keeps a value that a newer ingest wrote", async () => {
    await env.DB.prepare("UPDATE documents_search SET other_titles = 'Nouveau titre' WHERE key = 'ISO 1'").run();
    await moveOtherTitles(runQuery, { isApply: true });
    expect((await storedOtherTitles())["ISO 1"]).toBe("Nouveau titre");
  });

  it("does not give an old title to a document that a newer ingest left with one title", async () => {
    await env.DB.prepare("UPDATE documents_search SET title = 'New title', other_titles = '' WHERE key = 'ISO 2'").run();
    await moveOtherTitles(runQuery, { isApply: true });
    expect((await storedOtherTitles())["ISO 2"]).toBe("");
  });

  it("updates each row by its key and leaves the search indexes in place", async () => {
    await moveOtherTitles(runQuery, { isApply: true });
    const update = statements.find((sql) => /^\s*UPDATE/.test(sql))!;
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${update}`).bind("{}").all<{ detail: string }>();
    expect(results.map((r) => r.detail).join("\n")).not.toMatch(/SCAN (s|documents_search)\b/);
    const match = await env.DB.prepare("SELECT COUNT(*) AS n FROM documents_search_trigram WHERE documents_search_trigram MATCH '\"Quality\"'")
      .first<number>("n");
    expect(match).toBe(1);
  });
});

describe("dropProjectionTable", () => {
  it("drops the table and its index in bounded deletes", async () => {
    const result = await dropProjectionTable(runQuery, "dates", { batchRows: 2 });
    expect(result).toMatchObject({ dropped: true, rows: 0 });
    expect(await objectNames("dates")).toEqual([]);
  });

  it("refuses to drop titles while a document needs its other titles", async () => {
    await expect(dropProjectionTable(runQuery, "titles", {})).rejects.toThrow(/4 documents/);
    expect(await objectNames("titles")).toContain("titles");
  });

  it("drops titles after the fill, and keeps the documents", async () => {
    await moveOtherTitles(runQuery, { isApply: true });
    expect(await dropProjectionTable(runQuery, "titles", { batchRows: 3 })).toMatchObject({ dropped: true, rows: 8 });
    expect(await objectNames("titles")).toEqual([]);
    expect(await storedOtherTitles()).toEqual(FILLED);
  });

  it("continues an interrupted drop without a read of titles by document, and keeps the index until the end", async () => {
    await moveOtherTitles(runQuery, { isApply: true });
    statements = [];
    const interrupt = async () => { throw new Error("network"); };
    await expect(dropProjectionTable(runQuery, "titles", { batchRows: 3, pause: interrupt })).rejects.toThrow("network");
    expect(await objectNames("titles")).toContain("idx_titles_doc");
    expect(await dropProjectionTable(runQuery, "titles", { batchRows: 3 })).toMatchObject({ dropped: true, rows: 5 });
    expect(statements.filter((sql) => /document >=/.test(sql))).toEqual([]);
  });

  it("does nothing when the table is gone", async () => {
    await env.DB.prepare("DROP TABLE dates").run();
    expect(await dropProjectionTable(runQuery, "dates", {})).toEqual({ dropped: false, rows: 0 });
  });
});
