import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp } from "../src/app";
import type { Env } from "../src/env";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import remoteCacheSql from "../migrations/0023_remote_cache.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { lookupRemoteEntry, remoteBlobKeysOf } from "../src/remote/store";
import { resetUpstreamState } from "../src/remote/upstream";
import { resetRemoteReadState } from "../src/remote/read";
import { canonicalizeRemoteKey } from "../src/remote/keys";
import { ISBN_TTL_POLICY } from "../src/remote/config";
import { REMOTE_BATCH_FETCH_MAX } from "../src/remote/lookup";

// The ISBN remote adapter (relaton-api-js#308): an ISBN key no dataset
// document answers is fetched from OpenLibrary, validated, stored in D1 + R2
// and served from there; the batch endpoint and GraphQL answer remote keys
// through the same cache, with a bounded fetch budget for cold keys.
// Upstream HTTP is stubbed: no test here touches the network.

const ISBN13 = "9780306406157";
const ISBN10 = "0306406152";
const KEY = canonicalizeRemoteKey(`isbn:${ISBN13}`)!;
const DOCUMENT = `/v3/documents/${encodeURIComponent(KEY.key)}`;
const ORIGIN = "https://api.relaton.org";
const BRIEF_URL = `https://openlibrary.org/api/volumes/brief/isbn/${ISBN13}.json`;

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });

const RECORD_URL = `https://openlibrary.org/books/OL7353617M/The_nature_and_origin_of_language`;
const VOLUME = {
  recordURL: RECORD_URL,
  data: {
    title: "The nature and origin of language",
    subtitle: "A study",
    authors: [{ name: "Denis Bouchard", url: "https://openlibrary.org/authors/OL123A" }],
    publishers: [{ name: "Oxford University Press" }],
    publish_places: [{ name: "Oxford" }],
  },
  details: { bib_key: `ISBN:${ISBN13}` },
  publishDates: ["2013"],
};

const openLibraryOk = () => json({ records: { "/books/OL7353617M": VOLUME } });

type Responder = (url: string, attempt: number) => Response | undefined;
const realFetch = globalThis.fetch;
let upstreamCalls: string[] = [];
let responder: Responder = () => undefined;

function stubUpstream() {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!/^https:\/\/openlibrary\.org\//.test(url)) return realFetch(input, init);
    upstreamCalls.push(url);
    const response = responder(url, upstreamCalls.filter((u) => u === url).length);
    if (!response) throw new Error(`no stubbed upstream answer for ${url}`);
    return Promise.resolve(response);
  });
}

const isbn13For = (base12: string): string => {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(base12[i]) * (i % 2 === 0 ? 1 : 3);
  return `${base12}${(10 - (sum % 10)) % 10}`;
};

function envWith(vars: Record<string, string>): Env {
  const props: PropertyDescriptorMap = {};
  for (const [name, value] of Object.entries(vars)) props[name] = { value, enumerable: true };
  return Object.create(env, props) as Env;
}

const ON = { REMOTE_CACHE_NAMESPACES: "doi,isbn" };
const app = createApp({ name: "remote-isbn-test" });

async function get(path: string, init: RequestInit = {}, vars: Record<string, string> = ON) {
  const res = await app.request(`${ORIGIN}${path}`, init, envWith(vars));
  return res;
}

async function batch(queries: string[], vars: Record<string, string> = ON, extra: Record<string, unknown> = {}) {
  const res = await app.request(`${ORIGIN}/v3/documents/batch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ queries, ...extra }),
  }, envWith(vars));
  return { status: res.status, body: await res.json<{ results: Record<string, unknown>[]; summary: Record<string, number> }>() };
}

async function gql(query: string, vars: Record<string, string> = ON) {
  const res = await app.request(`${ORIGIN}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  }, envWith(vars));
  return res.json<{ data?: Record<string, unknown>; errors?: { message: string }[] }>();
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, latencySql, realizationsSql, realizationsDigestSql, storeProtocolSql, remoteCacheSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  stubUpstream();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  upstreamCalls = [];
  responder = (url) => (url.startsWith("https://openlibrary.org/api/volumes/brief/isbn/") ? openLibraryOk() : undefined);
  resetUpstreamState();
  resetRemoteReadState();
  await env.DB.prepare("DELETE FROM remote_cache").run();
  const blobs = await remoteBlobKeysOf(KEY);
  await env.BUCKET.delete([blobs.json, blobs.xml]);
});

describe("a cold GET of an ISBN key", () => {
  it("fetches the OpenLibrary record once and serves the Relaton item", async () => {
    const res = await get(DOCUMENT);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(res.headers.get("X-Relaton-Remote-Namespace")).toBe("isbn");
    expect(res.headers.get("X-Relaton-Flavor")).toBe("isbn");
    const body = await res.json<Record<string, unknown>>();
    expect(body.docidentifier).toEqual([{ content: ISBN13, type: "ISBN", primary: true }]);
    expect(body.title).toEqual([
      { content: "The nature and origin of language", type: "main" },
      { content: "A study", type: "subtitle" },
    ]);
    expect(body.source).toEqual([{ content: RECORD_URL, type: "src" }]);
    expect(body.contributor).toEqual([
      {
        role: [{ type: "author" }],
        person: {
          name: { completename: { content: "Denis Bouchard" } },
          uri: [{ content: "https://openlibrary.org/authors/OL123A" }],
        },
      },
      { role: [{ type: "publisher" }], organization: { name: [{ content: "Oxford University Press" }] } },
    ]);
    expect(body.date).toEqual([{ type: "published", at: "2013" }]);
    expect(body.place).toEqual([{ city: "Oxford" }]);
    expect(body.ext).toEqual({ flavor: "isbn" });
    expect(body.fetched).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(upstreamCalls).toEqual([BRIEF_URL]);
  });

  it("stores the metadata row and both representations with the ISBN TTL", async () => {
    const res = await get(DOCUMENT);
    const body = await res.text();
    expect(res.status, `${res.status} ${body.slice(0, 200)} calls=${JSON.stringify(upstreamCalls)}`).toBe(200);
    const entry = await lookupRemoteEntry(env.DB, KEY);
    expect(entry).toMatchObject({ namespace: "isbn", key: KEY.key, status: "ok", flavor: "isbn", sourceUrl: RECORD_URL, reason: null });
    const fetchedAt = Date.parse(entry!.fetchedAt);
    expect(Date.parse(entry!.validUntil) - fetchedAt).toBe(ISBN_TTL_POLICY.positiveMs);
    const blobs = await remoteBlobKeysOf(KEY);
    const xml = await env.BUCKET.get(blobs.xml);
    expect(await xml!.text()).toContain("<bibdata");
  });

  it("serves the second request from the cache and one entry answers every ISBN spelling", async () => {
    const first = await get(DOCUMENT);
    expect(first.status, `calls=${JSON.stringify(upstreamCalls)}`).toBe(200);
    await first.text();
    for (const form of [`isbn:${ISBN13}`, `ISBN ${ISBN13}`, `ISBN 0-306-40615-2`, ISBN10, `urn:isbn:${ISBN13}`]) {
      const res = await get(`/v3/documents/${encodeURIComponent(form)}`);
      expect(res.status, `${form} calls=${JSON.stringify(upstreamCalls)}`).toBe(200);
      expect(res.headers.get("X-Relaton-Cache"), form).toBe("hit");
      await res.text();
    }
    expect(upstreamCalls).toEqual([BRIEF_URL]);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM remote_cache").first<{ n: number }>();
    expect(row).toEqual({ n: 1 });
  });

  it("caches a source-confirmed miss as a negative entry", async () => {
    responder = () => json({ records: {} });
    const first = await get(DOCUMENT);
    expect(first.status).toBe(404);
    expect(first.headers.get("X-Relaton-Cache")).toBe("negative");
    expect(upstreamCalls).toHaveLength(1);
    const second = await get(DOCUMENT);
    expect(second.status).toBe(404);
    expect(upstreamCalls).toHaveLength(1);
  });

  it("rejects a record naming another ISBN and stores nothing", async () => {
    responder = () => json({
      records: { "/books/OL1M": { ...VOLUME, details: { bib_key: "ISBN:9780199681624" } } },
    });
    const res = await get(DOCUMENT);
    expect(res.status).toBe(503);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM remote_cache").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("does not fetch an ISBN whose check digit fails", async () => {
    const res = await get(`/v3/documents/${encodeURIComponent("isbn:9780306406158")}`);
    expect(res.status).toBe(404);
    expect(upstreamCalls).toEqual([]);
  });
});

describe("POST /v3/documents/batch answers remote-cache keys", () => {
  it("resolves ISBN spellings from the remote cache with matched_by remote", async () => {
    const { status, body } = await batch([`isbn:${ISBN13}`, `ISBN 0-306-40615-2`, "NOPE 1"]);
    expect(status).toBe(200);
    expect(body.summary).toEqual({ total: 3, found: 2, not_found: 1, deferred: 0, errors: 0 });
    expect(body.results.map((r) => [r.query, r.status, r.key, r.flavor, r.matched_by])).toEqual([
      [`isbn:${ISBN13}`, "found", KEY.key, "isbn", "remote"],
      ["ISBN 0-306-40615-2", "found", KEY.key, "isbn", "remote"],
      ["NOPE 1", "not_found", undefined, undefined, undefined],
    ]);
    expect((body.results[0]!.record as { title: { content: string }[] }).title[0]!.content).toBe("The nature and origin of language");
    expect(upstreamCalls).toEqual([BRIEF_URL]);

    const yaml = await batch([`isbn:${ISBN13}`], ON, { format: "yaml" });
    expect(String(yaml.body.results[0]!.content)).toContain("docidentifier:");
  });

  it("fetches only the first cold remote keys within the budget; a cached key never spends it", async () => {
    const unique = Array.from({ length: REMOTE_BATCH_FETCH_MAX + 2 }, (_, i) => isbn13For(`97803064061${i}`));
    expect(unique.length).toBeGreaterThan(REMOTE_BATCH_FETCH_MAX);
    responder = (url) => {
      const isbn = /isbn\/(\d{13})\.json$/.exec(url)?.[1];
      return json({ records: { "/books/OL1M": { ...VOLUME, details: { bib_key: `ISBN:${isbn}` } } } });
    };
    const queries = unique.map((isbn) => `isbn:${isbn}`);
    const first = await batch(queries);
    const foundFirst = first.body.results.filter((r) => r.status === "found").length;
    expect(foundFirst).toBe(REMOTE_BATCH_FETCH_MAX);
    expect(upstreamCalls).toHaveLength(REMOTE_BATCH_FETCH_MAX);
    // The cold keys past the budget are deferred, not misses (relaton-api-js#407).
    expect(first.body.results.slice(REMOTE_BATCH_FETCH_MAX)).toEqual(
      unique.slice(REMOTE_BATCH_FETCH_MAX).map((isbn) => ({
        query: `isbn:${isbn}`,
        status: "deferred",
        reason: "remote_fetch_budget",
        retryable: true,
      })),
    );
    expect(first.body.summary).toEqual({
      total: unique.length, found: REMOTE_BATCH_FETCH_MAX, not_found: 0,
      deferred: unique.length - REMOTE_BATCH_FETCH_MAX, errors: 0,
    });

    // The same request again: the cached keys answer without an upstream call
    // and the budget now reaches the remaining cold keys.
    upstreamCalls = [];
    const second = await batch(queries);
    expect(second.body.results.every((r) => r.status === "found")).toBe(true);
    expect(upstreamCalls).toHaveLength(unique.length - REMOTE_BATCH_FETCH_MAX);
    expect(second.body.summary).toEqual({ total: unique.length, found: unique.length, not_found: 0, deferred: 0, errors: 0 });
  });

  it("marks only the cold keys past the budget deferred; a stored negative stays not_found (relaton-api-js#407)", async () => {
    // Twelve cold ISBNs: 8 fetched, 4 deferred; retrying answers the next 4.
    const twelve = Array.from({ length: REMOTE_BATCH_FETCH_MAX + 4 }, (_, i) => isbn13For(`9780306406${String(i).padStart(2, "0")}`));
    responder = (url) => {
      const isbn = /isbn\/(\d{13})\.json$/.exec(url)?.[1];
      return json({ records: { "/books/OL1M": { ...VOLUME, details: { bib_key: `ISBN:${isbn}` } } } });
    };
    const queries = twelve.map((isbn) => `isbn:${isbn}`);
    const first = await batch(queries);
    expect(first.body.results.slice(0, 8).map((r) => r.status)).toEqual(Array(8).fill("found"));
    expect(first.body.results.slice(8).map((r) => r.status)).toEqual(Array(4).fill("deferred"));
    expect(first.body.summary).toEqual({ total: 12, found: 8, not_found: 0, deferred: 4, errors: 0 });
    expect(upstreamCalls).toHaveLength(8);

    upstreamCalls = [];
    const retry = await batch(queries);
    expect(retry.body.results.map((r) => r.status)).toEqual(Array(12).fill("found"));
    expect(retry.body.summary).toEqual({ total: 12, found: 12, not_found: 0, deferred: 0, errors: 0 });
    // The retry fetched only the four deferred keys: the first eight were stored.
    expect(upstreamCalls).toHaveLength(4);

    // A source-confirmed negative entry is a checked answer, not a cold key:
    // it stays not_found even when it sorts past the budget.
    await env.DB.prepare("DELETE FROM remote_cache").run();
    const negative = isbn13For("978030640699");
    responder = (url) => (url.includes(`/isbn/${negative}.json`) ? json({ records: {} }) : json({}));
    const seed = await batch([`isbn:${negative}`]);
    expect(seed.body.results[0]).toEqual({ query: `isbn:${negative}`, status: "not_found" });
    upstreamCalls = [];
    responder = (url) => {
      const isbn = /isbn\/(\d{13})\.json$/.exec(url)?.[1];
      return json({ records: { "/books/OL1M": { ...VOLUME, details: { bib_key: `ISBN:${isbn}` } } } });
    };
    const cold = Array.from({ length: 8 }, (_, i) => isbn13For(`9780306406${String(i + 20).padStart(2, "0")}`));
    const mixed = await batch([...cold.map((isbn) => `isbn:${isbn}`), `isbn:${negative}`]);
    expect(mixed.body.results.slice(0, 8).map((r) => r.status)).toEqual(Array(8).fill("found"));
    expect(mixed.body.results[8]).toEqual({ query: `isbn:${negative}`, status: "not_found" });
    expect(mixed.body.summary).toEqual({ total: 9, found: 8, not_found: 1, deferred: 0, errors: 0 });
    expect(upstreamCalls).toHaveLength(8);
  });

  it("answers a remote key only when its namespace is allowlisted", async () => {
    const { body } = await batch([`isbn:${ISBN13}`], { REMOTE_CACHE_NAMESPACES: "doi" });
    expect(body.results[0]).toEqual({ query: `isbn:${ISBN13}`, status: "not_found" });
    expect(upstreamCalls).toEqual([]);
  });

  it("classifies an upstream that cannot answer as deferred, never not_found (relaton-api-js#359)", async () => {
    const failing = isbn13For("978030640688");
    const confirmed = isbn13For("978030640677");
    const rejected = isbn13For("978030640666");
    responder = (url) => {
      if (url.includes(`/isbn/${failing}.json`)) {
        // A 5xx with a Retry-After past the retry cap: one call, then the
        // failure surfaces as upstream-unavailable.
        return new Response("upstream exploded", { status: 500, headers: { "Retry-After": "5" } });
      }
      if (url.includes(`/isbn/${confirmed}.json`)) return json({ records: {} });
      if (url.includes(`/isbn/${rejected}.json`)) {
        return json({ records: { "/books/OL1M": { ...VOLUME, details: { bib_key: "ISBN:9780199681624" } } } });
      }
      return openLibraryOk();
    };
    const { body } = await batch([`isbn:${failing}`, `isbn:${confirmed}`, `isbn:${rejected}`]);
    // The upstream could not answer the failing key and rejected the rejected
    // key's payload: neither was checked, so neither is a checked miss.
    expect(body.results[0]).toEqual({
      query: `isbn:${failing}`, status: "deferred", reason: "remote_upstream_unavailable", retryable: true,
    });
    expect(body.results[1]).toEqual({ query: `isbn:${confirmed}`, status: "not_found" });
    expect(body.results[2]).toEqual({
      query: `isbn:${rejected}`, status: "deferred", reason: "remote_upstream_unavailable", retryable: true,
    });
    expect(body.summary).toEqual({ total: 3, found: 0, not_found: 1, deferred: 2, errors: 0 });
    // Only the source-confirmed miss was stored (as a negative entry).
    const stored = await env.DB.prepare("SELECT key, status FROM remote_cache ORDER BY key").all<{ key: string; status: string }>();
    expect(stored.results).toEqual([{ key: `isbn:${confirmed}`, status: "not_found" }]);

    // Once the upstream answers, the retry fetches the previously unavailable
    // keys without any stored entry.
    upstreamCalls = [];
    responder = (url) => {
      const isbn = /isbn\/(\d{13})\.json$/.exec(url)?.[1];
      return json({ records: { "/books/OL1M": { ...VOLUME, details: { bib_key: `ISBN:${isbn}` } } } });
    };
    const retry = await batch([`isbn:${failing}`, `isbn:${rejected}`]);
    expect(retry.body.results.map((r) => r.status)).toEqual(["found", "found"]);
    expect(retry.body.summary).toEqual({ total: 2, found: 2, not_found: 0, deferred: 0, errors: 0 });
  });
});

describe("GraphQL answers remote-cache keys", () => {
  it("resolves an ISBN key in document(key) and documentsByKeys", async () => {
    const single = await gql(`{ document(key: "isbn:9780306406157") { key flavor docidentifier { content } title { content } ext { flavor } } }`);
    expect(single.errors).toBeUndefined();
    const doc = single.data!.document as Record<string, unknown>;
    expect(doc.key).toBe(KEY.key);
    expect(doc.flavor).toBe("isbn");
    expect(doc.docidentifier).toEqual([{ content: ISBN13 }]);
    expect(doc.title).toEqual([{ content: "The nature and origin of language" }, { content: "A study" }]);
    expect(doc.ext).toEqual({ flavor: "isbn" });
    expect(upstreamCalls).toEqual([BRIEF_URL]);

    const many = await gql(`{ documentsByKeys(keys: ["ISBN 0-306-40615-2", "NOPE 1"]) { key flavor } }`);
    expect(many.errors).toBeUndefined();
    expect(many.data!.documentsByKeys).toEqual([{ key: KEY.key, flavor: "isbn" }, null]);
    expect(upstreamCalls).toEqual([BRIEF_URL]); // the second lookup answered from cache
  });

  it("answers null for an ISBN key when its namespace is not allowlisted", async () => {
    const off = await gql(`{ document(key: "isbn:9780306406157") { key } }`, { REMOTE_CACHE_NAMESPACES: "doi" });
    expect(off.data!.document).toBeNull();
    expect(upstreamCalls).toEqual([]);
  });

  it("classifies an upstream that cannot answer as deferred in documentsByKeysStatus, not not_found (relaton-api-js#359)", async () => {
    const failing = isbn13For("978030640644");
    const confirmed = isbn13For("978030640633");
    responder = (url) => {
      if (url.includes(`/isbn/${failing}.json`)) {
        return new Response("upstream exploded", { status: 500, headers: { "Retry-After": "5" } });
      }
      return json({ records: {} });
    };
    const res = await gql(`{ documentsByKeysStatus(keys: ["isbn:${failing}", "isbn:${confirmed}"]) { key status deferred retryable reason item { key } } }`);
    expect(res.errors).toBeUndefined();
    expect(res.data!.documentsByKeysStatus).toEqual([
      { key: `isbn:${failing}`, status: "deferred", deferred: true, retryable: true, reason: "remote_upstream_unavailable", item: null },
      { key: `isbn:${confirmed}`, status: "not_found", deferred: false, retryable: false, reason: null, item: null },
    ]);
    // documentsByKeys keeps its list-of-items shape: null for both an
    // unavailable key and a checked miss.
    const many = await gql(`{ documentsByKeys(keys: ["isbn:${failing}", "isbn:${confirmed}"]) { key } }`);
    expect(many.data!.documentsByKeys).toEqual([null, null]);
  });
});


describe("GraphQL documentsByKeysStatus marks deferred remote keys (relaton-api-js#407)", () => {
  it("answers 8 cold ISBNs and marks the rest deferred; a retry answers them", async () => {
    const unique = Array.from({ length: REMOTE_BATCH_FETCH_MAX + 2 }, (_, i) => isbn13For(`97803064063${i}`));
    responder = (url) => {
      const isbn = /isbn\/(\d{13})\.json$/.exec(url)?.[1];
      return json({ records: { "/books/OL1M": { ...VOLUME, details: { bib_key: `ISBN:${isbn}` } } } });
    };
    const keys = [...unique.map((isbn) => `isbn:${isbn}`), "NOPE 1"];
    const query = `query($keys: [ID!]!) {
      documentsByKeysStatus(keys: $keys) { key status deferred retryable reason item { key flavor } }
      documentsByKeys(keys: $keys) { key }
    }`;
    const res = await app.request(`${ORIGIN}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { keys } }),
    }, envWith(ON));
    const body = await res.json<{ data?: Record<string, any>; errors?: unknown }>();
    expect(body.errors).toBeUndefined();
    const statuses = body.data!.documentsByKeysStatus as Record<string, unknown>[];
    expect(statuses.slice(0, REMOTE_BATCH_FETCH_MAX).map((s) => [s.status, s.deferred, s.retryable])).toEqual(
      Array(REMOTE_BATCH_FETCH_MAX).fill(["found", false, false]),
    );
    expect(statuses.slice(0, REMOTE_BATCH_FETCH_MAX).map((s) => (s.item as { flavor: string }).flavor)).toEqual(
      Array(REMOTE_BATCH_FETCH_MAX).fill("isbn"),
    );
    expect(statuses.slice(REMOTE_BATCH_FETCH_MAX, REMOTE_BATCH_FETCH_MAX + 2)).toEqual(
      unique.slice(REMOTE_BATCH_FETCH_MAX).map((isbn) => ({
        key: `isbn:${isbn}`,
        status: "deferred",
        deferred: true,
        retryable: true,
        reason: "remote_fetch_budget",
        item: null,
      })),
    );
    expect(statuses[REMOTE_BATCH_FETCH_MAX + 2]).toEqual({
      key: "NOPE 1", status: "not_found", deferred: false, retryable: false, reason: null, item: null,
    });
    // documentsByKeys keeps the list-of-items shape: null for deferred and miss.
    expect((body.data!.documentsByKeys as unknown[]).slice(REMOTE_BATCH_FETCH_MAX).every((x) => x === null)).toBe(true);
    expect(upstreamCalls).toHaveLength(REMOTE_BATCH_FETCH_MAX);

    upstreamCalls = [];
    const retry = await app.request(`${ORIGIN}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: `query($keys: [ID!]!) { documentsByKeysStatus(keys: $keys) { key status deferred } }`, variables: { keys } }),
    }, envWith(ON));
    const retryBody = await retry.json<{ data?: Record<string, any> }>();
    const retried = retryBody.data!.documentsByKeysStatus as Record<string, unknown>[];
    expect(retried.slice(0, REMOTE_BATCH_FETCH_MAX + 2).map((s) => s.status)).toEqual(Array(REMOTE_BATCH_FETCH_MAX + 2).fill("found"));
    expect(retried[REMOTE_BATCH_FETCH_MAX + 2]).toEqual({ key: "NOPE 1", status: "not_found", deferred: false });
    expect(upstreamCalls).toHaveLength(2);
  });

  it("caps documentsByKeysStatus at 100 keys", async () => {
    const keys = Array.from({ length: 101 }, (_, i) => `"NOPE ${i}"`).join(", ");
    const res = await gql(`{ documentsByKeysStatus(keys: [${keys}]) { key } }`, ON);
    expect(res.errors?.[0]?.message).toContain("at most 100 keys");
    expect(res.data ?? null).toBeNull();
  });
});
