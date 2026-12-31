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
import { docBodyKey, digestHex } from "../src/lib/doc_bodies";

// Document bodies in R2 (#320): the ingest writes the key row to D1 and the
// body to the BUCKET content-addressed by the row's digest; every read
// resolves the body through the bucket and answers the same bytes and ETag
// as an inline body.

const DOC_2015 = {
  id: "ISO90012015",
  type: "standard",
  title: [{ content: "Quality management systems — Requirements", type: "main", language: ["en"] }],
  docidentifier: [{ content: "ISO 9001:2015", type: "ISO", primary: true }],
  date: [{ type: "published", at: "2015-09-22" }],
  contributor: [{
    role: [{ type: "publisher" }],
    organization: { name: [{ content: "International Organization for Standardization" }], abbreviation: { content: "ISO" } },
  }],
  edition: { content: "5" },
};

// The JSON the document route serves: the stored record plus the derived
// availability/access metadata (relaton-api-js#322). The stored body, the
// R2 object and the store object stay exactly DOC_2015.
const SERVED_2015 = { ...DOC_2015, availability: "preview", access: [] };

const DOC_2008 = {
  type: "standard",
  title: [{ content: "Quality management systems — Requirements", type: "main", language: ["en"] }],
  docidentifier: [{ content: "ISO 9001:2008", type: "ISO", primary: true }],
  date: [{ type: "published", at: "2008-11-13" }],
};

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function r2Keys(): Promise<string[]> {
  const listed = await env.BUCKET.list({ prefix: "docs/" });
  return listed.objects.map((o) => o.key);
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  const res = await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows: [
        { key: "ISO 9001:2015", file: "data/iso-9001-2015.yaml", data: DOC_2015, keys: ["ISO9001:2015"] },
        { key: "ISO 9001:2008", file: "data/iso-9001-2008.yaml", data: DOC_2008, keys: ["ISO9001:2008"] },
      ],
      blobs: {},
    }),
  }));
  expect(res.status).toBe(200);
  await res.text();
}, 120_000);

describe("document bodies in R2 (#320)", () => {
  it("writes the key row to D1 and the body to the bucket under its digest", async () => {
    const row = await env.DB.prepare("SELECT key, flavor, data, digest FROM documents_v2 WHERE key = ?1")
      .bind("ISO 9001:2015")
      .first<{ key: string; flavor: string; data: string; digest: string }>();
    expect(row?.flavor).toBe("iso");
    expect(row?.data).toBe("");
    const hex = digestHex(row?.digest);
    expect(hex).toMatch(/^[0-9a-f]{64}$/);

    const obj = await env.BUCKET.get(docBodyKey(hex!));
    expect(obj).toBeTruthy();
    expect(JSON.parse(await obj!.text())).toEqual(DOC_2015);
    expect(await r2Keys()).toEqual(expect.arrayContaining([docBodyKey(hex!)]));
  });

  it("serves the document from R2 with the same bytes and ETag as the inline shape", async () => {
    const body = await (await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015")).text();
    expect(JSON.parse(body)).toEqual(SERVED_2015);
    const response = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015");
    const etag = response.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    await response.text();

    // Flip the row back to an inline body (and bump indexed_at so the edge
    // cache key moves): the answer is byte-identical.
    await env.DB.prepare("UPDATE documents_v2 SET data = ?1, indexed_at = ?2 WHERE key = ?3")
      .bind(JSON.stringify(DOC_2015), "2026-01-02T00:00:00Z", "ISO 9001:2015").run();
    const invalidated = await SELF.fetch("http://localhost/admin/invalidate-edge/iso", auth({ method: "POST" }));
    expect(invalidated.status).toBe(204);
    const inline = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015");
    expect(inline.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(await inline.text()).toBe(body);
    expect(inline.headers.get("ETag")).toBe(etag);
    await env.DB.prepare("UPDATE documents_v2 SET data = '', indexed_at = ?1 WHERE key = ?2")
      .bind("2026-01-03T00:00:00Z", "ISO 9001:2015").run();
    const invalidatedAgain = await SELF.fetch("http://localhost/admin/invalidate-edge/iso", auth({ method: "POST" }));
    expect(invalidatedAgain.status).toBe(204);
  });

  it("answers the other record readers from R2: YAML, export, timeline, diff, store object", async () => {
    const yaml = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015?format=yaml");
    expect(yaml.status).toBe(200);
    expect(await yaml.text()).toContain("ISO 9001:2015");

    const bib = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015?format=bibtex");
    expect(bib.status).toBe(200);
    expect(await bib.text()).toContain("@misc{ISO90012015,");

    const timeline = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015/timeline");
    expect(timeline.status).toBe(200);
    await timeline.text();

    const diff = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015/diff?against=ISO%209001:2008");
    expect(diff.status).toBe(200);
    const delta = await diff.json<{ changes: { field: string }[] }>();
    expect(delta.changes.map((c) => c.field)).toContain("date.published");

    const stored = await env.DB.prepare("SELECT digest FROM documents_v2 WHERE key = ?1").bind("ISO 9001:2015")
      .first<{ digest: string }>();
    const object = await SELF.fetch("http://localhost/v3/store/objects/ISO%209001:2015");
    expect(object.status).toBe(200);
    expect(object.headers.get("ETag")).toBe(`"${stored!.digest}"`);
    expect(JSON.parse(await object.text())).toEqual(DOC_2015);

    const validate = await SELF.fetch("http://localhost/v3/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ references: ["ISO 9001:2015"] }),
    });
    expect(validate.status).toBe(200);
    const report = await validate.json<{ summary: { ok: number; error: number } }>();
    expect(report.summary.error).toBe(0);
  });

  it("offloads an inline body through the admin route, page by page", async () => {
    // An inline row (the shape the bulk SQL import writes) and the route that
    // moves it: the worker's R2 binding does the puts, one UPDATE clears the page.
    await env.DB.prepare("UPDATE documents_v2 SET data = ?1, indexed_at = ?2 WHERE key = ?3")
      .bind(JSON.stringify(DOC_2015), "2026-03-01T00:00:00Z", "ISO 9001:2015").run();
    const invalidated = await SELF.fetch("http://localhost/admin/invalidate-edge/iso", auth({ method: "POST" }));
    expect(invalidated.status).toBe(204);

    const res = await SELF.fetch("http://localhost/admin/offload-bodies?limit=900", auth({ method: "POST" }));
    expect(res.status).toBe(200);
    const out = await res.json() as { scanned: number; offloaded: number; after: string; next: string | null };
    expect(out.scanned).toBe(1);
    expect(out.offloaded).toBe(1);
    expect(out.next).toBeNull();

    const row = await env.DB.prepare("SELECT data FROM documents_v2 WHERE key = ?1").bind("ISO 9001:2015")
      .first<{ data: string }>();
    expect(row?.data).toBe("");
    const doc = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015");
    expect(JSON.parse(await doc.text())).toEqual(SERVED_2015);

    // A second page finds nothing left to offload.
    const again = await SELF.fetch("http://localhost/admin/offload-bodies?limit=900", auth({ method: "POST" }));
    expect((await again.json() as { scanned: number }).scanned).toBe(0);
  });

  it("bounds a page with before, so disjoint key ranges offload in parallel", async () => {
    await env.DB.prepare("UPDATE documents_v2 SET data = ?1 WHERE key = ?2").bind(JSON.stringify(DOC_2008), "ISO 9001:2008").run();
    await env.DB.prepare("UPDATE documents_v2 SET data = ?1 WHERE key = ?2").bind(JSON.stringify(DOC_2015), "ISO 9001:2015").run();

    const res = await SELF.fetch(
      `http://localhost/admin/offload-bodies?limit=900&before=${encodeURIComponent("ISO 9001:2015")}`,
      auth({ method: "POST" }),
    );
    expect(res.status).toBe(200);
    const out = await res.json() as { scanned: number; offloaded: number; next: string | null };
    expect(out.scanned).toBe(1);
    expect(out.offloaded).toBe(1);
    expect(out.next).toBeNull();

    const rows = await env.DB.prepare("SELECT key, data FROM documents_v2 ORDER BY key").all<{ key: string; data: string }>();
    expect(rows.results).toEqual([
      { key: "ISO 9001:2008", data: "" },
      { key: "ISO 9001:2015", data: JSON.stringify(DOC_2015) },
    ]);

    // The unbounded page takes the rest.
    const rest = await SELF.fetch("http://localhost/admin/offload-bodies?limit=900&after=ISO%209001%3A2008", auth({ method: "POST" }));
    expect((await rest.json() as { offloaded: number }).offloaded).toBe(1);
    const after = await env.DB.prepare("SELECT data FROM documents_v2 WHERE key = ?1").bind("ISO 9001:2015").first<{ data: string }>();
    expect(after?.data).toBe("");
  });

  it("answers 404 when the body object is gone, and serves again when it is back", async () => {
    // Move the edge-cache key so the read reaches the bucket.
    await env.DB.prepare("UPDATE documents_v2 SET indexed_at = ?1 WHERE key = ?2")
      .bind("2026-02-01T00:00:00Z", "ISO 9001:2015").run();
    const invalidated = await SELF.fetch("http://localhost/admin/invalidate-edge/iso", auth({ method: "POST" }));
    expect(invalidated.status).toBe(204);
    const row = await env.DB.prepare("SELECT digest FROM documents_v2 WHERE key = ?1").bind("ISO 9001:2015")
      .first<{ digest: string }>();
    const key = docBodyKey(digestHex(row!.digest)!);
    const obj = await env.BUCKET.get(key);
    const saved = await obj!.text();
    await env.BUCKET.delete(key);

    const missing = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015");
    expect(missing.status).toBe(404);
    await missing.text();

    await env.BUCKET.put(key, saved);
    const restored = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015");
    expect(restored.status).toBe(200);
    expect(JSON.parse(await restored.text())).toEqual(SERVED_2015);
  });
});
