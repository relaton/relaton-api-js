import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { createApp } from "../src/app";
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

// The GraphQL schema is derived from the Relaton model schema (the
// lutaml-model JSON Schema export of relaton/relaton, shipped in the `relaton`
// npm package and served at /schema/relaton-bib-item.json): every type and
// field is the model's, and fields resolve from the stored record JSON by
// model attribute name. These fixtures are live-shaped v1.5 records, plus the
// deliberate dialect variants the lossless policy covers (a single value at a
// list field, a value whose shape differs, flavor `ext` fields no generic
// schema declares).
const ISO_DOC = {
  schema_version: "v1.1.2",
  type: "standard",
  language: ["en"],
  script: ["Latn"],
  edition: { content: "3" },
  docidentifier: [
    { content: "ISO 19115-1:2018", type: "ISO", primary: true },
    { content: "10.2600/19115-1", type: "DOI" },
  ],
  title: [
    { content: "Geographic information - Metadata", type: "main", language: "en", script: "Latn" },
    { content: "Information géographique - Métadonnées", type: "main", language: "fr" },
  ],
  source: [{ type: "src", content: "https://www.iso.org/standard/53798.html" }],
  docnumber: "19115-1",
  date: [{ type: "published", at: "2018-11-01" }],
  contributor: [
    {
      role: [{ type: "publisher" }],
      organization: {
        name: [{ content: "International Organization for Standardization" }],
        abbreviation: { content: "ISO" },
        uri: [{ content: "https://www.iso.org" }],
      },
    },
  ],
  status: { stage: { content: "60" }, substage: { content: "60" } },
  relation: [{ type: "updates", bibitem: { docidentifier: [{ content: "ISO 19115:2003", type: "ISO" }] } }],
  series: [{ type: "main", title: [{ content: "ISO Geographic information", type: "main" }], abbreviation: { content: "GIS" } }],
  classification: [{ type: "ICS", content: "35.240.70" }],
  // The schema declares keyword.vocab as one LocalizedString; this record
  // carries a one-element array (a dialect variant) — it surfaces in
  // unmodeled instead of being coerced.
  keyword: [{ vocab: [{ content: "metadata" }] }],
  ext: {
    schema_version: "v1.1.2",
    doctype: { content: "international-standard" },
    flavor: "iso",
    ics: [{ code: "35.240.70", text: "Geographic information" }],
    // Declared as a list of StructuredIdentifier; stored as one object.
    structuredidentifier: { type: "ISO", project_number: { content: "53798" } },
    // A flavor ext field no generic schema declares.
    gbtype: "sample-extra",
  },
};

const RFC_DOC = {
  type: "standard",
  docidentifier: [{ content: "RFC 8446", type: "IETF", primary: true }],
  title: [{ content: "The Transport Layer Security (TLS) Protocol Version 1.3", type: "main", language: "en" }],
  date: [{ type: "published", at: "2018-08-01" }],
  relation: [{ type: "obsoletes", bibitem: { docidentifier: [{ content: "RFC 8446", type: "IETF" }] } }],
  // Top-level provenance is not a model attribute; ext.stream is IETF flavor
  // ext (the flavor overlay schema is not merged into the generic model).
  provenance: { source: "sample" },
  ext: { doctype: { content: "rfc" }, flavor: "ietf", stream: "IETF" },
};

const XML = (key: string) => `<bibdata type="standard"><docidentifier primary="true">${key}</docidentifier></bibdata>`;

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function gql(query: string, variables?: Record<string, unknown>) {
  const res = await SELF.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  return res.json<{ data?: Record<string, unknown>; errors?: { message: string }[] }>();
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows: [
        { key: "ISO 19115-1:2018", file: "data/iso-19115-1-2018.yaml", data: ISO_DOC, keys: ["ISO19115-1:2018"] },
      ],
      blobs: { "iso/data/iso-19115-1-2018": XML("ISO 19115-1:2018") },
    }),
  }));
  await SELF.fetch("http://localhost/admin/ingest-v2/rfcs", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "rfcs",
      repo: "relaton/relaton-data-rfcs",
      final: true,
      rows: [
        { key: "RFC 8446", file: "rfc8446.yaml", data: RFC_DOC, keys: ["RFC8446"] },
      ],
      blobs: {},
    }),
  }));
});

describe("model-derived GraphQL", () => {
  it("serves the stored record through the model schema's own fields", async () => {
    const { data, errors } = await gql(`{
      document(key: "ISO 19115-1:2018") {
        key flavor indexedAt
        id schema_version docnumber type
        docidentifier { content type primary }
        title { content language script type }
        source { type content }
        date { type at }
        contributor {
          role { type }
          organization { name { content } abbreviation { content } uri { content } }
        }
        edition { content }
        language script
        status { stage { content } substage { content } }
        relation { type target bibitem { docidentifier { content } } }
        series { title { content } abbreviation { content } }
        classification { type content }
        ext { flavor doctype { content } ics { code text } structuredidentifier { type } }
      }
    }`);
    expect(errors).toBeUndefined();
    const doc = data!.document as Record<string, unknown>;
    expect(doc.key).toBe("ISO 19115-1:2018");
    expect(doc.flavor).toBe("iso");
    expect(typeof doc.indexedAt).toBe("string");
    expect(doc.schema_version).toBe("v1.1.2");
    expect(doc.docnumber).toBe("19115-1");
    expect(doc.type).toBe("standard");
    expect(doc.docidentifier).toEqual([
      { content: "ISO 19115-1:2018", type: "ISO", primary: true },
      { content: "10.2600/19115-1", type: "DOI", primary: null },
    ]);
    expect(doc.title).toEqual([
      { content: "Geographic information - Metadata", language: "en", script: "Latn", type: "main" },
      { content: "Information géographique - Métadonnées", language: "fr", script: null, type: "main" },
    ]);
    expect(doc.source).toEqual([{ type: "src", content: "https://www.iso.org/standard/53798.html" }]);
    expect(doc.date).toEqual([{ type: "published", at: "2018-11-01" }]);
    expect(doc.contributor).toEqual([
      {
        role: [{ type: "publisher" }],
        organization: {
          name: [{ content: "International Organization for Standardization" }],
          abbreviation: { content: "ISO" },
          uri: [{ content: "https://www.iso.org" }],
        },
      },
    ]);
    expect(doc.edition).toEqual({ content: "3" });
    expect(doc.language).toEqual(["en"]);
    expect(doc.script).toEqual(["Latn"]);
    expect(doc.status).toEqual({ stage: { content: "60" }, substage: { content: "60" } });
    expect(doc.relation).toEqual([
      { type: "updates", target: "ISO 19115:2003", bibitem: { docidentifier: [{ content: "ISO 19115:2003" }] } },
    ]);
    expect(doc.series).toEqual([
      { title: [{ content: "ISO Geographic information" }], abbreviation: { content: "GIS" } },
    ]);
    expect(doc.classification).toEqual([{ type: "ICS", content: "35.240.70" }]);
    expect(doc.ext).toEqual({
      flavor: "iso",
      doctype: { content: "international-standard" },
      ics: [{ code: "35.240.70", text: "Geographic information" }],
      // A single stored StructuredIdentifier at a list field is presented as
      // its one-element list.
      structuredidentifier: [{ type: "ISO" }],
    });
  });

  it("is the model schema: the type's fields are the model's, not a hand-written subset", async () => {
    const { data } = await gql(`{
      __type(name: "BibliographicItem") { fields { name } }
      __schema { types { name } }
    }`);
    const itemFields = (data!.__type as { fields: { name: string }[] }).fields.map((f) => f.name);
    for (const field of [
      "id", "schema_version", "fetched", "type", "formattedref", "title", "source", "docidentifier",
      "docnumber", "date", "contributor", "edition", "version", "note", "language", "locale", "script",
      "abstract", "status", "copyright", "relation", "series", "medium", "place", "price", "extent",
      "size", "accesslocation", "license", "classification", "keyword", "validity", "depiction", "ext",
      "unmodeled", "key", "flavor", "indexedAt", "raw", "xml",
    ]) {
      expect(itemFields, `BibliographicItem.${field}`).toContain(field);
    }
    expect(itemFields).not.toContain("docids");
    expect(itemFields).not.toContain("titles");
    const typeNames = (data!.__schema as { types: { name: string }[] }).types.map((t) => t.name);
    for (const name of ["Title", "Docidentifier", "Contributor", "ContributorRole", "Date", "Organization", "Person", "FullName", "Relation", "ItemBase", "Ext", "Status", "StatusStage", "Place", "Series", "ApiVersion", "DocumentConnection"]) {
      expect(typeNames, name).toContain(name);
    }
  });

  it("surfaces unmodeled and raw data losslessly", async () => {
    const { data, errors } = await gql(`{
      iso: document(key: "ISO 19115-1:2018") {
        unmodeled
        raw
        keyword { vocab { content } unmodeled }
        ext { unmodeled }
      }
      rfc: document(key: "RFC 8446") { unmodeled ext { unmodeled } }
    }`);
    expect(errors).toBeUndefined();
    const iso = data!.iso as Record<string, unknown>;
    // Every top-level property of the live-shaped record is a model attribute.
    expect(iso.unmodeled).toBeNull();
    // A declared field whose stored shape differs goes to unmodeled whole.
    expect(iso.keyword).toEqual([{ vocab: null, unmodeled: { vocab: [{ content: "metadata" }] } }]);
    // Flavor ext fields no generic schema declares.
    expect((iso.ext as { unmodeled: unknown }).unmodeled).toEqual({ gbtype: "sample-extra" });

    const rfc = data!.rfc as Record<string, unknown>;
    expect(rfc.unmodeled).toEqual({ provenance: { source: "sample" } });
    expect((rfc.ext as { unmodeled: unknown }).unmodeled).toEqual({ stream: "IETF" });

    // `raw` is the stored model JSON exactly as stored.
    const rest = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1%3A2018");
    const body = await rest.json<Record<string, unknown>>();
    delete body.availability;
    delete body.access;
    expect(iso.raw).toEqual(body);
  });

  it("serves the opt-in xml field from the R2 blob", async () => {
    const { data } = await gql(`{ document(key: "ISO 19115-1:2018") { xml } }`);
    expect((data!.document as { xml: string }).xml).toBe(XML("ISO 19115-1:2018"));
    const missing = await gql(`{ document(key: "RFC 8446") { xml } }`);
    expect((missing.data!.document as { xml: string | null }).xml).toBeNull();
  });

  it("resolves many identifiers in one documentsByKeys operation, aligned with the input", async () => {
    const { data, errors } = await gql(
      `query($keys: [ID!]!) { documentsByKeys(keys: $keys) { key flavor title { content } } }`,
      { keys: ["ISO 19115-1:2018", "ISO19115-1:2018", "RFC8446", "NOPE 1"] },
    );
    expect(errors).toBeUndefined();
    const items = data!.documentsByKeys as ({ key: string; flavor: string; title: { content: string }[] } | null)[];
    expect(items.map((item) => item && [item.key, item.flavor])).toEqual([
      ["ISO 19115-1:2018", "iso"],
      ["ISO 19115-1:2018", "iso"],
      ["RFC 8446", "rfcs"],
      null,
    ]);
    // Field selection: only the requested fields come back.
    expect(Object.keys(items[0]!)).toEqual(["key", "flavor", "title"]);
  }, 30_000); // the miss loads the pubid grammar engines on first use

  it("caps documentsByKeys at 100 keys", async () => {
    const keys = Array.from({ length: 101 }, (_, i) => `NOPE ${i}`);
    const { errors } = await gql(
      `query($keys: [ID!]!) { documentsByKeys(keys: $keys) { key } }`,
      { keys },
    );
    expect(errors?.[0]?.message).toContain("at most 100");
  });

  it("paginates the connection with the shared storage v2 SQL", async () => {
    const page1 = await gql(`{ documents(first: 1) { edges { cursor node { key } } pageInfo { hasNextPage endCursor } } }`);
    const conn1 = page1.data!.documents as { edges: { cursor: string; node: { key: string } }[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
    expect(conn1.edges[0]!.node.key).toBe("ISO 19115-1:2018");
    expect(conn1.pageInfo.hasNextPage).toBe(true);

    const page2 = await gql(
      `query($after: String) { documents(first: 1, after: $after) { edges { node { key } } pageInfo { hasNextPage } } }`,
      { after: conn1.pageInfo.endCursor },
    );
    const conn2 = page2.data!.documents as { edges: { node: { key: string } }[]; pageInfo: { hasNextPage: boolean } };
    expect(conn2.edges[0]!.node.key).toBe("RFC 8446");
    expect(conn2.pageInfo.hasNextPage).toBe(false);
  });

  it("filters by title, contributor, and relation", async () => {
    const tls = await gql(`{ documents(title: "Transport Layer Security") { edges { node { key } } } }`);
    expect((tls.data!.documents as { edges: { node: { key: string } }[] }).edges.map((e) => e.node.key))
      .toEqual(["RFC 8446"]);

    const iso = await gql(`{ documents(contributor: "ISO") { edges { node { key } } } }`);
    expect((iso.data!.documents as { edges: { node: { key: string } }[] }).edges.map((e) => e.node.key))
      .toEqual(["ISO 19115-1:2018"]);

    const updated = await gql(`{ documents(relation: { type: "updates" }) { edges { node { key } } } }`);
    expect((updated.data!.documents as { edges: { node: { key: string } }[] }).edges.map((e) => e.node.key))
      .toEqual(["ISO 19115-1:2018"]);
  });

  it("finds a document by its title in another language", async () => {
    const { data } = await gql(`{ documents(title: "Information géographique") { edges { node { key } } } }`);
    expect((data!.documents as { edges: { node: { key: string } }[] }).edges.map((e) => e.node.key))
      .toEqual(["ISO 19115-1:2018"]);
  });

  it("filters by doctype and status when the body is in R2", async () => {
    expect(await env.DB.prepare("SELECT data FROM documents_v2 WHERE key = 'ISO 19115-1:2018'").first("data")).toBe("");
    for (const filter of [`doctype: "international-standard", flavor: "iso"`, `status: "60"`]) {
      const { data, errors } = await gql(`{ documents(${filter}) { edges { node { key } } } }`);
      expect(errors).toBeUndefined();
      expect((data!.documents as { edges: { node: { key: string } }[] }).edges.map((e) => e.node.key))
        .toEqual(["ISO 19115-1:2018"]);
    }
  });

  it("traverses a relation target to its BibliographicItem", async () => {
    const { data } = await gql(`{ document(key: "RFC 8446") { relation { type target item { key flavor docidentifier { content } } } } }`);
    const [relation] = (data!.document as { relation: { type: string; target: string; item: unknown }[] }).relation;
    expect(relation!.type).toBe("obsoletes");
    // The obsoletes target names RFC 8446 itself; the traversal resolves
    // whatever key it names — here the same document.
    expect((relation!.item as { key: string }).key).toBe("RFC 8446");
    expect((relation!.item as { docidentifier: { content: string }[] }).docidentifier[0]!.content).toBe("RFC 8446");
  });

  it("reports flavors and version from storage v2", async () => {
    const { data } = await gql(`{ flavors { flavor repo docCount } version { release relaton } }`);
    expect(data!.flavors).toEqual([
      { flavor: "iso", repo: "relaton/relaton-data-iso", docCount: 1 },
      { flavor: "rfcs", repo: "relaton/relaton-data-rfcs", docCount: 1 },
    ]);
    expect((data!.version as { relaton: string }).relaton).toBe("3.0.4");
  });
  it("answers 503 + Retry-After when D1 is overloaded instead of a 200 with errors", async () => {
    const fakeDb = {
      prepare: () => {
        throw new Error("D1_ERROR: D1 DB is overloaded");
      },
    };
    const overloadedEnv = Object.create(env, { DB: { value: fakeDb, enumerable: true } });
    const res = await createApp({}).request("http://localhost/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: '{ document(key: "ISO 19115-1:2018") { key } }' }),
    }, overloadedEnv as never);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    const body = await res.json<{ errors?: { message: string }[] }>();
    expect(body.errors?.[0]?.message).toContain("D1 DB is overloaded");
  });
});
