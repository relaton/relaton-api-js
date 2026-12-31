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
import { getRealization, getRealizationByDocid } from "../src/lib/realizations";

type Row = { key: string; file: string; data: Record<string, unknown>; keys: string[] };

async function ingest(flavor: string, rows: Row[]) {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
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

function document(key: string, docid: string, type: string, title: string): Row {
  return {
    key,
    file: `data/${key.replace(/\W+/g, "-")}.yaml`,
    data: {
      doctype: "standard",
      docidentifier: [{ content: docid, type, primary: true }],
      title: [{ content: title, type: "main", language: ["en"] }],
    },
    keys: [key],
  };
}

async function storedRows(key: string): Promise<Record<string, { data: string; digest: string | null }>> {
  const { results } = await env.DB
    .prepare("SELECT flavor, data, digest FROM document_realizations WHERE key = ?1 ORDER BY flavor")
    .bind(key)
    .all<{ flavor: string; data: string; digest: string | null }>();
  return Object.fromEntries((results ?? []).map((r) => [r.flavor, { data: r.data, digest: r.digest }]));
}

const titleOf = (data: Record<string, unknown> | undefined) =>
  (data?.title as Array<{ content: string }> | undefined)?.[0]?.content;

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, latencySql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  await ingest("iso", [
    document("ISO/IEC 27001:2013", "ISO/IEC 27001:2013", "ISO", "Security techniques — ISO edition"),
    document("ISO/IEC DIR 1", "ISO/IEC DIR 1 (ISO)", "ISO", "Directives (ISO Supplement)"),
  ]);
  await ingest("iec", [
    document("ISO/IEC 27001:2013", "ISO/IEC 27001:2013", "IEC", "Security techniques — IEC edition"),
    document("ISO/IEC DIR 1", "ISO/IEC DIR 1 (IEC)", "IEC", "Directives (IEC Supplement)"),
  ]);
  await ingest("alpha", [document("XYZ 1", "XYZ 1 (alpha)", "XYZ", "Alpha edition")]);
  await ingest("beta", [document("XYZ 1", "XYZ 1 (beta)", "XYZ", "Beta edition")]);
});

describe("realization bodies outside D1 (relaton-api-js#320, #370)", () => {
  it("stores no copy of the data for the realization that documents_v2 holds", async () => {
    const stored = await storedRows("ISO/IEC 27001:2013");
    expect(stored.iso!.data).toBe("");
  });

  it("stores a secondary realization's body in R2: data = '' with its digest in the row", async () => {
    const stored = await storedRows("ISO/IEC 27001:2013");
    expect(stored.iec!.data).toBe("");
    expect(stored.iec!.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // documents_v2 holds only the primary flavor's row for the Work.
    const dv2 = await env.DB.prepare("SELECT flavor FROM documents_v2 WHERE key = 'ISO/IEC 27001:2013'").first<{ flavor: string }>();
    expect(dv2?.flavor).toBe("iso");
  });

  it("reads a secondary realization's body from R2 by its digest", async () => {
    const doc = await getRealization(env.DB, "ISO/IEC 27001:2013", "iec", env.BUCKET);
    expect(doc?.flavor).toBe("iec");
    expect(titleOf(doc?.data)).toBe("Security techniques — IEC edition");
    const byDocid = await getRealizationByDocid(env.DB, "ISO/IEC DIR 1 (IEC)", env.BUCKET);
    expect(byDocid?.flavor).toBe("iec");
    expect(titleOf(byDocid?.data)).toBe("Directives (IEC Supplement)");
  });

  it("reads the data of a primary realization from documents_v2 by key and flavor", async () => {
    const doc = await getRealization(env.DB, "ISO/IEC 27001:2013", "iso", env.BUCKET);
    expect(doc?.flavor).toBe("iso");
    expect(titleOf(doc?.data)).toBe("Security techniques — ISO edition");
  });

  it("reads the data of a primary realization from documents_v2 by its unique docid", async () => {
    const doc = await getRealizationByDocid(env.DB, "ISO/IEC DIR 1 (ISO)", env.BUCKET);
    expect(doc?.flavor).toBe("iso");
    expect(titleOf(doc?.data)).toBe("Directives (ISO Supplement)");
  });

  it("gives the data back to a realization whose flavor loses documents_v2 to another primary flavor", async () => {
    const stored = await storedRows("XYZ 1");
    expect(stored.beta!.data).toBe("");
    expect(stored.alpha!.data).toBe("");
    expect(stored.alpha!.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(stored.alpha!.digest).not.toBe(stored.beta!.digest);
    expect(titleOf((await getRealization(env.DB, "XYZ 1", "alpha", env.BUCKET))?.data)).toBe("Alpha edition");
    expect(titleOf((await getRealization(env.DB, "XYZ 1", "beta", env.BUCKET))?.data)).toBe("Beta edition");
    expect(titleOf((await getRealizationByDocid(env.DB, "XYZ 1 (alpha)", env.BUCKET))?.data)).toBe("Alpha edition");
  });

  it("serves the primary realization over HTTP", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%20DIR%201%20(ISO)");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Flavor")).toBe("iso");
    const body = await res.json<{ title: { content: string }[] }>();
    expect(body.title[0]!.content).toBe("Directives (ISO Supplement)");
  });
});
