import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";

const DOC = (key: string) => ({
  doctype: "standard",
  docidentifier: [{ content: key, type: "ISO", primary: true }],
  title: [{ content: key, type: "main", language: ["en"] }],
});

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function ingest(flavor: string, keys: string[]) {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor,
      repo: `relaton/relaton-data-${flavor}`,
      final: true,
      rows: keys.map((key) => ({ key, file: `data/${key.replace(/\W+/g, "-")}.yaml`, data: DOC(key), keys: [] })),
      blobs: {},
    }),
  }));
  expect(res.status).toBe(200);
  await res.text();
}

async function listedKeys(flavor: string): Promise<{ keys: string[]; total: number }> {
  return (await SELF.fetch(`http://localhost/v3/documents/keys?flavor=${flavor}`)).json();
}

async function docCounts(): Promise<Record<string, number>> {
  const body = await (await SELF.fetch("http://localhost/v3/flavors")).json<{ flavors: { flavor: string; doc_count: number }[] }>();
  return Object.fromEntries(body.flavors.map((f) => [f.flavor, f.doc_count]));
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  await ingest("iso", ["ISO 1:2002", "ISO 2:1998", "ISO/IEC 27001:2022"]);
  await ingest("iec", ["IEC 60050:2020", "ISO/IEC 27001:2022"]);
  await ingest("gb", ["GB/T 1—2020", "GB/T 2—2020 Änderung"]);
});

describe("a copublished key ingested by two flavors (#241)", () => {
  it("keeps both flavors' realizations listed under their own flavor", async () => {
    const iso = await listedKeys("iso");
    const iec = await listedKeys("iec");
    expect(iso.keys).toEqual(["ISO 1:2002", "ISO 2:1998", "ISO/IEC 27001:2022"]);
    expect(iec.keys).toEqual(["IEC 60050:2020", "ISO/IEC 27001:2022"]);
  });

  it("keeps doc_count of every flavor equal to its listing total", async () => {
    const counts = await docCounts();
    expect(counts).toEqual({ iso: 3, iec: 2, gb: 2 });
    expect((await listedKeys("iso")).total).toBe(counts.iso);
    expect((await listedKeys("iec")).total).toBe(counts.iec);
  });
});

describe("a key outside Latin-1", () => {
  it("pages through the cursor", async () => {
    const first = await (await SELF.fetch("http://localhost/v3/documents/keys?flavor=gb&limit=1")).json<{ keys: string[]; next_cursor: string }>();
    expect(first.keys).toEqual(["GB/T 1—2020"]);
    const second = await (await SELF.fetch(`http://localhost/v3/documents/keys?flavor=gb&limit=1&cursor=${first.next_cursor}`)).json<{ keys: string[]; next_cursor: string | null }>();
    expect(second).toMatchObject({ keys: ["GB/T 2—2020 Änderung"], next_cursor: null });
  });

  it("still reads an old Latin-1 cursor", async () => {
    const oldCursor = btoa("GB/T 1Ä").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const res = await SELF.fetch(`http://localhost/v3/documents/keys?flavor=gb&cursor=${oldCursor}`);
    expect(res.status).toBe(200);
    const body = await res.json<{ keys: string[] }>();
    expect(body.keys).toEqual(["GB/T 1—2020", "GB/T 2—2020 Änderung"]);
  });
});

describe("re-ingesting either copublisher preserves both realizations (#241)", () => {
  it("keeps both flavors' doc_counts and listings stable", async () => {
    await ingest("iec", ["IEC 60050:2020", "ISO/IEC 27001:2022"]);
    expect(await docCounts()).toEqual({ iso: 3, iec: 2, gb: 2 });
    await ingest("iso", ["ISO 1:2002", "ISO 2:1998", "ISO/IEC 27001:2022"]);
    expect(await docCounts()).toEqual({ iso: 3, iec: 2, gb: 2 });
    expect((await listedKeys("iec")).keys).toEqual(["IEC 60050:2020", "ISO/IEC 27001:2022"]);
  });
});
