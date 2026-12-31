import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import type { RunQuery } from "../src/lib/db_sizes";
import { slimRealizations } from "../src/lib/realization_slim";
import { splitSqlStatements } from "./split-sql";

const runQuery: RunQuery = async (sql, params = []) => {
  const { results } = await env.DB.prepare(sql).bind(...params).all<Record<string, unknown>>();
  return results ?? [];
};

const isoData = JSON.stringify({ title: "ISO edition" });

beforeEach(async () => {
  await env.DB.batch(
    ["DROP TABLE IF EXISTS document_realizations", "DROP TABLE IF EXISTS doc_keys", "DROP TABLE IF EXISTS titles",
      "DROP TABLE IF EXISTS identifiers", "DROP TABLE IF EXISTS dates", "DROP TABLE IF EXISTS contributors",
      "DROP TABLE IF EXISTS relations", "DROP TABLE IF EXISTS classifications", "DROP TABLE IF EXISTS flavors_v2",
      "DROP TABLE IF EXISTS documents_v2"].map((s) => env.DB.prepare(s)),
  );
  for (const sql of [storageV2Sql, realizationsSql, realizationsDigestSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  const inserts = [];
  for (let n = 1; n <= 9; n++) {
    inserts.push(
      env.DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, 'iso', ?2, ?3, 'now')")
        .bind(`ISO ${n}`, `${n}.yaml`, isoData),
      env.DB.prepare(
        "INSERT INTO document_realizations (key, flavor, file, data, docid, indexed_at) VALUES (?1, 'iso', ?2, ?3, ?1, 'now')",
      ).bind(`ISO ${n}`, `${n}.yaml`, isoData),
    );
  }
  inserts.push(
    env.DB.prepare(
      "INSERT INTO document_realizations (key, flavor, file, data, docid, indexed_at) VALUES ('ISO 1', 'iec', 'x.yaml', ?1, 'ISO 1', 'now')",
    ).bind(JSON.stringify({ title: "IEC edition" })),
    env.DB.prepare("UPDATE document_realizations SET data = ?1 WHERE key = 'ISO 2' AND flavor = 'iso'")
      .bind(JSON.stringify({ title: "an older ISO edition" })),
  );
  await env.DB.batch(inserts);
});

async function dataByRealization(): Promise<Record<string, string>> {
  const { results } = await env.DB
    .prepare("SELECT key || '/' || flavor AS id, data FROM document_realizations")
    .all<{ id: string; data: string }>();
  return Object.fromEntries((results ?? []).map((r) => [r.id, r.data]));
}

describe("slimRealizations", () => {
  it("counts the duplicate copies and changes nothing without apply", async () => {
    const before = await dataByRealization();
    const totals = await slimRealizations(runQuery, { apply: false, batchRows: 4 });
    expect(totals.rows).toBe(8);
    expect(totals.bytes).toBe(8 * isoData.length);
    expect(totals.batches).toBe(3);
    expect(await dataByRealization()).toEqual(before);
  });

  it("clears only the copies that are equal to the documents_v2 data of the same key and flavor", async () => {
    const totals = await slimRealizations(runQuery, { apply: true, batchRows: 4 });
    expect(totals.rows).toBe(8);
    const after = await dataByRealization();
    expect(after["ISO 1/iso"]).toBe("");
    expect(after["ISO 9/iso"]).toBe("");
    expect(after["ISO 1/iec"]).toBe(JSON.stringify({ title: "IEC edition" }));
    expect(after["ISO 2/iso"]).toBe(JSON.stringify({ title: "an older ISO edition" }));
    expect((await slimRealizations(runQuery, { apply: false })).rows).toBe(0);
  });

  it("starts after the given rowid so that an interrupted run can continue", async () => {
    const first = await slimRealizations(runQuery, { apply: true, batchRows: 4 });
    const resumed = await slimRealizations(runQuery, { apply: true, afterRowid: first.last_rowid! });
    expect(resumed).toMatchObject({ rows: 0, batches: 0 });
    await expect(slimRealizations(runQuery, { apply: true, afterRowid: "1; DROP TABLE documents_v2" })).rejects.toThrow(
      /not an integer rowid/,
    );
  });
});
