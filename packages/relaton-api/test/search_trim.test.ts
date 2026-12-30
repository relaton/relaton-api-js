import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import type { RunQuery } from "../src/lib/db_sizes";
import { dedupeTitleRows } from "../src/lib/search_trim";
import { projectTitleRows } from "../src/lib/storage2";
import { splitSqlStatements } from "./split-sql";

const runQuery: RunQuery = async (sql, params = []) => {
  const { results } = await env.DB.prepare(sql).bind(...params).all<Record<string, unknown>>();
  return results ?? [];
};

async function titles(document: string): Promise<Array<{ lang: string | null; type: string | null; text: string }>> {
  const { results } = await env.DB
    .prepare("SELECT lang, type, text FROM titles WHERE document = ?1 ORDER BY type, text, lang")
    .bind(document)
    .all<{ lang: string | null; type: string | null; text: string }>();
  return results ?? [];
}

beforeEach(async () => {
  await env.DB.batch(
    ["documents_v2", "doc_keys", "titles", "identifiers", "dates", "contributors", "relations", "classifications", "flavors_v2"]
      .map((t) => env.DB.prepare(`DROP TABLE IF EXISTS ${t}`)),
  );
  await env.DB.batch(splitSqlStatements(storageV2Sql).map((s) => env.DB.prepare(s)));
  const docs = ["ISO 1", "ISO 2", "ISO 3"];
  await env.DB.batch([
    ...docs.map((key, i) =>
      env.DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, 'iso', ?2, '{}', 'now')")
        .bind(key, `${i}.yaml`),
    ),
    // ISO 1: two duplicate main/title-main pairs (en and zh) and a distinct title-main
    env.DB.prepare(
      "INSERT INTO titles (document, lang, type, text) VALUES " +
        "('ISO 1', 'en', 'main', 'Quality'), ('ISO 1', 'en', 'title-main', 'Quality'), " +
        "('ISO 1', 'en', 'title-main', 'Other'), ('ISO 1', 'zh', 'main', '质量'), ('ISO 1', 'zh', 'title-main', '质量')",
    ),
    // ISO 2: same text, different languages — not a duplicate
    env.DB.prepare(
      "INSERT INTO titles (document, lang, type, text) VALUES ('ISO 2', 'en', 'main', 'Quality'), ('ISO 2', 'zh', 'title-main', 'Quality')",
    ),
    // ISO 3: a duplicate pair with a NULL language
    env.DB.prepare(
      "INSERT INTO titles (document, lang, type, text) VALUES ('ISO 3', NULL, 'main', 'Solo'), ('ISO 3', NULL, 'title-main', 'Solo')",
    ),
  ]);
});

describe("projectTitleRows (relaton-api-js#355)", () => {
  it("collapses a main/title-main pair with the same language and text", () => {
    const rows = projectTitleRows({
      title: [
        { language: "en", type: "title-main", content: "Quality" },
        { language: "en", type: "main", content: "Quality" },
      ],
    });
    expect(rows).toEqual([{ lang: "en", type: "main", text: "Quality" }]);
  });

  it("keeps a title-main that has no matching main, and differing languages", () => {
    const rows = projectTitleRows({
      title: [
        { language: "en", type: "title-main", content: "Quality" },
        { language: "zh", type: "title-main", content: "Quality" },
        { language: "en", type: "title-main", content: "Other" },
      ],
    });
    expect(rows.map((r) => `${r.lang}:${r.type}:${r.text}`)).toEqual([
      "en:title-main:Quality",
      "zh:title-main:Quality",
      "en:title-main:Other",
    ]);
  });
});

describe("dedupeTitleRows", () => {
  it("counts the duplicate rows and changes nothing without apply", async () => {
    const before = await titles("ISO 1");
    const totals = await dedupeTitleRows(runQuery, { apply: false, batchRows: 2 });
    expect(totals.rows).toBe(3);
    expect(totals.batches).toBe(2);
    expect(totals.last_key).toBe("ISO 3");
    expect(await titles("ISO 1")).toEqual(before);
  });

  it("deletes only the title-main rows that duplicate a main row", async () => {
    const totals = await dedupeTitleRows(runQuery, { apply: true, batchRows: 2 });
    expect(totals.rows).toBe(3);
    expect((await titles("ISO 1")).map((t) => `${t.lang}:${t.type}:${t.text}`)).toEqual([
      "en:main:Quality",
      "zh:main:质量",
      "en:title-main:Other",
    ]);
    expect((await titles("ISO 2")).map((t) => `${t.lang}:${t.type}:${t.text}`)).toEqual([
      "en:main:Quality",
      "zh:title-main:Quality",
    ]);
    expect((await titles("ISO 3")).map((t) => `${t.lang}:${t.type}:${t.text}`)).toEqual(["null:main:Solo"]);
    // a second run finds nothing left
    expect((await dedupeTitleRows(runQuery, { apply: true })).rows).toBe(0);
  });

  it("resumes after a document key", async () => {
    const totals = await dedupeTitleRows(runQuery, { apply: true, afterKey: "ISO 1", batchRows: 1 });
    expect(totals.rows).toBe(1);
    expect((await titles("ISO 1")).length).toBe(5);
    expect((await titles("ISO 3")).length).toBe(1);
  });
});
