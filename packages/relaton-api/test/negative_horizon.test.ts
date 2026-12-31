import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { createApp } from "../src/app";
import { isAuthoritativeYear } from "../src/lib/dataset_horizon";
import { splitSqlStatements } from "./split-sql";

const HORIZON = "2026-12-24";

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((statement) => env.DB.prepare(statement)));
  }
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN ?? "";
  const res = await SELF.fetch(new Request("http://localhost/admin/ingest-v2/iso", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      lastModified: HORIZON,
      relatonVersion: "3.1.14",
      rows: [{
        key: "ISO 9001:2015",
        file: "data/iso-9001-2015.yaml",
        data: {
          docidentifier: [{ content: "ISO 9001:2015", type: "ISO", primary: true }],
          title: [{ content: "Quality management systems", type: "main", language: "en" }],
        },
        keys: ["ISO9001:2015"],
      }],
      blobs: {},
    }),
  }));
  expect(res.status, await res.clone().text()).toBe(200);
});

async function miss(path: string): Promise<Response> {
  return createApp({}).request(`http://localhost${path}`, {}, env);
}

describe("the dataset horizon on an unknown key's 404 (relaton-api-js#354)", () => {
  it("marks a dated key older than the horizon authoritative and edge-cacheable", async () => {
    const res = await miss(`/v3/documents/${encodeURIComponent("ISO 9001:2020")}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Relaton-Flavor")).toBe("iso");
    expect(res.headers.get("X-Relaton-Dataset-Last-Modified")).toBe(HORIZON);
    expect(res.headers.get("X-Relaton-Dataset-Indexed-At")).toBeTruthy();
    expect(res.headers.get("X-Relaton-Negative")).toBe("authoritative");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await res.json()).toMatchObject({ status: 404, detail: "unknown key ISO 9001:2020" });
  });

  it("marks a key in the horizon year provisional and not cacheable", async () => {
    const res = await miss(`/v3/documents/${encodeURIComponent("ISO 9001:2026")}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Relaton-Flavor")).toBe("iso");
    expect(res.headers.get("X-Relaton-Negative")).toBe("provisional");
    expect(res.headers.get("Cache-Control")).toBeNull();
  });

  it("marks an undated key provisional", async () => {
    const res = await miss(`/v3/documents/${encodeURIComponent("ISO 9002")}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Relaton-Negative")).toBe("provisional");
  });

  it("carries no horizon for a flavor with no dataset row", async () => {
    const res = await miss(`/v3/documents/${encodeURIComponent("GB 50016-2014")}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Relaton-Negative")).toBeNull();
    expect(res.headers.get("X-Relaton-Flavor")).toBeNull();
    expect(res.headers.get("X-Relaton-Dataset-Last-Modified")).toBeNull();
  });

  it("carries no horizon for a key no grammar parses", async () => {
    const res = await miss(`/v3/documents/${encodeURIComponent("not an identifier")}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Relaton-Negative")).toBeNull();
  });

  it("attributes the miss path phases in Server-Timing without changing the horizon headers", async () => {
    const res = await miss(`/v3/documents/${encodeURIComponent("ISO 9001:2020")}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Relaton-Flavor")).toBe("iso");
    expect(res.headers.get("X-Relaton-Dataset-Last-Modified")).toBe(HORIZON);
    expect(res.headers.get("X-Relaton-Negative")).toBe("authoritative");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    const header = res.headers.get("Server-Timing") ?? "";
    const names = header.split(",").map((part) => part.trim().split(";")[0]);
    expect(names).toEqual(expect.arrayContaining(["miss", "horizon", "remote", "d1"]));
    expect(header).toMatch(/d1;dur=[\d.]+;desc="rows_read=\d+"/);
  });
});

describe("isAuthoritativeYear", () => {
  it("requires a dated key strictly before the horizon year", () => {
    expect(isAuthoritativeYear(2014, "2026-12-24")).toBe(true);
    expect(isAuthoritativeYear("2014", "2026-12-24")).toBe(true);
    expect(isAuthoritativeYear(2026, "2026-12-24")).toBe(false);
    expect(isAuthoritativeYear(null, "2026-12-24")).toBe(false);
    expect(isAuthoritativeYear(2014, null)).toBe(false);
  });
});
