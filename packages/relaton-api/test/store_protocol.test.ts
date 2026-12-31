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
import storeJournalSnapshotSql from "../migrations/0021_store_journal_snapshot.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { canonicalJson, digestOf, entityTagOf } from "../src/lib/store_protocol";

// The store protocol serving side (relaton-api-js#160): digests, journal,
// conditional reads/writes, generation.

const DOC = (key: string, year: string, title: string) => ({
  doctype: "standard",
  docidentifier: [{ content: key, type: "ISO", primary: true }],
  title: [{ content: title, type: "main", language: ["en"] }],
  date: [{ type: "published", at: `${year}-01-01` }],
});

const ROW_A = { key: "ISO 19115-1:2014", file: "data/iso-19115-1-2014.yaml", data: DOC("ISO 19115-1:2014", "2014", "Metadata"), keys: ["ISO19115-1:2014"] };
const ROW_B = { key: "ISO 19115-1:2018", file: "data/iso-19115-1-2018.yaml", data: DOC("ISO 19115-1:2018", "2018", "Metadata"), keys: ["ISO19115-1:2018"] };
const ROW_C = { key: "ISO 99999:2999", file: "data/iso-99999.yaml", data: DOC("ISO 99999:2999", "2999", "Ghost"), keys: ["ISO99999:2999"] };

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function ingest(rows: unknown[], extra: Record<string, unknown> = {}) {
  return SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows,
      blobs: {},
      ...extra,
    }),
  }));
}

async function journal(since: number, limit?: number) {
  const url = `http://localhost/v3/store/journal?since=${since}${limit ? `&limit=${limit}` : ""}`;
  const res = await SELF.fetch(url);
  const text = await res.text();
  const lines = text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
  return { res, lines };
}

async function lastSeq(): Promise<number> {
  const res = await SELF.fetch("http://localhost/v3/store/generation");
  return ((await res.json()) as { head_seq: number }).head_seq;
}

async function objectPut(key: string, body: unknown, headers: Record<string, string> = {}, query = "?flavor=iso") {
  return SELF.fetch(
    `http://localhost/v3/store/objects/${encodeURIComponent(key)}${query}`,
    auth({
      method: "PUT",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql, storeJournalSnapshotSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  const res = await ingest([ROW_A, ROW_B, ROW_C]);
  expect(res.status).toBe(200);
});

describe("canonical serialization and digest", () => {
  it("sorts keys at every level and emits compact JSON", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { y: 1, x: 2 }] } }))
      .toBe('{"a":{"c":[3,{"x":2,"y":1}],"d":2},"b":1}');
  });

  it("is independent of hash key order", async () => {
    expect(await digestOf({ b: [2, 3], a: 1 })).toBe(await digestOf({ a: 1, b: [2, 3] }));
    expect(await digestOf({ a: 1 })).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("GET /v3/store/keys", () => {
  it("lists the store's keys with their canonical digests", async () => {
    const res = await SELF.fetch("http://localhost/v3/store/keys");
    expect(res.status).toBe(200);
    const body = await res.json<{ items: { key: string; digest: string }[]; next_cursor: string | null }>();
    expect(body.items.map((i) => i.key)).toEqual([ROW_A.key, ROW_B.key, ROW_C.key]);
    expect(body.items.find((i) => i.key === ROW_A.key)!.digest).toBe(await digestOf(ROW_A.data));
    expect(body.next_cursor).toBeNull();
  });

  it("paginates by key with a Link header", async () => {
    const res = await SELF.fetch("http://localhost/v3/store/keys?limit=2");
    const body = await res.json<{ items: { key: string }[]; next_cursor: string }>();
    expect(body.items).toHaveLength(2);
    expect(body.next_cursor).toBeTruthy();
    expect(res.headers.get("Link")).toContain('rel="next"');
    const next = await SELF.fetch(`http://localhost/v3/store/keys?limit=2&cursor=${body.next_cursor}`);
    const rest = await next.json<{ items: { key: string }[]; next_cursor: string | null }>();
    expect(rest.items.map((i) => i.key)).toEqual([ROW_C.key]);
    expect(rest.next_cursor).toBeNull();
  });

  it("filters by flavor", async () => {
    const res = await SELF.fetch("http://localhost/v3/store/keys?flavor=itu");
    const body = await res.json<{ items: unknown[] }>();
    expect(body.items).toEqual([]);
  });
});

describe("GET/HEAD /v3/store/objects/{key}", () => {
  it("serves the canonical JSON with the digest as ETag", async () => {
    const res = await SELF.fetch(`http://localhost/v3/store/objects/${encodeURIComponent(ROW_A.key)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const text = await res.text();
    expect(text).toBe(canonicalJson(ROW_A.data));
    expect(res.headers.get("ETag")).toBe(entityTagOf(await digestOf(ROW_A.data)));
  });

  it("answers 304 when If-None-Match names the digest", async () => {
    const digest = await digestOf(ROW_A.data);
    const res = await SELF.fetch(`http://localhost/v3/store/objects/${encodeURIComponent(ROW_A.key)}`, {
      headers: { "If-None-Match": entityTagOf(digest) },
    });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe("");
  });

  it("answers HEAD with the ETag and no body", async () => {
    const res = await SELF.fetch(`http://localhost/v3/store/objects/${encodeURIComponent(ROW_A.key)}`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(entityTagOf(await digestOf(ROW_A.data)));
    expect(await res.text()).toBe("");
  });

  it("answers 404 for an unknown key", async () => {
    const res = await SELF.fetch("http://localhost/v3/store/objects/NOPE");
    expect(res.status).toBe(404);
  });
});

describe("GET /v3/store/journal", () => {
  it("starts at the generation marker and carries the seeded puts", async () => {
    const { res, lines } = await journal(0);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    expect(lines[0]).toEqual({ seq: 1, key: null, digest: null, op: "generation", generation: 1 });
    const puts = lines.filter((l: { op: string }) => l.op === "put");
    expect(puts.map((p: { key: string }) => p.key).sort()).toEqual([ROW_A.key, ROW_B.key, ROW_C.key].sort());
    expect(puts.find((p: { key: string }) => p.key === ROW_A.key).digest).toBe(await digestOf(ROW_A.data));
    expect(res.headers.get("X-Relaton-Generation")).toBe("1");
    expect(Number(res.headers.get("X-Relaton-Journal-Head"))).toBe(lines[lines.length - 1].seq);
  });

  it("returns nothing for a since at the head", async () => {
    const head = await lastSeq();
    const { lines } = await journal(head);
    expect(lines).toEqual([]);
  });

  it("pages with limit and a Link header", async () => {
    const res = await SELF.fetch("http://localhost/v3/store/journal?since=0&limit=1");
    const lines = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(res.headers.get("Link")).toContain("since=1");
  });

  it("journals nothing when a re-ingest leaves the canonical digest unchanged", async () => {
    const before = await lastSeq();
    // Same document, different JSON key order: the canonical digest matches.
    const reordered = { date: ROW_A.data.date, title: ROW_A.data.title, docidentifier: ROW_A.data.docidentifier, doctype: "standard" };
    const res = await ingest([{ ...ROW_A, data: reordered }]);
    expect(res.status).toBe(200);
    expect(await lastSeq()).toBe(before);
  });

  it("journals a put when the document changes", async () => {
    const before = await lastSeq();
    const changed = { ...ROW_B, data: DOC("ISO 19115-1:2018", "2018", "Metadata (revised)") };
    const res = await ingest([changed]);
    expect(res.status).toBe(200);
    const { lines } = await journal(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key: ROW_B.key, op: "put", digest: await digestOf(changed.data), generation: 1 });
  });

  it("leaves a tombstone when a reconcile deletes a ghost", async () => {
    // A row the wave never re-stamped: old indexed_at, old digest.
    const ghost = DOC("ISO 77777:1999", "1999", "Ghost");
    await env.DB.prepare(
      "INSERT INTO documents_v2 (key, flavor, file, data, digest, indexed_at) VALUES (?1, 'iso', ?2, ?3, ?4, ?5)",
    ).bind("ISO 77777:1999", "data/ghost.yaml", JSON.stringify(ghost), await digestOf(ghost), "1999-01-01T00:00:00Z").run();
    const before = await lastSeq();
    const res = await SELF.fetch("http://localhost/admin/reconcile-v2/iso", auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Older than the seeded rows, newer than the ghost.
      body: JSON.stringify({ before: "2020-01-01T00:00:00Z" }),
    }));
    expect(res.status).toBe(200);
    const { lines } = await journal(before);
    const deletes = lines.filter((l: { op: string }) => l.op === "delete");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({ key: "ISO 77777:1999", digest: null, op: "delete" });
  });

  it("backfills a NULL digest through /admin/build-store-digests without journaling", async () => {
    const legacy = DOC("ISO 70001:2001", "2001", "Legacy");
    await env.DB.prepare(
      "INSERT INTO documents_v2 (key, flavor, file, data, digest, indexed_at) VALUES (?1, 'iso', ?2, ?3, NULL, ?4)",
    ).bind("ISO 70001:2001", "data/legacy.yaml", JSON.stringify(legacy), "2021-01-01T00:00:00Z").run();
    const before = await lastSeq();

    const res = await SELF.fetch("http://localhost/admin/build-store-digests?limit=1000", auth({ method: "POST" }));
    expect(res.status).toBe(200);
    const body = await res.json<{ scanned: number; updated: number; next_cursor: string | null }>();
    expect(body.updated).toBe(1);
    expect(body.next_cursor).toBeNull();

    const row = await env.DB.prepare("SELECT digest FROM documents_v2 WHERE key = ?1")
      .bind("ISO 70001:2001").first<{ digest: string | null }>();
    expect(row?.digest).toBe(await digestOf(legacy));
    // Migration 0021: a NULL -> digest write is the initial snapshot, not a change.
    expect(await lastSeq()).toBe(before);
  });
});

describe("GET /v3/store/generation and the bump", () => {
  it("reports the generation epoch and journal head", async () => {
    const res = await SELF.fetch("http://localhost/v3/store/generation");
    expect(res.status).toBe(200);
    const body = await res.json<{ generation: number; head_seq: number }>();
    expect(body.generation).toBe(1);
    expect(body.head_seq).toBe(await lastSeq());
  });

  it("bumps the generation with a journal marker; later puts carry it", async () => {
    const res = await SELF.fetch("http://localhost/admin/store-generation/bump", auth({ method: "POST" }));
    expect(res.status).toBe(200);
    const body = await res.json<{ generation: number; seq: number }>();
    expect(body.generation).toBe(2);
    const { lines } = await journal(body.seq - 1);
    expect(lines[0]).toMatchObject({ seq: body.seq, op: "generation", generation: 2, key: null, digest: null });

    const before = await lastSeq();
    const put = await objectPut("ISO 50001:2018", DOC("ISO 50001:2018", "2018", "Energy management"));
    expect(put.status).toBe(201);
    const after = await journal(before);
    expect(after.lines[0]).toMatchObject({ key: "ISO 50001:2018", op: "put", generation: 2 });
  });
});

describe("PUT /v3/store/objects/{key}", () => {
  it("requires the admin token", async () => {
    const res = await SELF.fetch("http://localhost/v3/store/objects/ISO%201", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(DOC("ISO 1", "2020", "X")),
    });
    expect(res.status).toBe(403);
  });

  it("refuses a new key without a flavor, and an unknown flavor", async () => {
    const noFlavor = await objectPut("ISO 60001:2020", DOC("ISO 60001:2020", "2020", "X"), {}, "");
    expect(noFlavor.status).toBe(400);
    const unknown = await objectPut("ISO 60001:2020", DOC("ISO 60001:2020", "2020", "X"), {}, "?flavor=nope");
    expect(unknown.status).toBe(400);
  });

  it("stores a new key with If-None-Match: * and answers 201 with the digest", async () => {
    const doc = DOC("ISO 60002:2020", "2020", "New");
    const res = await objectPut("ISO 60002:2020", doc, { "If-None-Match": "*" });
    expect(res.status).toBe(201);
    const body = await res.json<{ key: string; digest: string; revision: number }>();
    expect(body.digest).toBe(await digestOf(doc));
    expect(res.headers.get("ETag")).toBe(entityTagOf(body.digest));
    const got = await SELF.fetch("http://localhost/v3/store/objects/ISO%2060002:2020");
    expect(await got.text()).toBe(canonicalJson(doc));
  });

  it("refuses If-None-Match: * on an existing key with 412", async () => {
    const res = await objectPut("ISO 60002:2020", DOC("ISO 60002:2020", "2020", "Again"), { "If-None-Match": "*" });
    expect(res.status).toBe(412);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  it("requires If-Match to name the stored digest", async () => {
    const stored = await digestOf(DOC("ISO 60002:2020", "2020", "New"));
    const wrong = await objectPut("ISO 60002:2020", DOC("ISO 60002:2020", "2020", "Next"), { "If-Match": entityTagOf("sha256:00") });
    expect(wrong.status).toBe(412);
    const right = await objectPut("ISO 60002:2020", DOC("ISO 60002:2020", "2020", "Next"), { "If-Match": entityTagOf(stored) });
    expect(right.status).toBe(200);
    const body = await right.json<{ digest: string }>();
    expect(body.digest).toBe(await digestOf(DOC("ISO 60002:2020", "2020", "Next")));
  });
});

describe("DELETE /v3/store/objects/{key}", () => {
  it("requires the admin token and refuses an unknown key", async () => {
    const unauth = await SELF.fetch("http://localhost/v3/store/objects/ISO%2060002:2020", { method: "DELETE" });
    expect(unauth.status).toBe(403);
    const missing = await SELF.fetch("http://localhost/v3/store/objects/NOPE", auth({ method: "DELETE" }));
    expect(missing.status).toBe(404);
  });

  it("refuses a mismatched If-Match and deletes on a match, journaling a tombstone", async () => {
    const key = "ISO 60002:2020";
    const doc = DOC("ISO 60002:2020", "2020", "Next");
    const wrong = await SELF.fetch(`http://localhost/v3/store/objects/${encodeURIComponent(key)}`, auth({
      method: "DELETE",
      headers: { "If-Match": entityTagOf("sha256:00") },
    }));
    expect(wrong.status).toBe(412);

    const before = await lastSeq();
    const ok = await SELF.fetch(`http://localhost/v3/store/objects/${encodeURIComponent(key)}`, auth({
      method: "DELETE",
      headers: { "If-Match": entityTagOf(await digestOf(doc)) },
    }));
    expect(ok.status).toBe(204);
    const gone = await SELF.fetch(`http://localhost/v3/store/objects/${encodeURIComponent(key)}`);
    expect(gone.status).toBe(404);
    const { lines } = await journal(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ key, op: "delete", digest: null });
  });
});
