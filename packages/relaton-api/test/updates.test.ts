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

// GET /v3/updates: the per-flavor last-update surface, the ingest's
// last_modified stamp (from the machine-index manifest's `generated`), and
// the site pages that show the same date.

const DOC = (key: string, year: string, title: string) => ({
  doctype: "standard",
  docidentifier: [{ content: key, type: "ISO", primary: true }],
  title: [{ content: title, type: "main", language: ["en"] }],
  date: [{ type: "published", on: `${year}-01-01` }],
});

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function ingest(body: Record<string, unknown>): Promise<void> {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${body.flavor as string}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
  expect(res.status).toBe(200);
}

interface UpdateRow {
  flavor: string;
  repo: string;
  doc_count: number;
  updated_at: string;
  indexed_at: string;
  index_sha256: string | null;
  ingest: boolean;
}

interface UpdatesBody {
  generated_at: string;
  flavors: UpdateRow[];
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  await ingest({
    flavor: "iso",
    repo: "relaton/relaton-data-iso",
    final: true,
    // The dataset's own last-update date, as the producer stamps it from
    // the manifest's `generated`.
    lastModified: "2026-12-20",
    rows: [
      { key: "ISO 19115-1:2014", file: "data/iso-19115-1-2014.yaml", data: DOC("ISO 19115-1:2014", "2014", "Metadata"), keys: ["ISO19115-1:2014"] },
      { key: "ISO 19115-2:2019", file: "data/iso-19115-2-2019.yaml", data: DOC("ISO 19115-2:2019", "2019", "Imagery"), keys: ["ISO19115-2:2019"] },
    ],
    blobs: {},
  });
  await ingest({
    flavor: "ietf",
    repo: "relaton/relaton-data-ietf",
    final: true,
    // No lastModified: updated_at falls back to indexed_at.
    rows: [
      { key: "RFC 8446", file: "data/RFC8446.yaml", data: DOC("RFC 8446", "2018", "TLS 1.3"), keys: ["RFC8446"] },
    ],
    blobs: {},
  });
  // Pin the ingest times so the fallback and the since filter are
  // deterministic (iso's last_modified must shadow its indexed_at).
  await env.DB.prepare("UPDATE flavors_v2 SET indexed_at = '2026-12-22T00:00:00Z' WHERE flavor = 'iso'").run();
  await env.DB.prepare("UPDATE flavors_v2 SET indexed_at = '2026-12-21T00:00:00Z' WHERE flavor = 'ietf'").run();
  await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('index_sha256:iso', 'sha-iso') ON CONFLICT(key) DO UPDATE SET value='sha-iso'",
  ).run();
});

async function updates(query = ""): Promise<UpdatesBody> {
  const res = await SELF.fetch(`http://localhost/v3/updates${query}`);
  expect(res.status).toBe(200);
  return res.json<UpdatesBody>();
}

describe("GET /v3/updates", () => {
  it("reports each record set's last update, falling back to indexed_at while last_modified is null", async () => {
    const res = await SELF.fetch("http://localhost/v3/updates");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = await res.json<UpdatesBody>();
    expect(new Date(body.generated_at).toISOString()).toBe(body.generated_at);
    expect(body.flavors).toEqual([
      {
        flavor: "ietf",
        repo: "relaton/relaton-data-ietf",
        doc_count: 1,
        updated_at: "2026-12-21T00:00:00Z",
        indexed_at: "2026-12-21T00:00:00Z",
        index_sha256: null,
        ingest: true,
      },
      {
        flavor: "iso",
        repo: "relaton/relaton-data-iso",
        doc_count: 2,
        updated_at: "2026-12-20",
        indexed_at: "2026-12-22T00:00:00Z",
        index_sha256: "sha-iso",
        ingest: true,
      },
    ]);
  });

  it("filters with since=YYYY-MM-DD at the UTC day start (on/after)", async () => {
    expect((await updates("?since=2026-12-21")).flavors.map((f) => f.flavor)).toEqual(["ietf"]);
    // A bare date is inclusive of that day itself: iso's 2026-12-20 matches.
    expect((await updates("?since=2026-12-20")).flavors.map((f) => f.flavor)).toEqual(["ietf", "iso"]);
    expect((await updates("?since=2026-12-22")).flavors).toEqual([]);
  });

  it("accepts a full ISO timestamp as since", async () => {
    // Exactly on the bound counts (on/after).
    expect((await updates("?since=2026-12-21T00:00:00Z")).flavors.map((f) => f.flavor)).toEqual(["ietf"]);
    // After ietf's instant: nothing remains.
    expect((await updates("?since=2026-12-21T00:00:01Z")).flavors).toEqual([]);
    // iso's date-only update reads as 2026-12-20T00:00:00Z.
    expect((await updates("?since=2026-12-20T00:00:00Z")).flavors.map((f) => f.flavor)).toEqual(["ietf", "iso"]);
    expect((await updates("?since=2026-12-20T23:00:00Z")).flavors.map((f) => f.flavor)).toEqual(["ietf"]);
    // An offset timestamp reads at its own instant: 01:00+02:00 = 23:00Z.
    expect((await updates(`?since=${encodeURIComponent("2026-12-21T01:00:00+02:00")}`)).flavors.map((f) => f.flavor))
      .toEqual(["ietf"]);
  });

  it("answers 400 problem+json for an invalid since", async () => {
    for (const value of ["", "yesterday", "2026-13-01", "2026-02-30", "2026-12-23T25:00:00Z", "2026-12-23T00:00:00"]) {
      const res = await SELF.fetch(`http://localhost/v3/updates?since=${encodeURIComponent(value)}`);
      expect(res.status, JSON.stringify(value)).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      const body = await res.json<{ title: string; status: number }>();
      expect(body.status).toBe(400);
      expect(body.title).toBe("Bad Request");
    }
  });

  it("serves a strong ETag with 304 on If-None-Match", async () => {
    const first = await SELF.fetch("http://localhost/v3/updates");
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    await first.text();

    // generated_at is the answer's clock, not the data: the tag must not
    // churn between two reads.
    const second = await SELF.fetch("http://localhost/v3/updates");
    expect(second.headers.get("ETag")).toBe(etag);
    await second.text();

    const cached = await SELF.fetch("http://localhost/v3/updates", { headers: { "If-None-Match": etag! } });
    expect(cached.status).toBe(304);
    expect(cached.headers.get("ETag")).toBe(etag);
    expect(cached.headers.get("cache-control")).toBe("public, max-age=60");
    expect(await cached.text()).toBe("");

    const weak = await SELF.fetch("http://localhost/v3/updates", { headers: { "If-None-Match": `W/${etag}` } });
    expect(weak.status).toBe(304);
  });

  it("gives a filtered answer its own ETag", async () => {
    const all = await SELF.fetch("http://localhost/v3/updates");
    const allEtag = all.headers.get("ETag");
    await all.text();
    const filtered = await SELF.fetch("http://localhost/v3/updates?since=2026-12-21");
    const filteredEtag = filtered.headers.get("ETag");
    expect(filteredEtag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(filteredEtag).not.toBe(allEtag);
    await filtered.text();
  });

  it("is listed in the OpenAPI document", async () => {
    const res = await SELF.fetch("http://localhost/openapi.json");
    const doc = await res.json<{ paths: Record<string, { get?: { parameters?: { name: string }[] } }> }>();
    expect(doc.paths["/v3/updates"]).toBeDefined();
    expect((doc.paths["/v3/updates"]?.get?.parameters ?? []).map((p) => p.name)).toContain("since");
  });

  it("marks a flavor the fleet no longer ingests as ingest: false, and clears the mark when it returns", async () => {
    // The sweep's ingest:<flavor> marker (relaton-api-js#311): a superseded
    // dataset such as ids has a frozen indexed_at by decision, not by a
    // missed wave, and both flavor surfaces say so.
    const mark = (value: string) => env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('ingest:ietf', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).bind(value).run();

    await mark("false");
    expect((await updates()).flavors).toMatchObject([
      { flavor: "ietf", ingest: false },
      { flavor: "iso", ingest: true },
    ]);
    const flavors = await (await SELF.fetch("http://localhost/v3/flavors")).json<{ flavors: { flavor: string; ingest: boolean }[] }>();
    expect(Object.fromEntries(flavors.flavors.map((f) => [f.flavor, f.ingest]))).toEqual({ ietf: false, iso: true });

    await mark("true");
    expect((await updates()).flavors).toMatchObject([
      { flavor: "ietf", ingest: true },
      { flavor: "iso", ingest: true },
    ]);
    await env.DB.prepare("DELETE FROM meta WHERE key = 'ingest:ietf'").run();
  });
});

describe("site last-updated dates", () => {
  it("shows the updated date on /collections, falling back like the endpoint", async () => {
    const res = await SELF.fetch("http://localhost/collections", { headers: { Accept: "text/html" } });
    expect(res.status).toBe(200);
    const html = await res.text();
    // iso: last_modified 2026-12-20 (its 2026-12-22 indexed_at stays hidden);
    // ietf: last_modified is null -> falls back to indexed_at 2026-12-21.
    expect(html).toContain("2026-12-20");
    expect(html).toContain("2026-12-21");
    expect(html).not.toContain("2026-12-22");
  });

  it("shows each flavor chip's last-updated date on the home page", async () => {
    const res = await SELF.fetch("http://localhost/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('title="Last updated 2026-12-20"');
    expect(html).toContain('title="Last updated 2026-12-21"');
    expect(html).toContain('<span class="chip-updated">2026-12-20</span>');
    expect(html).toContain('<span class="chip-updated">2026-12-21</span>');
    expect(html).toContain('href="/v3/updates"');
  });
});
