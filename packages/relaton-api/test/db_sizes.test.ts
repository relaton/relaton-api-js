import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import { backfillHeadroom, D1_SIZE_GATE_BYTES, measureDatabase, sizeGate, sizeReport, type RunQuery } from "../src/lib/db_sizes";
import { splitSqlStatements } from "./split-sql";

const runQuery: RunQuery = async (sql, params = []) => {
  const { results } = await env.DB.prepare(sql).bind(...params).all<Record<string, unknown>>();
  return results ?? [];
};

const failingOn = (pattern: RegExp): RunQuery => async (sql, params) => {
  if (pattern.test(sql)) throw new Error("not authorized: SQLITE_AUTH");
  return runQuery(sql, params);
};

beforeAll(async () => {
  for (const sql of [storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, trigramSql, latencySql, realizationsSql, realizationsDigestSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  const data = JSON.stringify({ title: "x".repeat(2000) });
  const inserts = [];
  for (let n = 1; n <= 30; n++) {
    const key = `ISO ${n}`;
    inserts.push(
      env.DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, 'iso', ?2, ?3, 'now')")
        .bind(key, `data/${n}.yaml`, data),
      env.DB.prepare(
        `INSERT INTO documents_search (key, flavor, file, docid, title, norm, undated_norm, allparts_norm)
         VALUES (?1, 'iso', ?2, ?1, 'Quality management', ?3, ?3, ?3)`,
      ).bind(key, `data/${n}.yaml`, `ISO${n}`),
    );
  }
  inserts.push(
    env.DB.prepare(
      "INSERT INTO document_realizations (key, flavor, file, data, docid, indexed_at) VALUES ('ISO 1', 'iec', 'x.yaml', ?1, 'IEC 1', 'now')",
    ).bind(data),
  );
  await env.DB.batch(inserts);
});

describe("sizeReport", () => {
  it("sorts the objects by size and gives the share of the file", () => {
    const report = sizeReport({
      source: "dbstat",
      page_size: 4096,
      page_count: 100,
      freelist_count: 10,
      objects: [
        { name: "small", kind: "index", table: "t", bytes: 4096 },
        { name: "t", kind: "table", table: "t", bytes: 4096 * 50, rows: 7 },
      ],
    });
    expect(report.file_bytes).toBe(409600);
    expect(report.free_bytes).toBe(40960);
    expect(report.objects.map((o) => o.name)).toEqual(["t", "small"]);
    expect(report.objects[0]!.percent).toBe(50);
    expect(report.objects[1]!.percent).toBe(1);
  });
});

describe("measureDatabase", { timeout: 60_000 }, () => {
  it("estimates every table, index and FTS shadow table when dbstat is refused", async () => {
    const report = await measureDatabase(failingOn(/dbstat/i), { chunkRows: 7, fileBytes: 123_456 });
    expect(report.source).toBe("estimate");
    const byName = new Map(report.objects.map((o) => [o.name, o]));
    expect(byName.get("documents_v2")).toMatchObject({ kind: "table", rows: 30 });
    expect(byName.get("documents_v2")!.bytes).toBeGreaterThan(30 * 2000);
    expect(byName.get("document_realizations")).toMatchObject({ kind: "table", rows: 1 });
    expect(byName.get("idx_ds_norm_order")).toMatchObject({ kind: "index", table: "documents_search" });
    expect(byName.get("idx_ds_norm_order")!.bytes).toBeGreaterThan(0);
    expect(byName.get("documents_search_trigram_data")).toMatchObject({ kind: "fts", table: "documents_search_trigram" });
    expect(byName.get("documents_search_trigram_data")!.bytes).toBeGreaterThan(0);
    expect(byName.has("documents_search_trigram")).toBe(false);
    expect(report.file_bytes).toBe(report.page_count === null ? 123_456 : report.page_count * report.page_size!);
  });

  it("takes the page bytes of each table and index from dbstat when D1 allows it", async () => {
    const withDbstat: RunQuery = async (sql, params) =>
      /dbstat/.test(sql) ? [{ bytes: params?.[0] === "documents_v2" ? 8192 : 4096 }] : runQuery(sql, params);
    const report = await measureDatabase(withDbstat);
    expect(report.source).toBe("dbstat");
    expect(report.errors).toEqual([]);
    expect(report.objects[0]).toMatchObject({ name: "documents_v2", bytes: 8192 });
    expect(report.objects.find((o) => o.name === "idx_ds_norm_order")).toMatchObject({ kind: "index", bytes: 4096 });
  });

  it("counts UTF-8 bytes, not characters, of non-ASCII text", async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS cjk_titles (title TEXT NOT NULL)").run();
    await env.DB.prepare("INSERT INTO cjk_titles (title) VALUES (?1)").bind("漢字".repeat(100)).run();
    const report = await measureDatabase(failingOn(/dbstat/i));
    expect(report.objects.find((o) => o.name === "cjk_titles")!.bytes).toBeGreaterThanOrEqual(600);
    await env.DB.prepare("DROP TABLE cjk_titles").run();
  });

  it("keeps the dbstat sizes and estimates only the objects that dbstat could not read", async () => {
    const partly: RunQuery = async (sql, params) => {
      if (!/dbstat/.test(sql)) return runQuery(sql, params);
      if (params?.[0] === "documents_v2") throw new Error("D1_ERROR: exceeded CPU time limit");
      return [{ bytes: 4096 }];
    };
    const report = await measureDatabase(partly);
    expect(report.source).toBe("mixed");
    expect(report.errors.map((e) => e.name)).toEqual(["dbstat documents_v2"]);
    expect(report.objects.find((o) => o.name === "documents_v2")).toMatchObject({ source: "estimate", rows: 30 });
    expect(report.objects.find((o) => o.name === "idx_ds_norm_order")).toMatchObject({ source: "dbstat", bytes: 4096 });
  });

  it("walks a table in rowid chunks so that no single query reads the whole table", async () => {
    const seen: string[] = [];
    const recording: RunQuery = async (sql, params) => {
      if (/FROM "documents_v2" .*ORDER BY rowid LIMIT 7/s.test(sql)) seen.push(sql);
      return failingOn(/dbstat/i)(sql, params);
    };
    await measureDatabase(recording, { chunkRows: 7 });
    expect(seen.length).toBeGreaterThanOrEqual(5);
  });

  it("names the objects it could not measure and goes on with the rest", async () => {
    const report = await measureDatabase(failingOn(/dbstat|FROM "document_realizations"/i), { chunkRows: 100 });
    expect(report.errors.map((e) => e.name)).toContain("document_realizations");
    expect(report.objects.some((o) => o.name === "documents_v2")).toBe(true);
  });
});

describe("backfillHeadroom", () => {
  it("adds the three lane-key indexes and the trigram FTS that the #188 rewrite changes", () => {
    const report = sizeReport({
      source: "dbstat",
      page_size: 4096,
      page_count: 1000,
      freelist_count: 0,
      objects: [
        { name: "idx_ds_norm_order", kind: "index", table: "documents_search", bytes: 200 },
        { name: "idx_ds_undated", kind: "index", table: "documents_search", bytes: 300 },
        { name: "idx_ds_allparts", kind: "index", table: "documents_search", bytes: 400 },
        { name: "idx_ds_flavor", kind: "index", table: "documents_search", bytes: 9999 },
        { name: "documents_search_trigram_data", kind: "fts", table: "documents_search_trigram", bytes: 1000 },
        { name: "documents_search_trigram_idx", kind: "fts", table: "documents_search_trigram", bytes: 50 },
      ],
    });
    const headroom = backfillHeadroom(report);
    expect(headroom.indexes_bytes).toBe(900);
    expect(headroom.trigram_bytes).toBe(1050);
    expect(headroom.worst_case_bytes).toBe(1950);
    expect(headroom.limit_bytes).toBe(10_000_000_000);
    expect(headroom.free_after_bytes).toBe(10_000_000_000 - 4096 * 1000 - 1950);
    expect(headroom.unmeasured).toEqual([]);
  });

  it("names the lane-key objects that the report does not hold", () => {
    const report = sizeReport({ source: "estimate", page_size: null, page_count: null, freelist_count: null, objects: [] });
    const headroom = backfillHeadroom(report);
    expect(headroom.free_after_bytes).toBeNull();
    expect(headroom.unmeasured).toContain("idx_ds_norm_order");
    expect(headroom.unmeasured).toContain("documents_search_trigram_data");
  });
});

describe("sizeGate (relaton-api-js#356)", () => {
  it("fails at or over the 9 GB gate and passes below it", () => {
    expect(sizeGate({ file_bytes: D1_SIZE_GATE_BYTES - 1 }).over).toBe(false);
    expect(sizeGate({ file_bytes: D1_SIZE_GATE_BYTES }).over).toBe(true);
    expect(sizeGate({ file_bytes: 9_500_000_000 }).over).toBe(true);
    expect(sizeGate({ file_bytes: null }).over).toBe(false);
  });

  it("takes a custom gate", () => {
    expect(sizeGate({ file_bytes: 500 }, 1000)).toEqual({ limit_bytes: 1000, file_bytes: 500, over: false });
  });
});
