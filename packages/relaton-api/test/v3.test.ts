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
import facetCountsSql from "../migrations/0029_documents_search_facet_counts.sql?raw";
import { splitSqlStatements } from "./split-sql";

// API v3 (TODO.api/03) over storage v2: seeded through the ingest-v2 admin
// route, then served by the routes under test.
const DOC = (key: string, year: string, title: string) => ({
  doctype: "standard",
  docidentifier: [{ content: key, type: "ISO", primary: true }],
  title: [{ content: title, type: "main", language: ["en"] }],
  date: [{ type: "published", at: `${year}-01-01` }],
});

const XML = (key: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<bibdata type="standard"><docidentifier type="ISO" primary="true">${key}</docidentifier></bibdata>`;

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function seed() {
  await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows: [
        { key: "ISO 19115-1:2014", file: "data/iso-19115-1-2014.yaml", data: DOC("ISO 19115-1:2014", "2014", "Metadata"), keys: ["ISO19115-1:2014"] },
        { key: "ISO 19115-1:2018", file: "data/iso-19115-1-2018.yaml", data: DOC("ISO 19115-1:2018", "2018", "Metadata"), keys: ["ISO19115-1:2018"] },
        { key: "ISO 99999:2999", file: "data/iso-99999.yaml", data: DOC("ISO 99999:2999", "2999", "No XML here"), keys: ["ISO99999:2999", "ISO999992999"] },
      ],
      blobs: {
        "iso/data/iso-19115-1-2014": XML("ISO 19115-1:2014"),
        "iso/data/iso-19115-1-2018": XML("ISO 19115-1:2018"),
      },
    }),
  }));
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql, facetCountsSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  await seed();
});

describe("GET /v3/documents/{key}", () => {
  it("serves the model JSON by default", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json<Record<string, unknown>>();
    expect(body.docidentifier).toEqual([{ content: "ISO 19115-1:2014", type: "ISO", primary: true }]);
  });

  it("negotiates YAML via Accept and format", async () => {
    for (const [init, type] of [
      [{ headers: { Accept: "application/yaml" } }, "application/yaml"],
      [{ headers: { Accept: "application/relaton+xml" } }, "application/relaton+xml"],
      [{ url: "?format=yaml" }, "application/yaml"],
    ] as [RequestInit, string][]) {
      const url = "url" in init ? `http://localhost/v3/documents/ISO%2019115-1:2014${init.url}` : "http://localhost/v3/documents/ISO%2019115-1:2014";
      const res = await SELF.fetch(url, init);
      expect(res.headers.get("content-type")).toContain(type);
      await res.text();
    }
  });

  it("serves the stored bibdata XML for the xml negotiation", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014", {
      headers: { Accept: "application/relaton+xml" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(XML("ISO 19115-1:2014").slice(-60));
  });

  it("answers 406 problem+json when XML is requested but none is stored", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2099999:2999", {
      headers: { Accept: "application/relaton+xml" },
    });
    expect(res.status).toBe(406);
    const body = await res.json<Record<string, unknown>>();
    expect(body.title).toBe("Not Acceptable");
  });

  it("varies on Accept and answers 406 for an Accept header it cannot serve", async () => {
    const ok = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014");
    expect(ok.headers.get("Vary")).toBe("Accept");
    await ok.text();

    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014", {
      headers: { Accept: "image/png" },
    });
    expect(res.status).toBe(406);
    const body = await res.json<Record<string, unknown>>();
    expect(body.title).toBe("Not Acceptable");
  });

  it("sets a strong ETag with immutable caching and answers 304", async () => {
    const first = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014");
    const etag = first.headers.get("ETag")!;
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    await first.text();

    const second = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014", {
      headers: { "If-None-Match": etag },
    });
    expect(second.status).toBe(304);
  });

  it("answers HEAD with headers only", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBeTruthy();
    expect(await res.text()).toBe("");
  });

  it("serves repeat fetches from the version-stamped edge cache", async () => {
    // ISO 99999:2999 is the one seeded document no earlier test GETs, so
    // the first fetch here is a genuine miss.
    const first = await SELF.fetch("http://localhost/v3/documents/ISO%2099999:2999");
    expect(first.headers.get("X-Relaton-Cache")).toBe("miss");
    const body = await first.text();

    const second = await SELF.fetch("http://localhost/v3/documents/ISO%2099999:2999");
    expect(second.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(second.headers.get("ETag")).toBe(first.headers.get("ETag"));
    expect(await second.text()).toBe(body);

    // Spelling variants of the same key share the canonical entry.
    const variant = await SELF.fetch("http://localhost/v3/documents/ISO-99999-2999");
    expect(variant.headers.get("X-Relaton-Cache")).toBe("hit");
    await variant.text();
  });

  it("serves fresh content after a re-ingest bumps the key version", async () => {
    const before = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014");
    const oldEtag = before.headers.get("ETag")!;
    await before.text();

    const updated = DOC("ISO 19115-1:2014", "2014", "Metadata, revised");
    const res = await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor: "iso",
        repo: "relaton/relaton-data-iso",
        final: true,
        relatonVersion: "3.0.4",
        rows: [{ key: "ISO 19115-1:2014", file: "data/iso-19115-1-2014.yaml", data: updated, keys: ["ISO19115-1:2014"] }],
        blobs: {},
      }),
    }));
    expect(res.status).toBe(200);

    const after = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2014");
    expect(after.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(after.headers.get("ETag")).not.toBe(oldEtag);
    const body = await after.json<{ title: { content: string }[] }>();
    expect(body.title[0]!.content).toBe("Metadata, revised");
  });

  it("normalizes key spelling through the lookup tokens", async () => {
    // The dataset's normKey token (uppercased, whitespace-stripped) backs
    // the fallback, so case and spacing variants of a key resolve.
    for (const spelling of ["ISO19115-1:2014", "iso%2019115-1:2014", "ISO%20%2019115-1:2014"]) {
      const res = await SELF.fetch(`http://localhost/v3/documents/${spelling}`);
      expect(res.status, spelling).toBe(200);
      const body = await res.json<{ docidentifier: { content: string }[] }>();
      expect(body.docidentifier[0]!.content).toBe("ISO 19115-1:2014");
    }

    // Hyphen variants resolve against hyphen-free tokens (RFC-8446 → RFC8446).
    const hyphened = await SELF.fetch("http://localhost/v3/documents/ISO-99999-2999");
    expect(hyphened.status).toBe(200);
    expect(((await hyphened.json<{ docidentifier: { content: string }[] }>()).docidentifier[0]!).content).toBe("ISO 99999:2999");
  });

  it("404s as problem+json for an unknown key", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%20NOTHING");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  // Citation export formats (#317): the stored record serialised as BibTeX,
  // RIS and CSL-JSON — by ?format= and by Accept negotiation — with the same
  // ETag/immutable-caching edge layer as the other representations.
  it("serves BibTeX, RIS and CSL-JSON via ?format=", async () => {
    const cases: [string, string, string][] = [
      ["bibtex", "application/x-bibtex", "@misc{ISO999992999,\n  title = {No XML here},\n  year = {2999},\n  month = {jan},\n  month_numeric = {1}\n}\n"],
      ["ris", "text/x-research-info-systems", "TY  - STD\r\nTI  - No XML here\r\nID  - ISO 99999:2999\r\nPY  - 2999\r\nER  - \r\n"],
      ["csl-json", "application/vnd.citationstyles.csl+json", "[{\"id\":\"ISO 99999:2999\",\"type\":\"standard\",\"title\":\"No XML here\",\"issued\":{\"date-parts\":[[\"2999\"]]},\"number\":\"ISO 99999:2999\"}]\n"],
    ];
    for (const [format, type, expected] of cases) {
      const res = await SELF.fetch(`http://localhost/v3/documents/ISO%2099999:2999?format=${format}`);
      expect(res.status, format).toBe(200);
      expect(res.headers.get("content-type"), format).toContain(type);
      expect(res.headers.get("Vary"), format).toBe("Accept, Accept-Encoding");
      expect(await res.text(), format).toBe(expected);
    }
  });

  it("negotiates the same exports on the Accept header", async () => {
    const cases: [string, string, string][] = [
      ["application/x-bibtex", "application/x-bibtex", "@misc{ISO1911512018,"],
      ["text/x-research-info-systems", "text/x-research-info-systems", "TY  - STD"],
      ["application/x-research-info-systems", "text/x-research-info-systems", "TY  - STD"],
      ["application/vnd.citationstyles.csl+json", "application/vnd.citationstyles.csl+json", "[{"],
      ["application/xml", "application/relaton+xml", XML("ISO 19115-1:2018")],
      ["application/x-yaml", "application/yaml", "title:"],
    ];
    for (const [accept, type, expected] of cases) {
      const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2018", { headers: { Accept: accept } });
      expect(res.status, accept).toBe(200);
      expect(res.headers.get("content-type"), accept).toContain(type);
      expect(await res.text(), accept).toContain(expected);
    }
  });

  it("sets Content-Disposition on bibtex and ris downloads", async () => {
    const bib = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2018?format=bibtex");
    expect(bib.headers.get("content-disposition")).toBe('attachment; filename="ISO1911512018.bib"');
    await bib.text();
    const ris = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2018?format=ris");
    expect(ris.headers.get("content-disposition")).toBe('attachment; filename="ISO1911512018.ris"');
    await ris.text();
  });

  it("caches an export like any representation and keeps its headers", async () => {
    // ISO 19115-1:2014 has not been fetched in csl-json yet — a genuine miss.
    const url = "http://localhost/v3/documents/ISO%2019115-1:2014?format=csl-json";
    const first = await SELF.fetch(url);
    expect(first.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    const body = await first.text();
    const second = await SELF.fetch(url);
    expect(second.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(second.headers.get("content-type")).toContain("application/vnd.citationstyles.csl+json");
    expect(await second.text()).toBe(body);
  });

  it("still 406s an export Accept header when only another type is served", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2018?format=bibtex", {
      headers: { Accept: "image/png" },
    });
    // An explicit format wins over an Accept the route cannot serve.
    expect(res.status).toBe(200);
    await res.text();
    const unknown = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1:2018", {
      headers: { Accept: "text/csv" },
    });
    expect(unknown.status).toBe(406);
    await unknown.text();
  });
});

describe("GET /v3/documents", () => {
  it("pages key-ordered with a next Link header and follows the cursor", async () => {
    const first = await SELF.fetch("http://localhost/v3/documents?limit=2");
    expect(first.status).toBe(200);
    const body = await first.json<{ items: { key: string }[]; next_cursor: string | null }>();
    expect(body.items.map((i) => i.key)).toEqual(["ISO 19115-1:2014", "ISO 19115-1:2018"]);
    expect(body.next_cursor).toBeTruthy();
    expect(first.headers.get("Link")).toContain('rel="next"');

    const next = await SELF.fetch(`http://localhost/v3/documents?limit=2&cursor=${body.next_cursor}`);
    const page2 = await next.json<{ items: { key: string }[]; next_cursor: string | null }>();
    expect(page2.items.map((i) => i.key)).toEqual(["ISO 99999:2999"]);
    expect(page2.next_cursor).toBeNull();
  });

  it("filters by flavor and title query", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents?q=Metadata&flavor=iso");
    const body = await res.json<{ items: { key: string }[] }>();
    expect(body.items.map((i) => i.key)).toEqual(["ISO 19115-1:2014", "ISO 19115-1:2018"]);
  });

  it("filters by identifier text, not just titles", async () => {
    // "19115" appears in the seeded docidentifier but in no title — the q
    // filter matches the identifiers projection too (v1 search parity).
    const res = await SELF.fetch("http://localhost/v3/documents?q=19115");
    const body = await res.json<{ items: { key: string }[] }>();
    expect(body.items.map((i) => i.key)).toEqual(["ISO 19115-1:2014", "ISO 19115-1:2018"]);
  });

  it("422s an invalid cursor as problem+json", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents?cursor=%21%21not-base64%21%21");
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  it("serves a repeated listing from the short edge cache", async () => {
    const first = await SELF.fetch("http://localhost/v3/documents?limit=1&flavor=iso");
    expect(first.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(first.headers.get("cache-control")).toBe("public, max-age=120");
    const body = await first.json();

    const repeat = await SELF.fetch("http://localhost/v3/documents?flavor=iso&limit=1");
    expect(repeat.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(await repeat.json()).toEqual(body);
  });
});

describe("GET /v3/documents/keys", () => {
  type KeyPage = { keys: string[]; next_cursor: string | null; total: number };

  it("lists every key of a flavor, key-ordered, with the live total", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/keys?flavor=iso");
    expect(res.status).toBe(200);
    const body = await res.json<KeyPage>();
    expect(body).toEqual({
      keys: ["ISO 19115-1:2014", "ISO 19115-1:2018", "ISO 99999:2999"],
      next_cursor: null,
      total: 3,
    });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
  });

  it("pages through the cursor and serves each key once", async () => {
    const seen: string[] = [];
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const res = await SELF.fetch(`http://localhost/v3/documents/keys?flavor=iso&limit=2&cursor=${cursor}`);
      const body = await res.json<KeyPage>();
      seen.push(...body.keys);
      if (!body.next_cursor) break;
      expect(res.headers.get("Link")).toContain('rel="next"');
      cursor = body.next_cursor;
    }
    expect(seen).toEqual(["ISO 19115-1:2014", "ISO 19115-1:2018", "ISO 99999:2999"]);
  });

  it("lists keys that the resolve endpoint serves", async () => {
    const body = await (await SELF.fetch("http://localhost/v3/documents/keys?flavor=iso")).json<KeyPage>();
    for (const key of body.keys) {
      const res = await SELF.fetch(`http://localhost/v3/documents/${encodeURIComponent(key)}`);
      expect(res.status).toBe(200);
      await res.text();
    }
  });

  it("matches the doc_count of /v3/flavors", async () => {
    const body = await (await SELF.fetch("http://localhost/v3/documents/keys?flavor=iso")).json<KeyPage>();
    const flavors = await (await SELF.fetch("http://localhost/v3/flavors")).json<{ flavors: { flavor: string; doc_count: number }[] }>();
    expect(flavors.flavors.find((f) => f.flavor === "iso")!.doc_count).toBe(body.total);
  });

  it("answers a matching If-None-Match with 304", async () => {
    const first = await SELF.fetch("http://localhost/v3/documents/keys?flavor=iso");
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    await first.text();
    const again = await SELF.fetch("http://localhost/v3/documents/keys?flavor=iso", { headers: { "If-None-Match": etag! } });
    expect(again.status).toBe(304);
    const weak = await SELF.fetch("http://localhost/v3/documents/keys?flavor=iso", { headers: { "If-None-Match": `W/${etag}` } });
    expect(weak.status).toBe(304);
  });

  it("rejects a missing flavor, an unknown flavor and a bad cursor as problem+json", async () => {
    for (const [query, status] of [
      ["", 400],
      ["?flavor=nosuch", 404],
      ["?flavor=iso&cursor=%21%21not-base64%21%21", 422],
      ["?flavor=iso&limit=50001", 400],
    ] as [string, number][]) {
      const res = await SELF.fetch(`http://localhost/v3/documents/keys${query}`);
      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      await res.text();
    }
  });
});

describe("GET /v3/flavors and /v3/version", () => {
  it("reports coverage and versions", async () => {
    const flavors = await SELF.fetch("http://localhost/v3/flavors");
    const flavorBody = await flavors.json<{ flavors: { flavor: string; doc_count: number }[] }>();
    expect(flavorBody.flavors).toEqual([{ flavor: "iso", repo: "relaton/relaton-data-iso", last_modified: null, indexed_at: expect.any(String), doc_count: 3, index_sha256: null, ingest: true }]);

    const version = await SELF.fetch("http://localhost/v3/version");
    const versionBody = await version.json<{ release: string; relaton: string }>();
    expect(versionBody.relaton).toBe("3.0.4");
    expect(versionBody.release).toBeTruthy();
  });

  it("serves a repeated flavors read from the short edge cache", async () => {
    const url = "http://localhost/v3/flavors?cache=probe";
    const first = await SELF.fetch(url);
    expect(first.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(first.headers.get("cache-control")).toBe("public, max-age=120");
    const body = await first.json();
    const repeat = await SELF.fetch(url);
    expect(repeat.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(await repeat.json()).toEqual(body);
  });

  it("reports the index_sha256 generation marker per flavor", async () => {
    await env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('index_sha256:iso', 'sha-iso') ON CONFLICT(key) DO UPDATE SET value='sha-iso'",
    ).run();
    const res = await SELF.fetch("http://localhost/v3/flavors?marker=1");
    const body = await res.json<{ flavors: { flavor: string; index_sha256: string | null }[] }>();
    expect(body.flavors[0]).toMatchObject({ flavor: "iso", index_sha256: "sha-iso" });
  });
});

describe("GET /v3/documents/{key}/graph and /v3/citations/{key}/chain", () => {
  beforeAll(async () => {
    // an amendment that declares its base by primary docid: projectRelations
    // stores the target as the base's docidentifier content, which is what
    // the graph walk's incoming edge query matches against.
    await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor: "iso",
        repo: "relaton/relaton-data-iso",
        final: true,
        relatonVersion: "3.0.4",
        rows: [
          {
            key: "ISO 19115-1 A1:2020",
            file: "data/iso-19115-1-a1-2020.yaml",
            data: {
              ...DOC("ISO 19115-1 A1:2020", "2020", "Metadata amendment"),
              relation: [{ type: "amends", bibitem: { docidentifier: [{ content: "ISO 19115-1:2014", type: "ISO" }] } }],
            },
            keys: ["ISO19115-1A1:2020"],
          },
        ],
        blobs: {},
      }),
    }));
  });

  it("walks outgoing relations into resolved nodes", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1%20A1%3A2020/graph");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.root.key).toBe("ISO 19115-1 A1:2020");
    const edge = body.edges.find((e: any) => e.type === "amends");
    expect(edge.from).toBe("ISO 19115-1 A1:2020");
    expect(edge.to).toBe("ISO 19115-1:2014");
    expect(body.nodes.map((n: any) => n.key)).toContain("ISO 19115-1:2014");
  });

  it("walks incoming relations from the base document", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1%3A2014/graph?depth=1");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const edge = body.edges.find((e: any) => e.type === "amends");
    expect(edge).toBeTruthy();
    expect(body.nodes.map((n: any) => n.key)).toContain("ISO 19115-1 A1:2020");
  });

  it("surfaces targets outside the corpus as external", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1%20A1%3A2020/graph?depth=1&types=derivedFrom");
    const body = await res.json() as any;
    expect(body.edges).toEqual([]);
  });

  it("404s an unknown root", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/NOPE/graph");
    expect(res.status).toBe(404);
  });

  it("chains the edition family date-ordered", async () => {
    const res = await SELF.fetch("http://localhost/v3/citations/ISO%2019115-1%20A1%3A2020/chain");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const keys = body.chain.map((n: any) => n.key);
    expect(keys).toContain("ISO 19115-1 A1:2020");
    expect(keys).toContain("ISO 19115-1:2014");
    expect(keys.indexOf("ISO 19115-1:2014")).toBeLessThan(keys.indexOf("ISO 19115-1 A1:2020"));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("does not list the root among the nodes of its own graph", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2019115-1%20A1%3A2020/graph?depth=2");
    const body = await res.json() as any;
    expect(body.nodes.map((n: any) => n.key)).not.toContain("ISO 19115-1 A1:2020");
  });
});

describe("GET /v3/documents/{key}/graph resolves relation targets through doc_keys", () => {
  const RFC = (key: string, relation: { type: string; target: string }[] = []) => ({
    doctype: "rfc",
    docidentifier: [{ content: key, type: "IETF", primary: true }],
    title: [{ content: `${key} title`, type: "main", language: ["en"] }],
    date: [{ type: "published", at: "2018-08-01" }],
    relation: relation.map((r) => ({ type: r.type, bibitem: { docidentifier: [{ content: r.target, type: "IETF" }] } })),
  });

  beforeAll(async () => {
    await SELF.fetch("http://localhost/admin/ingest-v2/ietf", auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor: "ietf",
        repo: "relaton/relaton-data-ietf",
        final: true,
        relatonVersion: "3.0.4",
        rows: [
          {
            key: "RFC 8446",
            file: "data/RFC8446.yaml",
            data: RFC("RFC 8446", [
              { type: "updates", target: "RFC5705" },
              { type: "obsoletedBy", target: "RFC9846" },
              { type: "updates", target: "RFC7777" },
            ]),
            keys: ["RFC8446"],
          },
          { key: "RFC 5705", file: "data/RFC5705.yaml", data: RFC("RFC 5705"), keys: ["RFC5705"] },
          { key: "RFC 9846", file: "data/RFC9846.yaml", data: RFC("RFC 9846"), keys: ["RFC9846"] },
          {
            key: "RFC 9999",
            file: "data/RFC9999.yaml",
            data: RFC("RFC 9999", [{ type: "updates", target: "RFC8446" }]),
            keys: ["RFC9999"],
          },
        ],
        blobs: {},
      }),
    }));
  });

  async function rfc8446Graph() {
    const res = await SELF.fetch("http://localhost/v3/documents/RFC%208446/graph?depth=1");
    expect(res.status).toBe(200);
    return await res.json() as {
      root: { key: string };
      nodes: { key: string }[];
      edges: { from: string; type: string; to: string }[];
      external: string[];
    };
  }

  it("resolves targets written without the space into record nodes", async () => {
    const body = await rfc8446Graph();
    const nodeKeys = body.nodes.map((n) => n.key);
    expect(nodeKeys).toContain("RFC 5705");
    expect(nodeKeys).toContain("RFC 9846");
    expect(body.edges).toContainEqual({ from: "RFC 8446", type: "updates", to: "RFC 5705" });
    expect(body.edges).toContainEqual({ from: "RFC 8446", type: "obsoletedBy", to: "RFC 9846" });
  });

  it("keeps a target that is not in the index as external", async () => {
    const body = await rfc8446Graph();
    expect(body.external).toEqual(["RFC7777"]);
    expect(body.edges).toContainEqual({ from: "RFC 8446", type: "updates", to: "RFC7777" });
  });

  it("finds incoming relations that point to a lookup key of the record", async () => {
    const body = await rfc8446Graph();
    expect(body.edges).toContainEqual({ from: "RFC 9999", type: "updates", to: "RFC 8446" });
    expect(body.nodes.map((n) => n.key)).toContain("RFC 9999");
  });

  it("uses only node keys, the root key or externals as edge endpoints", async () => {
    const body = await rfc8446Graph();
    const placed = new Set([body.root.key, ...body.nodes.map((n) => n.key), ...body.external]);
    for (const edge of body.edges) {
      expect(placed.has(edge.from)).toBe(true);
      expect(placed.has(edge.to)).toBe(true);
    }
  });

  it("lists the incoming lookup-key relation in the timeline", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/RFC%208446/timeline");
    expect(res.status).toBe(200);
    const body = await res.json() as { events: { direction: string; key?: string }[] };
    expect(body.events.some((e) => e.direction === "in" && e.key === "RFC 9999")).toBe(true);
    expect(body.events.some((e) => e.direction === "out" && e.key === "RFC 5705")).toBe(true);
  });
});

describe("GET /v3/documents (fuzzy lane) and /v3/documents/facets", () => {
  it("falls back to the fuzzy lane when only the normalized form matches", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents?q=O19115&limit=5");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.items.length).toBeLessThan(2);
    const hit = body.fuzzy_hits.find((h: any) => h.key === "ISO 19115-1:2014");
    expect(hit).toBeTruthy();
    expect(hit.highlight).toContain("<mark>");
  });

  it("adds the search and trigram phases of a text query as Server-Timing", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents?q=Metadata&limit=7");
    expect(res.status).toBe(200);
    await res.text();
    const names = (res.headers.get("Server-Timing") ?? "").split(",").map((part) => part.trim().split(";")[0]);
    expect(names).toEqual(expect.arrayContaining(["search", "trigram", "d1"]));
  });

  it("skips the trigram phase when the text search fills the page", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents?q=Metadata&limit=1");
    expect(res.status).toBe(200);
    const body = await res.json() as { items: unknown[]; fuzzy_hits: unknown[] };
    expect(body.items).toHaveLength(1);
    expect(body.fuzzy_hits).toEqual([]);
    const names = (res.headers.get("Server-Timing") ?? "").split(",").map((part) => part.trim().split(";")[0]);
    expect(names).toContain("search");
    expect(names).not.toContain("trigram");
  });

  it("adds the page and D1 phases to a listing without q", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents?limit=9");
    await res.text();
    const header = res.headers.get("Server-Timing") ?? "";
    const names = header.split(",").map((part) => part.trim().split(";")[0]);
    expect(names).toContain("search");
    expect(names).toContain("d1");
    expect(names).not.toContain("trigram");
    expect(header).toMatch(/d1;dur=[\d.]+;desc="rows_read=\d+"/);
  });

  it("answers facets for the current query", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/facets");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const years = body.facets.year.map((y: any) => y.value);
    expect(years).toContain(2014);
    expect(years).toContain(2018);
  });

  it("scopes facets by flavor", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/facets?flavor=iso");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.facets.flavor.every((f: any) => f.value === "iso")).toBe(true);
  });

  it("filters documents by the published year", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents?flavor=iso&year=2014");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.items.map((i: any) => i.key)).toContain("ISO 19115-1:2014");
  });
});
