import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env, createExecutionContext } from "cloudflare:test";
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
import { createApp } from "../src/app";
import { clientAcceptEncoding, wantsGzip } from "../src/lib/representation_encoding";

// relaton-api-js#409: the non-JSON document representations are gzipped by
// the worker (relaton-api-js#385) and cached in the edge cache. A gzip-
// accepting client must get exactly one gzip layer with Content-Encoding:
// gzip; an identity client must get the plain body with no Content-Encoding;
// on a cache hit as on a miss. Cloudflare hands the Worker the normalized
// "Accept-Encoding: br, gzip" header for every request and the client's own
// value on request.cf.clientAcceptEncoding, so the decision must read cf.
const KEY = "ISO 30001:2025";
const FILLER = "Representation transport test. ".repeat(80); // > 1 KB compressed threshold

const DOC = {
  doctype: "standard",
  docidentifier: [{ content: KEY, type: "ISO", primary: true }],
  title: [{ content: "Compression of cached representations", type: "main", language: ["en"] }],
  abstract: [{ content: FILLER, type: "abstract", language: ["en"] }],
  date: [{ type: "published", at: "2025-01-01" }],
};

const XML = `<?xml version="1.0" encoding="UTF-8"?>\n<bibdata type="standard"><docidentifier type="ISO" primary="true">${KEY}</docidentifier><note>${FILLER}</note></bibdata>`;

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function gunzipOnce(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function bytesOf(res: Response): Promise<Uint8Array> {
  return res.arrayBuffer().then((b) => new Uint8Array(b));
}

function isGzip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows: [{ key: KEY, file: "data/iso-30001.yaml", data: DOC, keys: ["ISO30001:2025"] }],
      blobs: { "iso/data/iso-30001": XML },
    }),
  }));
});

const URL_OF = `http://localhost/v3/documents/${encodeURIComponent(KEY)}`;
const YAML = "application/yaml";
const RELATON_XML = "application/relaton+xml";

async function fetchRepresentation(accept: string, encoding: string | null): Promise<Response> {
  const headers: Record<string, string> = { Accept: accept };
  if (encoding) headers["Accept-Encoding"] = encoding;
  return SELF.fetch(URL_OF, { headers });
}

/** Request through the app directly: raw worker Response, no transport decoding. */
async function rawRequest(headers: Record<string, string>, cf?: Record<string, unknown>): Promise<Response> {
  const req = new Request(URL_OF, { headers });
  if (cf) Object.defineProperty(req, "cf", { value: cf, configurable: true });
  const app = createApp({});
  const ctx = createExecutionContext();
  return app.request(req, undefined, env as never, ctx as never);
}

describe("document representation compression on the edge cache (relaton-api-js#409)", () => {
  it("a gzip client gets a gzip representation with Content-Encoding: gzip on a miss", async () => {
    const res = await fetchRepresentation(YAML, "gzip");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("x-relaton-cache")).toBe("miss");
    // The test transport hands the body over decoded when the response
    // declares Content-Encoding: gzip; the worker's raw body is checked in
    // the raw-request tests below.
    const body = await res.text();
    expect(body).toContain("doctype: standard");
    expect(body).toContain(KEY);
  });

  it("an identity client gets the plain body with no Content-Encoding on a miss", async () => {
    const res = await fetchRepresentation(RELATON_XML, null);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("x-relaton-cache")).toBe("miss");
    const text = await res.text();
    expect(text).toContain(`<docidentifier type="ISO" primary="true">${KEY}</docidentifier>`);
  });

  it("answers the plain body to a client that declines gzip", async () => {
    for (const encoding of ["identity", "gzip;q=0", "br"]) {
      const res = await SELF.fetch(URL_OF, { headers: { Accept: YAML, "Accept-Encoding": encoding } });
      expect(res.status, encoding).toBe(200);
      expect(res.headers.get("content-encoding"), encoding).toBeNull();
      expect(await res.text(), encoding).toContain(KEY);
    }
  });

  it("a cache hit repeats the same encoding answer for both clients", async () => {
    const first = await fetchRepresentation(YAML, "gzip");
    await first.arrayBuffer();
    const hit = await fetchRepresentation(YAML, "gzip");
    expect(hit.headers.get("content-encoding")).toBe("gzip");
    expect(hit.headers.get("x-relaton-cache")).toBe("hit");
    expect(await hit.text()).toContain(KEY);

    const plainHit = await fetchRepresentation(YAML, null);
    expect(plainHit.headers.get("content-encoding")).toBeNull();
    expect(plainHit.headers.get("x-relaton-cache")).toBe("hit");
    expect(await plainHit.text()).toContain(KEY);
  });

  it("builds exactly one gzip layer on the wire for a gzip client, and plain for identity", async () => {
    const gz = await rawRequest({ Accept: YAML, "Accept-Encoding": "gzip" });
    expect(gz.status).toBe(200);
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    const gzBytes = await bytesOf(gz);
    expect(isGzip(gzBytes)).toBe(true);
    const once = await gunzipOnce(gzBytes);
    expect(isGzip(once)).toBe(false);
    const text = new TextDecoder().decode(once);
    expect(text).toContain("doctype: standard");
    expect(text).toContain(KEY);

    const plain = await rawRequest({ Accept: YAML });
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-encoding")).toBeNull();
    const plainBytes = await bytesOf(plain);
    expect(isGzip(plainBytes)).toBe(false);
    expect(new TextDecoder().decode(plainBytes)).toContain(KEY);
  });

  it("decides from request.cf.clientAcceptEncoding when Cloudflare rewrote the header", async () => {
    // Cloudflare hands the Worker "Accept-Encoding: br, gzip" for every
    // request; a client that sent no Accept-Encoding reads as "" on cf.
    const plain = await rawRequest({ Accept: YAML, "Accept-Encoding": "br, gzip" }, { clientAcceptEncoding: "" });
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-encoding")).toBeNull();
    const plainBytes = await bytesOf(plain);
    expect(isGzip(plainBytes)).toBe(false);
    expect(new TextDecoder().decode(plainBytes)).toContain(KEY);

    const declined = await rawRequest({ Accept: YAML, "Accept-Encoding": "br, gzip" }, { clientAcceptEncoding: "identity" });
    expect(declined.headers.get("content-encoding")).toBeNull();
    expect(isGzip(await bytesOf(declined))).toBe(false);

    const gz = await rawRequest({ Accept: YAML, "Accept-Encoding": "br, gzip" }, { clientAcceptEncoding: "gzip, deflate" });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    const gzBytes = await bytesOf(gz);
    expect(isGzip(gzBytes)).toBe(true);
    expect(isGzip(await gunzipOnce(gzBytes))).toBe(false);
  });
});

describe("representation encoding decision (relaton-api-js#409)", () => {
  it("follows the client's own Accept-Encoding, not Cloudflare's rewritten header", () => {
    expect(wantsGzip("", "br, gzip")).toBe(false);
    expect(wantsGzip("identity", "br, gzip")).toBe(false);
    expect(wantsGzip("gzip;q=0", "br, gzip")).toBe(false);
    expect(wantsGzip("deflate", "br, gzip")).toBe(false);
    expect(wantsGzip("gzip, deflate", "br, gzip")).toBe(true);
    expect(wantsGzip("br, gzip", "br, gzip")).toBe(true);
  });

  it("falls back to the header when the runtime reports no client value", () => {
    expect(wantsGzip(undefined, "gzip")).toBe(true);
    expect(wantsGzip(undefined, "identity")).toBe(false);
    expect(wantsGzip(undefined, undefined)).toBe(false);
  });

  it("reads request.cf.clientAcceptEncoding before the rewritten header", () => {
    const rewritten = { raw: { cf: { clientAcceptEncoding: "" } }, header: () => "br, gzip" };
    expect(clientAcceptEncoding(rewritten)).toBe("");
    const gzipClient = { raw: { cf: { clientAcceptEncoding: "gzip" } }, header: () => "br, gzip" };
    expect(clientAcceptEncoding(gzipClient)).toBe("gzip");
    const local = { raw: {}, header: () => "gzip" };
    expect(clientAcceptEncoding(local)).toBe("gzip");
    // A runtime without Cloudflare's header rewrite defaults cf to "" while
    // the header carries the client's value: the header still decides.
    const localDefault = { raw: { cf: { clientAcceptEncoding: "" } }, header: () => "gzip" };
    expect(clientAcceptEncoding(localDefault)).toBe("gzip");
    const localNone = { raw: { cf: { clientAcceptEncoding: "" } }, header: () => undefined };
    expect(clientAcceptEncoding(localNone)).toBe("");
  });
});
