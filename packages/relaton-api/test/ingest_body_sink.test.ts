import { describe, expect, it } from "vitest";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import { digestHex, docBodyKey, docBodyOf, parseDocBody } from "../src/lib/doc_bodies";
import { buildIngestStatements, type IngestChunkLike } from "../src/lib/ingest_sql";
import { cloudflareBodySink, r2ObjectUrl, R2_BUCKET, workerBodySink } from "../src/lib/r2_body_sink";
import { digestOf } from "../src/lib/store_protocol";

// The CLI's --dump-sql path (relaton-api-js#335) stores each body in R2
// through the Cloudflare API under the digest content address the worker's
// docBodyOf/parseDocBody read back (lib/doc_bodies). The mocked API records
// the request; the bucket is the set of objects it wrote.

const typedLaneKeys = async (docid: string) => laneKeysFrom(docid, {});

const DOC = {
  id: "ISO90012015",
  type: "standard",
  title: [{ content: "Quality management systems — Requirements", type: "main", language: ["en"] }],
  docidentifier: [{ content: "ISO 9001:2015", type: "ISO", primary: true }],
  date: [{ type: "published", at: "2015-09-22" }],
  edition: { content: "5" },
};

function chunk(data: Record<string, unknown> = DOC): IngestChunkLike {
  return {
    flavor: "iso",
    repo: "relaton/relaton-data-iso",
    rows: [{ key: "ISO 9001:2015", file: "data/iso-9001-2015.yaml", data, keys: ["ISO9001:2015"] }],
    blobs: {},
    final: true,
  };
}

interface ApiCall {
  url: string;
  method: string;
  auth: string | null;
  body: string;
}

/** A stand-in Cloudflare R2 object API: records the PUT and stores the bytes. */
function fakeR2(): { fetchImpl: typeof fetch; calls: ApiCall[]; objects: Map<string, string> } {
  const calls: ApiCall[] = [];
  const objects = new Map<string, string>();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = String(init?.body ?? "");
    calls.push({ url, method: init?.method ?? "GET", auth: headers.Authorization ?? null, body });
    const match = /\/r2\/buckets\/([^/]+)\/objects\/(.+)$/.exec(new URL(url).pathname);
    if (!match) return new Response("not an object URL", { status: 400 });
    objects.set(decodeURIComponent(match[2]!), body);
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls, objects };
}

/** The bucket the worker's docBodyOf reads: get() answers the stored text. */
function bucketOf(objects: Map<string, string>): R2Bucket {
  return {
    get: async (key: string) => {
      const text = objects.get(key);
      return text === undefined ? null : { text: async () => text };
    },
  } as unknown as R2Bucket;
}

describe("the CLI's R2 body sink (relaton-api-js#335)", () => {
  it("PUTs the body at docs/<hex[0:2]>/<hex>.json, the object docBodyOf reads back", async () => {
    const { fetchImpl, calls, objects } = fakeR2();
    const sink = cloudflareBodySink({ accountId: "acct-123", token: "tok", fetchImpl, retryDelaysMs: [] });
    const stmts = await buildIngestStatements(chunk(), "2026-12-28T00:00:00Z", typedLaneKeys, sink);

    const digest = await digestOf(DOC);
    const hex = digestHex(digest)!;
    expect(hex).toMatch(/^[0-9a-f]{64}$/);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.auth).toBe("Bearer tok");
    expect(calls[0]!.url).toBe(r2ObjectUrl("acct-123", R2_BUCKET, docBodyKey(hex)));
    expect(calls[0]!.url).toContain(`/accounts/acct-123/r2/buckets/relaton-api-data/objects/docs/${hex.slice(0, 2)}/${hex}.json`);
    expect(calls[0]!.body).toBe(JSON.stringify(DOC));

    // The SQL row stores the empty marker with the digest set — not the body.
    const upsert = stmts.find((s) => s.sql.includes("INSERT INTO documents_v2"))!;
    expect(upsert.binds[3]).toBe("");
    expect(upsert.binds[4]).toBe(digest);

    // The unchanged read path resolves the row's body from the object.
    const bucket = bucketOf(objects);
    const text = await docBodyOf(bucket, { data: "", digest });
    expect(text).toBe(JSON.stringify(DOC));
    expect(parseDocBody(text)).toEqual(DOC);
  });

  it("skips a digest it cannot address: the row keeps its inline body", async () => {
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls++;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const sink = cloudflareBodySink({ accountId: "acct", token: "tok", fetchImpl, retryDelaysMs: [] });
    await sink.put("not-a-digest", "{}");
    await sink.put(`sha256:${"0".repeat(63)}`, "{}");
    expect(calls).toBe(0);
  });

  it("retries a throttled PUT (429) and succeeds", async () => {
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls++;
      return new Response("throttled", { status: calls < 3 ? 429 : 200 });
    }) as typeof fetch;
    const sink = cloudflareBodySink({ accountId: "acct", token: "tok", fetchImpl, retryDelaysMs: [0, 0] });
    await sink.put(await digestOf({ a: 1 }), '{"a":1}');
    expect(calls).toBe(3);
  });

  it("fails the dump when a PUT still fails after its retries", async () => {
    const fetchImpl = (async (): Promise<Response> => new Response("nope", { status: 500 })) as typeof fetch;
    const sink = cloudflareBodySink({ accountId: "acct", token: "tok", fetchImpl, retryDelaysMs: [0] });
    await expect(sink.put(await digestOf({ a: 1 }), '{"a":1}')).rejects.toThrow(/R2 put/);
  });
});

describe("the worker-route body sink (relaton-api-js#335)", () => {
  /** A stand-in worker: POST /admin/doc-bodies stores the body in the bucket map. */
  function fakeWorker(): { fetchImpl: typeof fetch; calls: ApiCall[]; objects: Map<string, string> } {
    const calls: ApiCall[] = [];
    const objects = new Map<string, string>();
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = String(init?.body ?? "");
      calls.push({ url, method: init?.method ?? "GET", auth: headers.Authorization ?? null, body });
      if (!url.endsWith("/admin/doc-bodies")) return new Response("not found", { status: 404 });
      const item = JSON.parse(body) as { digest: string; data: string };
      const hex = digestHex(item.digest)!;
      objects.set(docBodyKey(hex), item.data);
      return new Response(JSON.stringify({ ok: true, stored: 1 }), { status: 200 });
    }) as typeof fetch;
    return { fetchImpl, calls, objects };
  }

  it("POSTs the body to the worker, which stores the digest-addressed object", async () => {
    const { fetchImpl, calls, objects } = fakeWorker();
    const sink = workerBodySink({ base: "https://api.relaton.org/", token: "adm", fetchImpl, retryDelaysMs: [] });
    const stmts = await buildIngestStatements(chunk(), "2026-12-28T00:00:00Z", typedLaneKeys, sink);

    const digest = await digestOf(DOC);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("https://api.relaton.org/admin/doc-bodies");
    expect(calls[0]!.auth).toBe("Bearer adm");
    expect(JSON.parse(calls[0]!.body)).toEqual({ digest, data: JSON.stringify(DOC) });

    const text = await docBodyOf(bucketOf(objects), { data: "", digest });
    expect(parseDocBody(text)).toEqual(DOC);
    const upsert = stmts.find((s) => s.sql.includes("INSERT INTO documents_v2"))!;
    expect(upsert.binds[3]).toBe("");
    expect(upsert.binds[4]).toBe(digest);
  });

  it("retries a throttled POST (429) and fails after the retry budget", async () => {
    let calls = 0;
    const throttled = (async (): Promise<Response> => {
      calls++;
      return new Response("slow down", { status: calls < 3 ? 429 : 200 });
    }) as typeof fetch;
    const sink = workerBodySink({ base: "https://api.relaton.org", token: "adm", fetchImpl: throttled, retryDelaysMs: [0, 0] });
    await sink.put(await digestOf({ a: 1 }), '{"a":1}');
    expect(calls).toBe(3);

    const failing = (async (): Promise<Response> => new Response("nope", { status: 500 })) as typeof fetch;
    const bad = workerBodySink({ base: "https://api.relaton.org", token: "adm", fetchImpl: failing, retryDelaysMs: [0] });
    await expect(bad.put(await digestOf({ a: 1 }), '{"a":1}')).rejects.toThrow(/worker body put/);
  });

  it("skips a digest it cannot address without a request", async () => {
    let calls = 0;
    const fetchImpl = (async (): Promise<Response> => {
      calls++;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const sink = workerBodySink({ base: "https://api.relaton.org", token: "adm", fetchImpl, retryDelaysMs: [] });
    await sink.put("not-a-digest", "{}");
    expect(calls).toBe(0);
  });

  it("retries a network-level fetch failure on the same budget", async () => {
    let calls = 0;
    const flaky = (async (): Promise<Response> => {
      calls++;
      if (calls < 3) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const sink = workerBodySink({ base: "https://api.relaton.org", token: "adm", fetchImpl: flaky, retryDelaysMs: [0, 0] });
    await sink.put(await digestOf({ a: 1 }), '{"a":1}');
    expect(calls).toBe(3);

    const always = (async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const bad = workerBodySink({ base: "https://api.relaton.org", token: "adm", fetchImpl: always, retryDelaysMs: [0] });
    await expect(bad.put(await digestOf({ a: 1 }), '{"a":1}')).rejects.toThrow(/worker body put failed: fetch failed/);
  });
});
