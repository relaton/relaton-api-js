import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { XMLParser } from "fast-xml-parser";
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

// Atom update feeds and watch URLs (#319): /v3/updates.atom, the per-flavour
// feed, the ?q= watch (resolved by the /v3/resolve parser) and the
// rel="alternate" discovery links on document reads and search.

interface SeedDoc {
  key: string;
  type: string;
  year: string;
  title: string;
}

const CORPUS: Record<string, SeedDoc[]> = {
  iso: [
    { key: "ISO 9001:2015", type: "ISO", year: "2015", title: "Quality management systems — Requirements" },
    { key: "ISO 9001:2008", type: "ISO", year: "2008", title: "Quality management systems — Requirements" },
  ],
  ietf: [
    { key: "RFC 8446", type: "IETF", year: "2018", title: "The Transport Layer Security (TLS) Protocol Version 1.3" },
  ],
};

const LAST_MODIFIED: Record<string, string> = {
  iso: "2026-12-20T00:00:00Z",
  ietf: "2026-12-10T00:00:00Z",
};

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  for (const [flavor, docs] of Object.entries(CORPUS)) {
    const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor,
        repo: `relaton/relaton-data-${flavor}`,
        final: true,
        lastModified: LAST_MODIFIED[flavor],
        rows: docs.map((d) => ({
          key: d.key,
          file: `data/${d.key.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.yaml`,
          data: {
            docidentifier: [{ content: d.key, type: d.type, primary: true }],
            title: [{ content: d.title, type: "main", language: ["en"] }],
            date: [{ type: "published", on: `${d.year}-01-01` }],
          },
          keys: [d.key.replace(/\s+/g, "")],
        })),
        blobs: {},
      }),
    }));
    expect(res.status).toBe(200);
    await res.text();
  }
}, 120_000);

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });

function feedOf(xml: string): Record<string, any> {
  return parser.parse(xml) as Record<string, any>;
}

function entriesOf(xml: string): Record<string, any>[] {
  const feed = feedOf(xml).feed as Record<string, any>;
  if (!feed.entry) return [];
  return Array.isArray(feed.entry) ? feed.entry : [feed.entry];
}

describe("GET /v3/updates.atom", () => {
  it("serves the fleet-wide update stream as a valid Atom feed", async () => {
    const res = await SELF.fetch("http://localhost/v3/updates.atom");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/atom+xml");
    expect(res.headers.get("cache-control")).toBe("public, max-age=120");
    const xml = await res.text();
    const feed = feedOf(xml).feed as Record<string, any>;

    expect(feed["@_xmlns"]).toBe("http://www.w3.org/2005/Atom");
    expect(feed.id).toBe("http://localhost/v3/updates.atom");
    expect(feed.title).toBe("Relaton API — dataset updates");
    expect(feed.updated).toBeTruthy();
    expect(feed.author.name).toBe("Relaton");
    expect(feed.link).toEqual(expect.arrayContaining([
      expect.objectContaining({ "@_rel": "self", "@_type": "application/atom+xml" }),
      expect.objectContaining({ "@_rel": "alternate", "@_type": "application/json" }),
    ]));

    const entries = entriesOf(xml);
    expect(entries.map((e) => e.title)).toEqual([
      "iso — 2 documents",
      "ietf — 1 documents",
    ]);
    // Newest update first; every entry carries the four required elements.
    expect(entries[0]!.updated).toBe("2026-12-20T00:00:00.000Z");
    for (const entry of entries) {
      expect(entry.id).toMatch(/\/v3\/flavors\/[a-z]+\/updates\.atom$/);
      expect(entry.title).toBeTruthy();
      expect(entry.updated).toBeTruthy();
      expect(entry.link["@_href"]).toMatch(/\/v3\/documents\?flavor=/);
      expect(entry.summary).toContain("documents; dataset updated");
    }
  });

  it("serves one flavour's stream and 404s an unknown flavour", async () => {
    const res = await SELF.fetch("http://localhost/v3/flavors/iso/updates.atom");
    expect(res.status).toBe(200);
    const xml = await res.text();
    const entries = entriesOf(xml);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.title).toBe("iso — 2 documents");
    expect((feedOf(xml).feed as Record<string, any>).title).toBe("Relaton API — iso updates");

    const unknown = await SELF.fetch("http://localhost/v3/flavors/nope/updates.atom");
    expect(unknown.status).toBe(404);
    await unknown.text();
  });

  it("narrows the feed with ?q= by the same parser /v3/resolve uses", async () => {
    const res = await SELF.fetch(`http://localhost/v3/updates.atom?q=${encodeURIComponent("ISO 9001")}`);
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(entriesOf(xml).map((e) => e.title)).toEqual(["iso — 2 documents"]);
    expect((feedOf(xml).feed as Record<string, any>).title).toContain("updates matching ISO 9001");

    // A watch that reaches nothing is still a valid, empty feed.
    const none = await SELF.fetch(`http://localhost/v3/updates.atom?q=${encodeURIComponent("zzzz-not-a-standard-qqq")}`);
    expect(none.status).toBe(200);
    const empty = feedOf(await none.text()).feed as Record<string, any>;
    expect(empty.entry).toBeUndefined();
    expect(empty.updated).toBeTruthy();

    const prefix = await SELF.fetch("http://localhost/v3/updates.atom?q=RFC");
    expect(prefix.status).toBe(200);
    expect(entriesOf(await prefix.text()).map((e) => e.title)).toEqual(["ietf — 1 documents"]);
  });

  it("filters with since= and rejects a malformed since or blank q", async () => {
    const res = await SELF.fetch("http://localhost/v3/updates.atom?since=2026-12-15");
    expect(entriesOf(await res.text()).map((e) => e.title)).toEqual(["iso — 2 documents"]);

    const badSince = await SELF.fetch("http://localhost/v3/updates.atom?since=not-a-date");
    expect(badSince.status).toBe(400);
    await badSince.text();

    const blank = await SELF.fetch("http://localhost/v3/updates.atom?q=%20%20");
    expect(blank.status).toBe(400);
    await blank.text();
  });

  it("serves repeats from the short edge cache", async () => {
    const first = await SELF.fetch("http://localhost/v3/flavors/ietf/updates.atom");
    expect(first.headers.get("X-Relaton-Cache")).toBe("miss");
    const body = await first.text();
    const second = await SELF.fetch("http://localhost/v3/flavors/ietf/updates.atom");
    expect(second.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(await second.text()).toBe(body);
  });

  it("advertises the feeds on document reads and search (rel=alternate, atom+xml)", async () => {
    const doc = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015");
    const docLinks = doc.headers.get("Link") ?? "";
    expect(docLinks).toContain('rel="alternate"; type="application/atom+xml"');
    expect(docLinks).toContain("<http://localhost/v3/flavors/iso/updates.atom>");
    expect(docLinks).toContain("<http://localhost/v3/updates.atom?q=ISO%209001%3A2015>");
    await doc.text();

    const search = await SELF.fetch("http://localhost/v3/search?q=quality");
    const searchLinks = search.headers.get("Link") ?? "";
    expect(searchLinks).toContain('rel="alternate"; type="application/atom+xml"');
    expect(searchLinks).toContain("<http://localhost/v3/updates.atom?q=quality>");
    await search.text();
  });

  it("is documented in the OpenAPI document", async () => {
    const res = await SELF.fetch("http://localhost/openapi.json");
    const doc = await res.json<{ paths: Record<string, unknown> }>();
    expect(doc.paths["/v3/updates.atom"]).toBeDefined();
    expect(doc.paths["/v3/flavors/{flavor}/updates.atom"]).toBeDefined();
  });
});
