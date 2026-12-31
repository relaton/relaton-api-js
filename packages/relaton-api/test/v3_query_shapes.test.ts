import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";

// The Ruby relaton gem's three declined query shapes (relaton-api-js#300):
// all-parts aggregates, publication date ranges, and undated keys.

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

// The ISO 19115-1:2014 record, dataset-shaped (v1.4.1 YAML as parsed to JSON).
const ISO_19115_1_2014 = {
  id: "ISO1911512014",
  type: "standard",
  schema_version: "v1.4.1",
  fetched: "2026-12-01",
  title: [
    { language: "en", script: "Latn", content: "Geographic information", type: "title-intro", format: "text/plain" },
    { language: "en", script: "Latn", content: "Metadata", type: "title-main", format: "text/plain" },
    { language: "en", script: "Latn", content: "Part 1: Fundamentals", type: "title-part", format: "text/plain" },
    { language: "en", script: "Latn", content: "Geographic information - Metadata - Part 1: Fundamentals", type: "main", format: "text/plain" },
    { language: "fr", script: "Latn", content: "Information géographique", type: "title-intro", format: "text/plain" },
    { language: "fr", script: "Latn", content: "Métadonnées", type: "title-main", format: "text/plain" },
    { language: "fr", script: "Latn", content: "Partie 1: Principes de base", type: "title-part", format: "text/plain" },
    { language: "fr", script: "Latn", content: "Information géographique - Métadonnées - Partie 1: Principes de base", type: "main", format: "text/plain" },
  ],
  docidentifier: [
    { content: "ISO 19115-1:2014", type: "ISO", primary: true },
    { content: "ISO 19115-1:2014(E)", type: "iso-reference" },
    { content: "ISO 19115-1", type: "iso-undated" },
    { content: "urn:iso:std:iso:19115:-1:stage-90.92", type: "URN" },
  ],
  docnumber: "19115",
  date: [{ type: "published", at: "2014-03-19" }],
  language: ["en", "fr"],
  script: ["Latn"],
  abstract: [{ language: "en", script: "Latn", content: "ISO 19115-1:2014 defines the metadata schema." }],
  status: { stage: { content: "90" }, substage: { content: "92" } },
  relation: [
    {
      type: "obsoletes",
      bibitem: {
        formattedref: { content: "ISO 19115:2003" },
        docidentifier: [{ content: "ISO 19115:2003", type: "ISO", primary: true }],
        date: [{ type: "published", at: "2003-05-08" }],
      },
    },
    {
      type: "updatedBy",
      bibitem: {
        formattedref: { content: "ISO 19115-1:2014/Amd 1:2018" },
        docidentifier: [{ content: "ISO 19115-1:2014/Amd 1:2018", type: "ISO", primary: true }],
        date: [{ type: "published", at: "2018-02-15" }],
      },
    },
  ],
  place: [{ formatted_place: "Geneva" }],
  ext: {
    schema_version: "v1.0.5",
    doctype: { content: "international-standard" },
    flavor: "iso",
    ics: [{ code: "35.240.70", text: "IT applications in science" }],
    structuredidentifier: {
      type: "ISO",
      project_number: { content: "53798", part: "1", origyr: "2014" },
    },
  },
};

const PART_MEMBER = (docid: string, year: string) => ({
  id: docid.replace(/\W+/g, ""),
  type: "standard",
  schema_version: "v1.4.1",
  title: [
    { language: "en", content: `Metadata part ${docid}`, type: "main" },
  ],
  docidentifier: [{ content: docid, type: "ISO", primary: true }],
  docnumber: "19115",
  date: [{ type: "published", at: `${year}-06-01` }],
  language: ["en"],
});

const ISO_9001 = (year: number, published: string, extra: Record<string, unknown> = {}) => ({
  id: `ISO9001${year}`,
  type: "standard",
  schema_version: "v1.4.1",
  title: [{ language: "en", content: "Quality management systems", type: "main" }],
  docidentifier: [{ content: `ISO 9001:${year}`, type: "ISO", primary: true }],
  date: [{ type: "published", at: published }],
  language: ["en"],
  ...extra,
});

async function seed() {
  const res = await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows: [
        {
          key: "ISO 19115-1:2014",
          file: "data/iso-19115-1-2014.yaml",
          data: ISO_19115_1_2014,
          // The undated lookup token lets ISO 19115-1 resolve to this dated row.
          keys: ["ISO19115-1:2014", "ISO19115-1"],
        },
        {
          key: "ISO 19115-2:2019",
          file: "data/iso-19115-2-2019.yaml",
          data: PART_MEMBER("ISO 19115-2:2019", "2019"),
          keys: ["ISO19115-2:2019"],
        },
        {
          key: "ISO 19115-2:2009",
          file: "data/iso-19115-2-2009.yaml",
          data: PART_MEMBER("ISO 19115-2:2009", "2009"),
          keys: ["ISO19115-2:2009"],
        },
        {
          key: "ISO 19115-3:2023",
          file: "data/iso-19115-3-2023.yaml",
          data: PART_MEMBER("ISO 19115-3:2023", "2023"),
          keys: ["ISO19115-3:2023"],
        },
        {
          key: "ISO 19115:2003",
          file: "data/iso-19115-2003.yaml",
          data: PART_MEMBER("ISO 19115:2003", "2003"),
          keys: ["ISO19115:2003"],
        },
        {
          key: "ISO 9001:2008",
          file: "data/iso-9001-2008.yaml",
          data: ISO_9001(2008, "2008-11-15"),
          keys: ["ISO9001:2008"],
        },
        {
          key: "ISO 9001:2015",
          file: "data/iso-9001-2015.yaml",
          data: ISO_9001(2015, "2015-09-22", {
            date: [
              { type: "published", at: "2015-09-22" },
              { type: "corrected", at: "2022-10-01" },
            ],
            abstract: [{ language: "en", content: "Quality management systems requirements." }],
            status: { stage: { content: "95" }, substage: { content: "99" } },
            relation: [
              {
                type: "obsoletes",
                bibitem: {
                  formattedref: { content: "ISO 9001:2008" },
                  docidentifier: [{ content: "ISO 9001:2008", type: "ISO", primary: true }],
                  date: [{ type: "published", at: "2008-11-15" }],
                },
              },
              {
                type: "obsoletedBy",
                bibitem: {
                  formattedref: { content: "ISO 9001:2026" },
                  docidentifier: [{ content: "ISO 9001:2026", type: "ISO", primary: true }],
                },
              },
              {
                type: "derivedFrom",
                bibitem: { formattedref: { content: "ISO 9001:2008" } },
              },
            ],
          }),
          keys: ["ISO9001:2015"],
        },
        // A non-pubid key: the route resolves normalized lookup tokens/id.
        {
          key: "Custom Thing 42",
          file: "data/custom-thing-42.yaml",
          data: {
            type: "standard",
            docidentifier: [{ content: "Custom Thing 42", type: "CUSTOM", primary: true }],
            title: [{ language: "en", content: "A custom key document", type: "main" }],
            date: [{ type: "published", at: "2020-01-01" }],
          },
          keys: ["CUSTOMTHING42"],
        },
        {
          key: "WEIRD-7",
          file: "data/weird-7.yaml",
          data: {
            type: "standard",
            docidentifier: [{ content: "Weird Document 7", type: "CUSTOM", primary: true }],
            title: [{ language: "en", content: "A non-pubid docid", type: "main" }],
            date: [{ type: "published", at: "2021-01-01" }],
          },
          keys: ["WEIRD-7"],
        },
      ],
      blobs: {
        "iso/data/iso-19115-1-2014": `<?xml version="1.0" encoding="UTF-8"?>
<bibdata type="standard"><docidentifier type="ISO" primary="true">ISO 19115-1:2014</docidentifier></bibdata>`,
      },
    }),
  }));
  expect(res.status).toBe(200);
  await res.text();
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  await seed();
});

describe("GET /v3/documents/{key} all parts (relaton-api-js#300)", () => {
  it("synthesizes the all-parts aggregate record", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115%20(all%20parts)");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Flavor")).toBe("iso");
    const body = await res.json<Record<string, any>>();

    expect(body.id).toBe("ISO19115allparts");
    expect(body.schema_version).toBe("v1.4.1");
    expect(body.fetched).toBe("2026-12-01");
    expect(body.docidentifier).toEqual([
      { content: "ISO 19115 (all parts)", type: "ISO", primary: true },
      { content: "ISO 19115(E) (all parts)", type: "iso-reference" },
      { content: "urn:iso:std:iso:19115:ser", type: "URN" },
    ]);

    // title-part removed; each language's main title re-joined from the rest.
    expect(body.title.map((t: any) => t.type)).not.toContain("title-part");
    const mainTitle = (lang: string) =>
      body.title.find((t: any) => t.type === "main" && t.language === lang)?.content;
    expect(mainTitle("en")).toBe("Geographic information - Metadata");
    expect(mainTitle("fr")).toBe("Information géographique - Métadonnées");
    expect(body.title.find((t: any) => t.type === "title-part")).toBeUndefined();

    expect(body.abstract).toBeUndefined();
    expect(body.status).toBeUndefined();
    expect(body.date).toBeUndefined();

    // ext_to_all_parts! strips the project number's part and date.
    expect(body.ext.schema_version).toBe("v1.0.5");
    expect(body.ext.structuredidentifier.project_number).toEqual({ content: "53798" });

    // Existing relations, then the base record, then the other parts (docid desc).
    const types = body.relation.map((r: any) => r.type);
    expect(types).toEqual([
      "obsoletes", "updatedBy",
      "instanceOf", "instanceOf", "instanceOf", "instanceOf",
    ]);
    const orig = body.relation[2].bibitem;
    expect(orig.id).toBeUndefined();
    expect(orig.schema_version).toBeUndefined();
    expect(orig.fetched).toBeUndefined();
    expect(orig.ext.schema_version).toBeUndefined();
    expect(orig.ext.doctype).toEqual({ content: "international-standard" });
    // The original (untransformed) titles and identifiers are preserved.
    expect(orig.title.some((t: any) => t.type === "title-part")).toBe(true);
    expect(orig.docidentifier[0]).toEqual({ content: "ISO 19115-1:2014", type: "ISO", primary: true });

    expect(body.relation.slice(3).map((r: any) => r.bibitem.formattedref.content)).toEqual([
      "ISO 19115-3:2023",
      "ISO 19115-2:2019",
      "ISO 19115-2:2009",
    ]);
    expect(body.relation[3].bibitem.docidentifier).toEqual([
      { content: "ISO 19115-3:2023", type: "ISO", primary: true },
    ]);
    // The partless ISO 19115:2003 row is not a part member.
    expect(body.relation.slice(3).map((r: any) => r.bibitem.formattedref.content)).not.toContain("ISO 19115:2003");
    expect(body.relation.slice(3)).toHaveLength(3);
  });

  it("negotiates YAML and answers 406 for XML", async () => {
    const yaml = await SELF.fetch("http://localhost/v3/documents/ISO%2019115%20(all%20parts)?format=yaml");
    expect(yaml.status).toBe(200);
    expect(yaml.headers.get("content-type")).toContain("application/yaml");
    const text = new TextDecoder().decode(await yaml.arrayBuffer());
    expect(text).toContain("ISO 19115 (all parts)");
    expect(text).toContain("ISO19115allparts");

    const xml = await SELF.fetch("http://localhost/v3/documents/ISO%2019115%20(all%20parts)", {
      headers: { Accept: "application/relaton+xml" },
    });
    expect(xml.status).toBe(406);
    expect(xml.headers.get("content-type")).toContain("application/problem+json");
  });

  it("404s an unknown all-parts key", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2099999%20(all%20parts)");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  it("serves the same aggregate from the edge cache", async () => {
    const url = "http://localhost/v3/documents/ISO%2019115%20(all%20parts)";
    const first = await SELF.fetch(url);
    const body = await first.text();
    const second = await SELF.fetch(url);
    expect(second.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(await second.text()).toBe(body);
  });
});

describe("GET /v3/documents/{key} publication date ranges (relaton-api-js#300)", () => {
  const get = (path: string, init: RequestInit = {}) =>
    SELF.fetch(`http://localhost/v3/documents/${path}`, init);

  it("selects the newest edition before the cut-off (and keeps the undated query undated)", async () => {
    const res = await get("ISO%209001?publication_date_before=2010-01-01");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    // Undated query: most-recent-reference form of the 2008 edition.
    expect(body.docidentifier[0]).toEqual({ content: "ISO 9001", type: "ISO", primary: true });
    expect(body.id).toBe("ISO9001");
    expect(body.date).toBeUndefined();
    expect(body.abstract).toBeUndefined();
    const orig = body.relation[body.relation.length - 1].bibitem;
    expect(orig.docidentifier[0].content).toBe("ISO 9001:2008");
  });

  it("selects an edition on or after the lower bound", async () => {
    const res = await get("ISO%209001?publication_date_after=2010-01-01");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    expect(body.docidentifier[0].content).toBe("ISO 9001");
    const orig = body.relation[body.relation.length - 1].bibitem;
    expect(orig.docidentifier[0].content).toBe("ISO 9001:2015");
  });

  it("bounds both sides and applies the exact published date", async () => {
    const both = await get("ISO%209001?publication_date_after=2014-01-01&publication_date_before=2016-01-01");
    expect(both.status).toBe(200);
    const body = await both.json<Record<string, any>>();
    expect(body.relation[body.relation.length - 1].bibitem.docidentifier[0].content).toBe("ISO 9001:2015");

    // publication_date_after beyond the 2015 edition's published date: no match.
    const miss = await get("ISO%209001?publication_date_after=2016-01-01");
    expect(miss.status).toBe(404);
    expect(miss.headers.get("content-type")).toContain("application/problem+json");
  });

  it("treats the upper bound as exclusive and the lower bound as inclusive on the full date", async () => {
    const equalBefore = await get("ISO%209001?publication_date_before=2015-09-22");
    expect(equalBefore.status).toBe(200);
    const beforeBody = await equalBefore.json<Record<string, any>>();
    expect(beforeBody.relation[beforeBody.relation.length - 1].bibitem.docidentifier[0].content).toBe("ISO 9001:2008");

    const equalAfter = await get("ISO%209001:2015?publication_date_after=2015-09-22");
    expect(equalAfter.status).toBe(200);
    const afterBody = await equalAfter.json<Record<string, any>>();
    expect(afterBody.docidentifier[0].content).toBe("ISO 9001:2015");

    const excludedEqual = await get("ISO%209001:2015?publication_date_before=2015-09-22");
    expect(excludedEqual.status).toBe(404);
  });

  it("keeps a dated query dated and applies filter_item_by_date to the selected record", async () => {
    const res = await get("ISO%209001:2015?publication_date_before=2020-01-01");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();

    // Dated query: the year is retained.
    expect(body.docidentifier[0].content).toBe("ISO 9001:2015");
    expect(body.date).toEqual([{ type: "published", at: "2015-09-22" }]);
    expect(body.abstract).toEqual([{ language: "en", content: "Quality management systems requirements." }]);

    // Relations outside the range dropped: the 2026 obsoletedBy (from its
    // docid year) is removed, the 2008 obsoletes and the undated one stay.
    const relationTypes = body.relation.map((r: any) => r.type);
    expect(relationTypes).toContain("obsoletes");
    expect(relationTypes).toContain("derivedFrom");
    expect(relationTypes).not.toContain("obsoletedBy");

    // Withdrawn 95.99 rewinds to 60.60 when the successor postdates the cutoff.
    expect(body.status).toEqual({ stage: { content: "60" }, substage: { content: "60" } });
  });

  it("keeps the withdrawn status when the successor predates the cut-off", async () => {
    const res = await get("ISO%209001:2015?publication_date_before=2030-01-01");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    expect(body.status).toEqual({ stage: { content: "95" }, substage: { content: "99" } });
  });

  it("restricts a dated query to its own year before applying the range", async () => {
    const res = await get("ISO%209001:2015?publication_date_before=2010-01-01");
    expect(res.status).toBe(404);
  });

  it("400s invalid date values as problem+json", async () => {
    for (const query of [
      "publication_date_before=not-a-date",
      "publication_date_before=2020-13-01",
      "publication_date_after=2020-02-30",
      "publication_date_after=2020-1-1",
    ]) {
      const res = await get(`ISO%209001?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      await res.text();
    }
  });

  it("answers 406 for XML on a date-range answer", async () => {
    const res = await get("ISO%209001?publication_date_before=2020-01-01", {
      headers: { Accept: "application/relaton+xml" },
    });
    expect(res.status).toBe(406);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });
});

describe("GET /v3/documents/{key} undated keys (relaton-api-js#300)", () => {
  it("serves the most-recent-reference form for an undated key", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();

    expect(body.id).toBe("ISO191151");
    expect(body.docidentifier).toEqual([
      { content: "ISO 19115-1", type: "ISO", primary: true },
      { content: "ISO 19115-1(E)", type: "iso-reference" },
      { content: "urn:iso:std:iso:19115:-1:stage-90.92", type: "URN" },
    ]);
    expect(body.abstract).toBeUndefined();
    expect(body.date).toBeUndefined();
    // ext_remove_date drops the project number's origyr only.
    expect(body.ext.structuredidentifier.project_number).toMatchObject({ content: "53798", part: "1" });
    expect(body.ext.structuredidentifier.project_number.origyr).toBeUndefined();

    const last = body.relation[body.relation.length - 1];
    expect(last.type).toBe("instanceOf");
    expect(last.bibitem.id).toBeUndefined();
    expect(last.bibitem.schema_version).toBeUndefined();
    expect(last.bibitem.fetched).toBeUndefined();
    expect(last.bibitem.ext.schema_version).toBeUndefined();
    expect(last.bibitem.docidentifier[0]).toEqual({ content: "ISO 19115-1:2014", type: "ISO", primary: true });
  });

  it("does not serve the undated form for the dated key of the same record", async () => {
    // Warm the undated answer first; the dated key must stay dated.
    const undated = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1");
    expect(undated.status).toBe(200);
    await undated.text();

    const dated = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014");
    expect(dated.status).toBe(200);
    const body = await dated.json<Record<string, any>>();
    expect(body.docidentifier[0].content).toBe("ISO 19115-1:2014");
    expect(body.date).toEqual([{ type: "published", at: "2014-03-19" }]);
  });

  it("still resolves a non-pubid key unchanged", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/customthing42");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    expect(body.docidentifier).toEqual([{ content: "Custom Thing 42", type: "CUSTOM", primary: true }]);
    expect(body.title).toEqual([{ language: "en", content: "A custom key document", type: "main" }]);
    expect(body.date).toEqual([{ type: "published", at: "2020-01-01" }]);
    expect(body.relation).toBeUndefined();
    expect(body.id).toBeUndefined();

    // A non-pubid docid resolves through the identifiers projection too.
    const byDocid = await SELF.fetch("http://localhost/v3/documents/Weird%20Document%207");
    expect(byDocid.status).toBe(200);
    const docidBody = await byDocid.json<Record<string, any>>();
    expect(docidBody.docidentifier[0].content).toBe("Weird Document 7");
    expect(docidBody.relation).toBeUndefined();
    expect(docidBody.id).toBeUndefined();
  });

  it("answers 406 for XML on an undated-key answer", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1", {
      headers: { Accept: "application/relaton+xml" },
    });
    expect(res.status).toBe(406);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  it("serves the most-recent-reference form for a normalized undated spelling", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO19115-1");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    expect(body.id).toBe("ISO191151");
    expect(body.docidentifier[0].content).toBe("ISO 19115-1");
  });
});

// --- GB undated / all-parts lookups (relaton-api-js#349) -------------------
// GB records carry no undated identifier (ISO publishes "iso-undated"), and
// the all-parts suffix is also cited in Chinese: GB/T 15843（所有部分）.

const GB_DOC = (docid: string, year: number) => ({
  id: docid.replace(/\W+/g, ""),
  type: "standard",
  schema_version: "v1.5.6",
  title: [{ language: "zh", content: `标准 ${docid}`, type: "main" }],
  docidentifier: [{ content: docid, type: "Chinese Standard", primary: true }],
  date: [{ type: "published", at: `${year}-01-01` }],
  language: ["zh"],
});

describe("GET /v3/documents/{key} GB undated and all-parts lookups (relaton-api-js#349)", () => {
  beforeAll(async () => {
    const res = await SELF.fetch("http://localhost/admin/ingest-v2/gb", auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor: "gb",
        repo: "relaton/relaton-data-gb",
        final: true,
        relatonVersion: "3.0.4",
        rows: [
          { key: "GB/T 21053-2007", file: "data/gb-t-21053-2007.yaml", data: GB_DOC("GB/T 21053-2007", 2007), keys: ["GB/T21053-2007"] },
          { key: "GB/T 21053-2023", file: "data/gb-t-21053-2023.yaml", data: GB_DOC("GB/T 21053-2023", 2023), keys: ["GB/T21053-2023"] },
          { key: "GB/T 15843.1-2017", file: "data/gb-t-15843-1-2017.yaml", data: GB_DOC("GB/T 15843.1-2017", 2017), keys: ["GB/T15843.1-2017"] },
          { key: "GB/T 15843.1-2008", file: "data/gb-t-15843-1-2008.yaml", data: GB_DOC("GB/T 15843.1-2008", 2008), keys: ["GB/T15843.1-2008"] },
          { key: "GB/T 15843.2-2017", file: "data/gb-t-15843-2-2017.yaml", data: GB_DOC("GB/T 15843.2-2017", 2017), keys: ["GB/T15843.2-2017"] },
        ],
        blobs: {},
      }),
    }));
    expect(res.status).toBe(200);
    await res.text();
  });

  it("answers a bare undated GB key with the most-recent-reference form", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/GB%2FT%2021053");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    expect(body.docidentifier[0]).toEqual({ content: "GB/T 21053", type: "Chinese Standard", primary: true });
    expect(body.date).toBeUndefined();
  });

  it("answers the Chinese all-parts citation form with the aggregate", async () => {
    const res = await SELF.fetch(`http://localhost/v3/documents/${encodeURIComponent("GB/T 15843（所有部分）")}`);
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    expect(body.docidentifier.map((d: any) => d.content)).toContain("GB/T 15843 (all parts)");
  });

  it("answers a bare multi-part family code with its all-parts aggregate", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/GB%2FT%2015843");
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, any>>();
    expect(body.docidentifier.map((d: any) => d.content)).toContain("GB/T 15843 (all parts)");
  });

  it("still 404s an unknown GB key", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/GB%2FT%2099999");
    expect(res.status).toBe(404);
  });
});
