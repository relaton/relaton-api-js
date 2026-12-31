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
import { splitSqlStatements } from "./split-sql";

const STORED_KEY = "ISO 19011";
const AMBIGUOUS_REFERENCE = "iso 19011:2018";
const LOOKUP_FORMS = {
  key: STORED_KEY,
  "lookup key": "iso 19011 : 2018",
  "lookup key without hyphens": "ISO-19011:2018",
  "secondary identifier": "Printed Name 19011",
};

const RELATION_ROUTES = {
  timeline: (key: string) => `/v3/documents/${encodeURIComponent(key)}/timeline`,
  graph: (key: string) => `/v3/documents/${encodeURIComponent(key)}/graph`,
  chain: (key: string) => `/v3/citations/${encodeURIComponent(key)}/chain`,
};

const unreadableBucket = { get: () => { throw new Error("the body was read"); } };

async function fetchWithoutBodies(path: string): Promise<Response> {
  return createApp({}).request(`http://localhost${path}`, {}, { ...env, BUCKET: unreadableBucket });
}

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
      relatonVersion: "3.1.14",
      rows: [{
        key: STORED_KEY,
        file: "data/iso-19011.yaml",
        data: {
          docidentifier: [
            { content: "ISO 19011:2018", type: "ISO", primary: true },
            { content: "Printed Name 19011", type: "ISO" },
          ],
          title: [{ content: "Guidelines for auditing", type: "main", language: "en" }],
        },
        keys: ["ISO19011:2018"],
      }, {
        key: "ZZZ 1",
        file: "data/zzz-1.yaml",
        data: {
          docidentifier: [{ content: AMBIGUOUS_REFERENCE, type: "ISO", primary: true }],
          title: [{ content: "Another record", type: "main", language: "en" }],
        },
        keys: ["ZZZ1"],
      }],
      blobs: {},
    }),
  }));
  expect(res.status, await res.clone().text()).toBe(200);
  await env.DB.prepare("UPDATE documents_v2 SET data = '', digest = ?1 WHERE key = ?2")
    .bind(`sha256:${"a".repeat(64)}`, STORED_KEY).run();
});

describe.each(Object.entries(RELATION_ROUTES))("the %s route", (_route, pathOf) => {
  it.each(Object.entries(LOOKUP_FORMS))("finds the record by %s and does not read its body", async (_form, reference) => {
    const res = await fetchWithoutBodies(pathOf(reference));
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await res.json<{ root: { key: string } }>()).root.key).toBe(STORED_KEY);
  });

  it("prefers a lookup key match over an identifier match", async () => {
    const res = await fetchWithoutBodies(pathOf(AMBIGUOUS_REFERENCE));
    expect((await res.json<{ root: { key: string } }>()).root.key).toBe(STORED_KEY);
  });

  it("answers 404 for an unknown key", async () => {
    expect((await fetchWithoutBodies(pathOf("NOPE-999"))).status).toBe(404);
  });
});

describe("the record route", () => {
  it("still needs the body", async () => {
    const res = await fetchWithoutBodies(`/v3/documents/${encodeURIComponent(STORED_KEY)}`);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("the body was read");
  });
});
