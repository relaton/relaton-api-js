import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { docBodyOf } from "../src/lib/doc_bodies";

type Row = { key: string; file: string; data: Record<string, unknown>; keys: string[] };

const adminHeaders = () => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${(env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN}`,
});

async function ingest(flavor: string, rows: Row[]) {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({
      flavor,
      repo: `relaton/relaton-data-${flavor}`,
      final: true,
      relatonVersion: "3.1.51",
      rows,
      aliasKeys: [],
      blobs: {},
    }),
  });
  expect(res.status).toBe(200);
  await res.text();
}

async function reconcile(flavor: string, before: string) {
  const res = await SELF.fetch(`http://localhost/admin/reconcile-v2/${flavor}`, {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify({ before }),
  });
  expect(res.status).toBe(200);
  await res.text();
}

function document(key: string, title: string): Row {
  return {
    key,
    file: `data/${key.replace(/\W+/g, "-")}.yaml`,
    data: {
      doctype: "standard",
      docidentifier: [{ content: key, type: "IEEE", primary: true }],
      title: [{ content: title, type: "main", language: ["en"] }],
    },
    keys: [key],
  };
}

// The body lives in R2 once the ingest offloads it (#320): read through the
// same resolver the API uses.
async function work(key: string) {
  const row = await env.DB
    .prepare("SELECT flavor, data, digest FROM documents_v2 WHERE key = ?1")
    .bind(key)
    .first<{ flavor: string; data: string | null; digest: string | null }>();
  if (!row) return null;
  return { flavor: row.flavor, data: (await docBodyOf(env.BUCKET, row)) ?? "" };
}

async function tokenCount(key: string) {
  const row = await env.DB
    .prepare("SELECT COUNT(*) AS n FROM doc_keys WHERE document = ?1")
    .bind(key)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const titleOf = (data: string | undefined) =>
  (JSON.parse(data ?? "{}").title as Array<{ content: string }> | undefined)?.[0]?.content;

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("secondary realization in a full wave", () => {
  beforeAll(async () => {
    for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, latencySql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
      await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
    }
    await ingest("iec", [document("IEC 62000", "IEC edition")]);
    await ingest("ieee", [
      document("IEC 61523.3", "First wave"),
      document("IEC 62000", "IEEE edition"),
      document("IEEE Std 1-2000", "Primary row"),
    ]);
    await tick();
    const before = new Date().toISOString();
    await tick();
    await ingest("ieee", [
      document("IEC 61523.3", "Second wave"),
      document("IEC 62000", "IEEE edition again"),
      document("IEEE Std 1-2000", "Primary row"),
    ]);
    await reconcile("ieee", before);
  });

  it("keeps a Work that only the wave's flavor publishes", async () => {
    expect((await work("IEC 61523.3"))?.flavor).toBe("ieee");
    expect(await tokenCount("IEC 61523.3")).toBeGreaterThan(0);
  });

  it("refreshes the data of a Work that the wave's flavor owns", async () => {
    expect(titleOf((await work("IEC 61523.3"))?.data)).toBe("Second wave");
  });

  it("never takes a Work that the primary flavor owns", async () => {
    const owned = await work("IEC 62000");
    expect(owned?.flavor).toBe("iec");
    expect(titleOf(owned?.data)).toBe("IEC edition");
  });

  it("keeps the primary rows of the wave", async () => {
    expect((await work("IEEE Std 1-2000"))?.flavor).toBe("ieee");
  });
});
