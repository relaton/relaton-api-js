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
  source: [
    { type: "src", content: "https://www.iso.org/standard/62085.html" },
    { type: "obp", content: "https://preview.example.org/iso-9001" },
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
  source: [{ type: "src", content: "https://www.iso.org/dir1-iso" }],
};

const ISO_IEC_DIR_1_IEC = {
  doctype: "standard",
  docidentifier: [{ content: "ISO/IEC DIR 1 (IEC)", type: "IEC", primary: true }],
  title: [{ content: "ISO/IEC Directives, Part 1 (IEC Supplement)", type: "main", language: ["en"] }],
  date: [{ type: "published", on: "2024-05-01" }],
  source: [{ type: "src", content: "https://www.iec.ch/dir1-iec" }],
};

// The ISO 19115 multi-part family: a base record and three part members. No
// partless row, so the bare family code resolves through the all-parts
// fallback (as GET /v3/documents/{key} does).
const PART_MEMBER = (docid: string, year: string) => ({
  doctype: "standard",
  docidentifier: [{ content: docid, type: "ISO", primary: true }],
  title: [{ content: `Metadata part ${docid}`, type: "main", language: ["en"] }],
  docnumber: "19115",
  date: [{ type: "published", on: `${year}-06-01` }],
  language: ["en"],
});

const ISO_19115_1_2014 = {
  doctype: "standard",
  docidentifier: [{ content: "ISO 19115-1:2014", type: "ISO", primary: true }],
  title: [
    { content: "Geographic information - Metadata - Part 1: Fundamentals", type: "main", language: ["en"] },
    { content: "Part 1: Fundamentals", type: "title-part", language: ["en"] },
    { content: "Metadata", type: "title-main", language: ["en"] },
  ],
  docnumber: "19115",
  date: [{ type: "published", on: "2014-03-19" }],
  language: ["en"],
  source: [{ type: "src", content: "https://www.iso.org/standard/53798.html" }],
};

const RFC_8446 = {
  doctype: "standard",
  docidentifier: [{ content: "RFC 8446", type: "IETF", primary: true }],
  title: [{ content: "The Transport Layer Security (TLS) Protocol Version 1.3", type: "main", language: ["en"] }],
  date: [{ type: "published", on: "2018-08-01" }],
};

interface BatchAccessLink {
  role: "publisher" | "reseller" | "preview";
  url: string;
  flavor: string;
  key: string;
}

interface BatchResult {
  query: string;
  status: "found" | "not_found" | "error";
  error?: string;
  key?: string;
  flavor?: string;
  matched_by?: string;
  indexed_at?: string;
  availability?: string;
  access?: BatchAccessLink[];
  record?: Record<string, unknown>;
  content?: string;
}

interface BatchBody {
  results: BatchResult[];
  summary: { total: number; found: number; not_found: number; deferred: number; errors: number };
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
      key: "ISO 19115-1:2014",
      file: "data/iso-19115-1-2014.yaml",
      data: ISO_19115_1_2014,
      keys: ["ISO19115-1:2014", "ISO19115-1"],
    },
    { key: "ISO 19115-2:2019", file: "data/iso-19115-2-2019.yaml", data: PART_MEMBER("ISO 19115-2:2019", "2019"), keys: ["ISO19115-2:2019"] },
    { key: "ISO 19115-2:2009", file: "data/iso-19115-2-2009.yaml", data: PART_MEMBER("ISO 19115-2:2009", "2009"), keys: ["ISO19115-2:2009"] },
    { key: "ISO 19115-3:2023", file: "data/iso-19115-3-2023.yaml", data: PART_MEMBER("ISO 19115-3:2023", "2023"), keys: ["ISO19115-3:2023"] },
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
    expect(body.summary).toEqual({ total: 11, found: 10, not_found: 1, deferred: 0, errors: 0 });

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
    expect(body.summary).toEqual({ total: 100, found: 1, not_found: 99, deferred: 0, errors: 0 });
    expect(body.results[99]).toMatchObject({ query: "ISO 9001:2015", status: "found", key: "ISO 9001:2015", matched_by: "key" });
  });

  it("advertises the endpoint in the OpenAPI document", async () => {
    const res = await SELF.fetch("http://localhost/openapi.json");
    expect(res.status).toBe(200);
    const spec = await res.json<{ paths: Record<string, Record<string, unknown>> }>();
    expect(spec.paths["/v3/documents/batch"]?.post).toBeDefined();
  });
});


describe("POST /v3/documents/batch per-query options (relaton-api-js#406)", () => {
  /** The full GET answer of a document path (body + flavor header). */
  async function singleFull(path: string): Promise<{
    body: Record<string, unknown>;
    access: BatchAccessLink[];
    availability: string;
    flavor: string | null;
  }> {
    const res = await SELF.fetch(`http://localhost${path}`);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json<Record<string, unknown>>();
    const access = (body.access ?? []) as BatchAccessLink[];
    const availability = body.availability as string;
    delete body.access;
    delete body.availability;
    return { body, access, availability, flavor: res.headers.get("X-Relaton-Flavor") };
  }

  /** A batch result equals what GET /v3/documents/{key} serves for the same query/options. */
  async function expectParity(result: BatchResult, getPath: string): Promise<void> {
    const single = await singleFull(getPath);
    expect(result.status, result.query).toBe("found");
    expect(result.record, result.query).toEqual(single.body);
    expect(result.availability, result.query).toBe(single.availability);
    expect(result.flavor, result.query).toBe(single.flavor);
    expect(result.access, result.query).toEqual(single.access);
  }

  it("answers publication-date ranges exactly as GET does", async () => {
    const body = await batchOk({
      access: true,
      queries: [
        { query: "ISO 9001", publication_date_before: "2010-01-01" },
        { query: "ISO 9001", publication_date_after: "2010-01-01" },
        { query: "ISO 9001", publication_date_after: "2014-01-01", publication_date_before: "2016-01-01" },
        { query: "ISO 9001:2015", publication_date_before: "2020-01-01" },
        { query: "ISO 9001", publication_date_before: "1950-01-01" },
      ],
    });
    expect(body.summary).toEqual({ total: 5, found: 4, not_found: 1, deferred: 0, errors: 0 });
    const [before, after, both, dated, none] = body.results;
    expect([before!.key, before!.flavor, before!.matched_by]).toEqual(["ISO 9001:2008", "iso", "range"]);
    expect(after!.key).toBe("ISO 9001:2015");
    expect(both!.key).toBe("ISO 9001:2015");
    expect(dated!.key).toBe("ISO 9001:2015");
    expect(none).toEqual({ query: "ISO 9001", status: "not_found" });
    await expectParity(before!, "/v3/documents/ISO%209001?publication_date_before=2010-01-01");
    await expectParity(after!, "/v3/documents/ISO%209001?publication_date_after=2010-01-01");
    await expectParity(both!, "/v3/documents/ISO%209001?publication_date_after=2014-01-01&publication_date_before=2016-01-01");
    await expectParity(dated!, "/v3/documents/ISO%209001%3A2015?publication_date_before=2020-01-01");
  });

  it("resolves all-parts aggregates exactly as GET does", async () => {
    const body = await batchOk({
      access: true,
      queries: [
        { query: "ISO 19115", all_parts: true },
        "ISO 19115 (all parts)",
        "ISO 19115",
        { query: "ISO 19115", all_parts: true, flavor: "iso" },
        { query: "ISO 19115", all_parts: true, flavor: "iec" },
        { query: "ISO 99999", all_parts: true },
      ],
    });
    expect(body.summary).toEqual({ total: 6, found: 4, not_found: 2, deferred: 0, errors: 0 });
    const [option, suffix, bare, flavored, wrongFlavor, unknown] = body.results;
    for (const result of [option!, suffix!, bare!, flavored!]) {
      expect(result.status).toBe("found");
      expect(result.matched_by).toBe("all_parts");
      expect(result.key).toBe("ISO 19115 (all parts)");
      expect(result.flavor).toBe("iso");
    }
    expect(wrongFlavor).toEqual({ query: "ISO 19115", status: "not_found" });
    expect(unknown).toEqual({ query: "ISO 99999", status: "not_found" });
    await expectParity(option!, "/v3/documents/ISO%2019115%20(all%20parts)");
    await expectParity(suffix!, "/v3/documents/ISO%2019115%20(all%20parts)");
    await expectParity(bare!, "/v3/documents/ISO%2019115");
    await expectParity(flavored!, "/v3/documents/ISO%2019115%20(all%20parts)?flavor=iso");
  });

  it("selects a publisher realization with flavor exactly as GET does", async () => {
    const body = await batchOk({
      access: true,
      queries: [
        { query: "ISO/IEC DIR 1", flavor: "iec" },
        { query: "ISO/IEC DIR 1", flavor: "iso" },
        { query: "ISO/IEC 27001:2013", flavor: "iec" },
        { query: "ISO/IEC 27001:2013", flavor: "iso" },
        { query: "ISO/IEC DIR 1", flavor: "bsi" },
      ],
    });
    expect(body.summary).toEqual({ total: 5, found: 4, not_found: 1, deferred: 0, errors: 0 });
    const [iec, iso, m27001Iec, m27001Iso, missing] = body.results;
    expect([iec!.key, iec!.flavor, iec!.matched_by]).toEqual(["ISO/IEC DIR 1", "iec", "key"]);
    expect(iso!.flavor).toBe("iso");
    expect(m27001Iec!.flavor).toBe("iec");
    expect(m27001Iso!.flavor).toBe("iso");
    expect(missing).toEqual({ query: "ISO/IEC DIR 1", status: "not_found" });
    await expectParity(iec!, "/v3/documents/ISO%2FIEC%20DIR%201?flavor=iec");
    await expectParity(iso!, "/v3/documents/ISO%2FIEC%20DIR%201?flavor=iso");
    await expectParity(m27001Iec!, "/v3/documents/ISO%2FIEC%2027001%3A2013?flavor=iec");
    await expectParity(m27001Iso!, "/v3/documents/ISO%2FIEC%2027001%3A2013?flavor=iso");
  });

  it("returns the access links GET returns when access is asked for", async () => {
    const body = await batchOk({ queries: ["ISO 9001:2015", { query: "ISO/IEC DIR 1", flavor: "iec" }], access: true });
    const [plain, shared] = body.results;
    expect(plain!.access).toEqual([
      { role: "publisher", url: "https://www.iso.org/standard/62085.html", flavor: "iso", key: "ISO 9001:2015" },
      { role: "preview", url: "https://preview.example.org/iso-9001", flavor: "iso", key: "ISO 9001:2015" },
    ]);
    expect(shared!.access?.map((link) => [link.role, link.flavor, link.url])).toEqual([
      ["publisher", "iec", "https://www.iec.ch/dir1-iec"],
      ["publisher", "iso", "https://www.iso.org/dir1-iso"],
    ]);
    await expectParity(plain!, "/v3/documents/ISO%209001%3A2015");
    await expectParity(shared!, "/v3/documents/ISO%2FIEC%20DIR%201?flavor=iec");
  });

  it("omits access by default; access: true adds GET's links to JSON results only", async () => {
    const queries = ["ISO 9001:2015", { query: "ISO/IEC DIR 1", flavor: "iec" }];
    const plain = await batchOk({ queries });
    expect(plain.results[0]!.access).toBeUndefined();
    expect(plain.results[1]!.access).toBeUndefined();
    expect(plain.results[0]!.record).toBeDefined();

    const asked = await batchOk({ queries, access: true });
    expect(asked.results[0]!.access?.length).toBeGreaterThan(0);
    await expectParity(asked.results[0]!, "/v3/documents/ISO%209001%3A2015");
    await expectParity(asked.results[1]!, "/v3/documents/ISO%2FIEC%20DIR%201?flavor=iec");

    // Non-JSON formats carry content, never access.
    const yaml = await batchOk({ queries: ["ISO 9001:2015"], format: "yaml", access: true });
    expect(yaml.results[0]!.access).toBeUndefined();
    expect(yaml.results[0]!.content).toBeDefined();
  });

  it("surfaces invalid query options per item without failing the batch", async () => {
    const body = await batchOk({
      queries: [
        "ISO 9001:2015",
        { query: "ISO 9001:2015", publication_date_before: "2020-13-01" },
        { query: "ISO 9001:2015", publication_date_after: "not-a-date" },
        "NOPE 999",
      ],
    });
    expect(body.summary).toEqual({ total: 4, found: 1, not_found: 1, deferred: 0, errors: 2 });
    expect(body.results[0]!.status).toBe("found");
    expect(body.results[1]).toEqual({
      query: "ISO 9001:2015",
      status: "error",
      error: "publication_date_before is not a valid YYYY-MM-DD date: 2020-13-01",
    });
    expect(body.results[2]).toEqual({
      query: "ISO 9001:2015",
      status: "error",
      error: "publication_date_after is not a valid YYYY-MM-DD date: not-a-date",
    });
    expect(body.results[3]).toEqual({ query: "NOPE 999", status: "not_found" });
    // The per-query error detail is the one GET's 400 problem carries.
    const single = await SELF.fetch("http://localhost/v3/documents/ISO%209001%3A2015?publication_date_before=2020-13-01");
    expect(single.status).toBe(400);
    expect((await single.json<{ detail: string }>()).detail).toBe(body.results[1]!.error);
  });

  it("runs a 100-query mixed batch in one request, in input order", async () => {
    const fixed: unknown[] = [
      "ISO 9001:2015",
      { query: "ISO 9001", publication_date_before: "2010-01-01" },
      { query: "ISO 19115", all_parts: true },
      { query: "ISO/IEC DIR 1", flavor: "iec" },
      { query: "ISO 9001:2015", publication_date_before: "bad" },
      "NOPE 999",
      "RFC 8446",
    ];
    const queries: unknown[] = [
      ...fixed,
      ...Array.from({ length: 100 - fixed.length }, (_, i) => (i % 3 === 0
        ? { query: `NOPE ${i}`, flavor: "iso" }
        : `NOPE ${i}`)),
    ];
    const body = await batchOk({ queries });
    const expectedQueries = queries.map((item) => (typeof item === "string" ? item : (item as { query: string }).query));
    expect(body.results.map((r) => r.query)).toEqual(expectedQueries);
    expect(body.results.slice(0, 7).map((r) => r.status)).toEqual([
      "found", "found", "found", "found", "error", "not_found", "found",
    ]);
    expect(body.results.slice(0, 7).map((r) => r.key ?? null)).toEqual([
      "ISO 9001:2015", "ISO 9001:2008", "ISO 19115 (all parts)", "ISO/IEC DIR 1", null, null, "RFC 8446",
    ]);
    expect(body.summary.total).toBe(100);
    expect(body.summary.found + body.summary.not_found + body.summary.deferred + body.summary.errors).toBe(100);
    expect(body.summary).toEqual({ total: 100, found: 5, not_found: 94, deferred: 0, errors: 1 });
  });

  it("advertises the query options and result fields in the OpenAPI document", async () => {
    const res = await SELF.fetch("http://localhost/openapi.json");
    expect(res.status).toBe(200);
    const spec = await res.json<{
      components: { schemas: Record<string, { properties?: Record<string, unknown>; enum?: string[] }> };
    }>();
    const schemas = spec.components.schemas;
    expect(Object.keys(schemas.BatchQueryOptions?.properties ?? {}).sort()).toEqual([
      "all_parts", "flavor", "publication_date_after", "publication_date_before", "query",
    ]);
    // The match-kind enum is inline in the result schema (no named component).
    const resultSchema = JSON.stringify(schemas.BatchDocumentResult ?? {});
    for (const kind of ["key", "lookup", "slug", "docid", "undated", "all_parts", "range", "remote"]) {
      expect(resultSchema, kind).toContain(`"${kind}"`);
    }
    expect(Object.keys(schemas.BatchDocumentResult?.properties ?? {})).toEqual(expect.arrayContaining(["error", "access", "status"]));
    expect(Object.keys(schemas.BatchDocumentsRequest?.properties ?? {})).toEqual(expect.arrayContaining(["queries", "format", "select", "access"]));
    expect(Object.keys(schemas.BatchDocumentsResponse?.properties ?? {})).toContain("summary");
    expect(Object.keys(schemas.BatchAccessLink?.properties ?? {}).sort()).toEqual(["flavor", "key", "role", "url"]);
    expect(JSON.stringify(schemas.BatchDocumentsResponse)).toContain("errors");
  });
});
