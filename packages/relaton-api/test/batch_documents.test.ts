import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { load as loadYaml } from "js-yaml";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import { splitSqlStatements } from "./split-sql";

// POST /v3/documents/batch: many queries, one request, one result per query.
// The lanes it walks are the identity lanes of GET /v3/documents/{key}, so
// the records it returns are the ones the single-document route serves.

const ISO_9001_2015 = {
  doctype: "standard",
  language: ["en"],
  script: ["Latn"],
  edition: 5,
  docidentifier: [
    { content: "ISO 9001:2015", type: "ISO", primary: true },
    { content: "Printed Name 9001", type: "ISO" },
  ],
  title: [{ content: "Quality management systems — Requirements", type: "main", language: ["en"], script: ["Latn"] }],
  date: [{ type: "published", on: "2015-09-15" }],
  contributor: [
    { organization: { name: "International Organization for Standardization", abbreviation: "ISO" }, role: [{ type: "publisher" }] },
  ],
};

const ISO_9001_2008 = {
  doctype: "standard",
  docidentifier: [{ content: "ISO 9001:2008", type: "ISO", primary: true }],
  title: [{ content: "Quality management systems — Requirements (2008)", type: "main", language: ["en"] }],
  date: [{ type: "published", on: "2008-11-15" }],
};

// Stored under its undated key, identified by its dated edition: the
// most-recent-reference transform applies on an undated query.
const ISO_19011 = {
  doctype: "standard",
  docidentifier: [
    { content: "ISO 19011:2018", type: "ISO", primary: true },
    { content: "Printed Name 19011", type: "ISO" },
  ],
  title: [{ content: "Guidelines for auditing management systems", type: "main", language: ["en"] }],
  date: [{ type: "published", on: "2018-07-01" }],
};

const ISO_IEC_DIR_1_ISO = {
  doctype: "standard",
  docidentifier: [{ content: "ISO/IEC DIR 1 (ISO)", type: "ISO", primary: true }],
  title: [{ content: "ISO/IEC Directives, Part 1 (ISO Supplement)", type: "main", language: ["en"] }],
  date: [{ type: "published", on: "2024-05-01" }],
};

const ISO_IEC_DIR_1_IEC = {
  doctype: "standard",
  docidentifier: [{ content: "ISO/IEC DIR 1 (IEC)", type: "IEC", primary: true }],
  title: [{ content: "ISO/IEC Directives, Part 1 (IEC Supplement)", type: "main", language: ["en"] }],
  date: [{ type: "published", on: "2024-05-01" }],
};

const RFC_8446 = {
  doctype: "standard",
  docidentifier: [{ content: "RFC 8446", type: "IETF", primary: true }],
  title: [{ content: "The Transport Layer Security (TLS) Protocol Version 1.3", type: "main", language: ["en"] }],
  date: [{ type: "published", on: "2018-08-01" }],
};

interface BatchResult {
  query: string;
  status: "found" | "not_found";
  key?: string;
  flavor?: string;
  matched_by?: string;
  indexed_at?: string;
  availability?: string;
  record?: Record<string, unknown>;
  content?: string;
}

interface BatchBody {
  results: BatchResult[];
  summary: { total: number; found: number; not_found: number };
}

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function ingest(
  flavor: string,
  rows: { key: string; file: string; data: Record<string, unknown>; keys: string[] }[],
) {
  const res = await SELF.fetch(
    `http://localhost/admin/ingest-v2/${flavor}`,
    auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor,
        repo: `relaton/relaton-data-${flavor}`,
        final: true,
        relatonVersion: "3.1.51",
        rows,
        blobs: {},
      }),
    }),
  );
  expect(res.status, await res.clone().text()).toBe(200);
  await res.text();
}

async function batch(body: unknown): Promise<Response> {
  return SELF.fetch("http://localhost/v3/documents/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function batchOk(body: unknown): Promise<BatchBody> {
  const res = await batch(body);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json<BatchBody>();
}

/** The record the single-document route serves, without its per-response extras. */
async function singleRecord(path: string): Promise<Record<string, unknown>> {
  const res = await SELF.fetch(`http://localhost${path}`);
  expect(res.status, await res.clone().text()).toBe(200);
  const body = await res.json<Record<string, unknown>>();
  delete body.availability;
  delete body.access;
  return body;
}

/** The response body as text, whatever its media type (avoids workerd's .text() warning on non-text types). */
async function bodyText(res: Response): Promise<string> {
  return new TextDecoder().decode(await res.arrayBuffer());
}

beforeAll(async () => {
  for (const sql of [
    schemaSql,
    storageV2Sql,
    searchV2Sql,
    dropV1Sql,
    trigramSql,
    latencySql,
    realizationsSql, realizationsDigestSql,
    storeProtocolSql,
    otherTitlesSql, otherTitlesFtsSql,
  ]) {
    await env.DB.batch(splitSqlStatements(sql).map((statement) => env.DB.prepare(statement)));
  }

  await ingest("iso", [
    { key: "ISO 9001:2015", file: "data/iso-9001-2015.yaml", data: ISO_9001_2015, keys: ["ISO9001:2015"] },
    { key: "ISO 9001:2008", file: "data/iso-9001-2008.yaml", data: ISO_9001_2008, keys: ["ISO9001:2008"] },
    { key: "ISO 19011", file: "data/iso-19011.yaml", data: ISO_19011, keys: ["ISO19011:2018"] },
    { key: "ISO/IEC DIR 1", file: "static/iso-iec-dir-1.yaml", data: ISO_IEC_DIR_1_ISO, keys: ["ISO/IECDIR1", "ISO/IECDIR1(ISO)"] },
    {
      key: "ISO/IEC 27001:2013",
      file: "data/iso-iec-27001-2013.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC 27001:2013", type: "ISO", primary: true }],
        title: [{ content: "Information security management systems — ISO edition", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2013-10-01" }],
      },
      keys: ["ISO/IEC27001:2013", "ISO/IEC27001"],
    },
  ]);
  // IEC publishes its own realization of the ISO/IEC DIR 1 Work.
  await ingest("iec", [
    { key: "ISO/IEC DIR 1", file: "data/iec-iso-iec-dir-1.yaml", data: ISO_IEC_DIR_1_IEC, keys: ["ISO/IECDIR1", "ISO/IECDIR1(IEC)"] },
    {
      key: "ISO/IEC 27001:2013",
      file: "data/iec-iso-iec-27001-2013.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC 27001:2013", type: "IEC", primary: true }],
        title: [{ content: "Information security management systems — IEC edition", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2013-10-01" }],
      },
      keys: ["ISO/IEC27001:2013"],
    },
  ]);
  await ingest("ietf", [
    { key: "RFC 8446", file: "rfc8446.yaml", data: RFC_8446, keys: ["RFC8446"] },
  ]);
});

describe("POST /v3/documents/batch", () => {
  it("answers one result per query, in request order, across every identity lane", async () => {
    const queries = [
      "ISO 9001:2015",
      "RFC 8446",
      "NOPE 999",
      "iso 9001 : 2015",
      "ISO-19011:2018",
      "Printed Name 19011",
      "iso/is/9001/year-2015",
      "ISO/IEC DIR 1 (IEC)",
      "ISO 9001",
      "ISO 19011",
      "ISO 9001:2015",
    ];
    const body = await batchOk({ queries });

    expect(body.results.map((r) => r.query)).toEqual(queries);
    expect(body.summary).toEqual({ total: 11, found: 10, not_found: 1 });

    const slot = (i: number) => body.results[i]!;
    expect([slot(0).status, slot(0).key, slot(0).flavor, slot(0).matched_by]).toEqual(["found", "ISO 9001:2015", "iso", "key"]);
    expect([slot(1).status, slot(1).key, slot(1).flavor, slot(1).matched_by]).toEqual(["found", "RFC 8446", "ietf", "key"]);
    expect(slot(2)).toEqual({ query: "NOPE 999", status: "not_found" });
    expect([slot(3).status, slot(3).key, slot(3).matched_by]).toEqual(["found", "ISO 9001:2015", "lookup"]);
    expect([slot(4).status, slot(4).key, slot(4).matched_by]).toEqual(["found", "ISO 19011", "lookup"]);
    expect([slot(5).status, slot(5).key, slot(5).matched_by]).toEqual(["found", "ISO 19011", "docid"]);
    expect([slot(6).status, slot(6).key, slot(6).matched_by]).toEqual(["found", "ISO 9001:2015", "slug"]);
    expect([slot(7).status, slot(7).key, slot(7).flavor, slot(7).matched_by]).toEqual(["found", "ISO/IEC DIR 1", "iec", "docid"]);
    // Undated queries answer with the newest edition in the
    // most-recent-reference form.
    expect([slot(8).status, slot(8).key, slot(8).matched_by]).toEqual(["found", "ISO 9001:2015", "undated"]);
    expect(slot(8).record?.date).toBeUndefined();
    expect([slot(9).status, slot(9).key, slot(9).matched_by]).toEqual(["found", "ISO 19011", "undated"]);
    expect(slot(9).record?.date).toBeUndefined();
    // A repeated query repeats its answer.
    expect(slot(10)).toEqual(slot(0));

    for (const result of body.results.filter((r) => r.status === "found")) {
      expect(typeof result.indexed_at).toBe("string");
      expect(["open", "preview", "commercial", "unknown"]).toContain(result.availability);
      expect(result.record).toBeDefined();
    }
    // The availability class is the one the single-document route reports.
    const single = await SELF.fetch("http://localhost/v3/documents/ISO%209001%3A2015");
    const { availability } = await single.json<{ availability: string }>();
    expect(slot(0).availability).toBe(availability);
  });

  it("resolves a shared Work key to its primary realization while a publisher-qualified docid pins the realization", async () => {
    const body = await batchOk({
      queries: ["ISO/IEC DIR 1", "ISO/IEC 27001:2013", "ISO/IEC27001", "ISO/IEC DIR 1 (ISO)"],
    });
    expect(body.results.map((r) => [r.key, r.flavor, r.matched_by])).toEqual([
      ["ISO/IEC DIR 1", "iso", "key"],
      ["ISO/IEC 27001:2013", "iso", "key"],
      // The undated alias ("ISO/IEC27001", no edition year of its own) is the
      // most-recent-reference form of the dated edition.
      ["ISO/IEC 27001:2013", "iso", "undated"],
      ["ISO/IEC DIR 1", "iso", "docid"],
    ]);
    expect(body.results[1]!.record?.title).toEqual([
      { content: "Information security management systems — ISO edition", type: "main", language: ["en"] },
    ]);
    expect(body.results[2]!.record?.date).toBeUndefined();
  });

  it("returns the records the single-document route serves", async () => {
    const body = await batchOk({ queries: ["ISO 9001:2015", "ISO 9001", "ISO/IEC DIR 1 (IEC)"] });
    expect(body.results[0]!.record).toEqual(await singleRecord("/v3/documents/ISO%209001%3A2015"));
    expect(body.results[1]!.record).toEqual(await singleRecord("/v3/documents/ISO%209001"));
    expect(body.results[2]!.record).toEqual(await singleRecord("/v3/documents/ISO%2FIEC%20DIR%201%20(IEC)"));
  });

  it("renders the chosen format exactly as the single-document route does", async () => {
    for (const format of ["yaml", "bibtex", "ris", "csl-json"]) {
      const res = await batch({ queries: ["ISO 9001:2015", "NOPE 999"], format });
      expect(res.status, await res.clone().text()).toBe(200);
      const body = await res.json<BatchBody>();
      const [found, missing] = body.results;
      expect(found!.status).toBe("found");
      expect(found!.record).toBeUndefined();
      expect(missing).toEqual({ query: "NOPE 999", status: "not_found" });

      const single = await SELF.fetch(`http://localhost/v3/documents/ISO%209001%3A2015?format=${format}`);
      expect(single.status).toBe(200);
      expect(found!.content).toBe(await bodyText(single));
    }
    const yaml = await batchOk({ queries: ["ISO 9001:2015"], format: "yaml" });
    expect((loadYaml(yaml.results[0]!.content!) as { docidentifier: { content: string }[] }).docidentifier[0]!.content)
      .toBe("ISO 9001:2015");
  });

  it("projects top-level fields with select (json only)", async () => {
    const body = await batchOk({
      queries: ["ISO 9001:2015"],
      select: ["title", "docidentifier", "not_a_field"],
    });
    expect(Object.keys(body.results[0]!.record!).sort()).toEqual(["docidentifier", "title"]);
    expect(body.results[0]!.record!.title).toEqual(ISO_9001_2015.title);

    const refused = await batch({ queries: ["ISO 9001:2015"], format: "yaml", select: ["title"] });
    expect(refused.status).toBe(422);
    expect(refused.headers.get("content-type")).toContain("application/problem+json");
    expect((await refused.json<{ title: string }>()).title).toBe("Unprocessable Content");
  });

  it("rejects malformed bodies with 400 problem+json", async () => {
    for (const payload of [
      {},
      { queries: [] },
      { queries: ["ISO 9001:2015"], format: "xml" },
      { queries: Array.from({ length: 101 }, (_, i) => `NOPE ${i}`) },
    ]) {
      const res = await batch(payload);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
    }
  });

  it("accepts the full 100-query batch and resolves a hit behind the first parameter chunk", async () => {
    const queries = [...Array.from({ length: 99 }, (_, i) => `NOPE ${i}`), "ISO 9001:2015"];
    const body = await batchOk({ queries });
    expect(body.summary).toEqual({ total: 100, found: 1, not_found: 99 });
    expect(body.results[99]).toMatchObject({ query: "ISO 9001:2015", status: "found", key: "ISO 9001:2015", matched_by: "key" });
  });

  it("advertises the endpoint in the OpenAPI document", async () => {
    const res = await SELF.fetch("http://localhost/openapi.json");
    expect(res.status).toBe(200);
    const spec = await res.json<{ paths: Record<string, Record<string, unknown>> }>();
    expect(spec.paths["/v3/documents/batch"]?.post).toBeDefined();
  });
});
