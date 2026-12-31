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
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import remoteCacheSql from "../migrations/0023_remote_cache.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { grammarHashOf, lookupRemoteEntry, REMOTE_MODEL_VERSION, remoteBlobKeysOf, sha256Hex } from "../src/remote/store";
import { resetUpstreamState } from "../src/remote/upstream";
import { resetRemoteReadState } from "../src/remote/read";
import { canonicalizeRemoteKey } from "../src/remote/keys";
import { DOI_TTL_POLICY } from "../src/remote/config";
import { RELATON_TS_VERSION } from "../src/remote/version";
import { DOI_GRAMMAR_VERSION, ENRICHMENT_GRACE_MS } from "../src/remote/adapters/doi";

// The remote cache behind GET /v3/documents/{key} (relaton-api-js#308): a DOI
// key no dataset document answers is fetched from doi.org + Crossref by the
// Worker itself, validated, stored in D1 + R2, and served from there — with a
// strong ETag, 304s, HEAD, content negotiation, a short fresh window and a long
// stale one. Upstream HTTP is stubbed: no test here touches the network.

const DOI = "10.1002/9781118653128";
const KEY = canonicalizeRemoteKey(`doi:${DOI}`)!;
const DOCUMENT = `/v3/documents/${encodeURIComponent(KEY.key)}`;
const ORIGIN = "https://api.relaton.org";

const WORK = {
  DOI,
  type: "book",
  title: ["Occupational Therapy Manager, 6th Ed"],
  ISBN: ["9781569005927"],
  publisher: "Wiley",
  "publisher-location": "Hoboken, NJ",
  URL: `https://doi.org/${DOI}`,
  published: { "date-parts": [[2015, 1, 1]] },
  author: [{ given: "Karen", family: "Jacobs" }],
  relation: {
    "has-part": [{ id: `${DOI}.ch1` }, { id: `${DOI}.ch2` }],
  },
};

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });

const CROSSREF_OK = json({
  status: "ok",
  message: {
    DOI,
    title: ["The Nature and Origin of Language"],
    type: "monograph",
    author: [{ given: "Denis", family: "Bouchard" }],
    ISBN: ["9780199681624"],
    publisher: "Oxford University Press",
    URL: "https://doi.org/10.1093/acprof:oso/9780199681624.001.0001",
  },
});

type Responder = (url: string, attempt: number) => Response | Promise<Response> | undefined;

const realFetch = globalThis.fetch;
let upstreamCalls: string[] = [];
let responder: Responder = () => undefined;

function stubUpstream() {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!/^https:\/\/(doi\.org|api\.crossref\.org)\//.test(url)) return realFetch(input, init);
    upstreamCalls.push(url);
    const response = responder(url, upstreamCalls.filter((u) => u === url).length);
    if (!response) throw new Error(`no stubbed upstream answer for ${url}`);
    return Promise.resolve(response);
  });
}

/** The happy path: doi.org names Crossref, Crossref answers the work and its relation titles. */
const crossrefFlow: Responder = (url) => {
  if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref", status: "HTTP 200 OK" }]);
  if (url.includes("/works?")) {
    return json({
      status: "ok",
      message: {
        items: [
          { DOI: `${DOI}.ch1`, title: ["Chapter One"] },
          { DOI: `${DOI}.ch2`, title: ["Chapter Two"] },
        ],
      },
    });
  }
  return json({ status: "ok", message: WORK });
};

function envWith(vars: Record<string, string>): Env {
  const props: PropertyDescriptorMap = {};
  for (const [name, value] of Object.entries(vars)) {
    props[name] = { value, enumerable: true };
  }
  return Object.create(env, props) as Env;
}

type DataPoint = { indexes: string[]; blobs: string[]; doubles: number[] };

function envWithAE(vars: Record<string, string>, points: DataPoint[]): Env {
  const base = envWith(vars);
  return Object.create(base, {
    AE: {
      value: { writeDataPoint: (point: DataPoint) => points.push(point) },
      enumerable: true,
    },
  }) as Env;
}

const ON = { REMOTE_CACHE_NAMESPACES: "doi" };

function executionCtx(background: Promise<unknown>[]): ExecutionContext {
  return { waitUntil: (p: Promise<unknown>) => background.push(p) } as unknown as ExecutionContext;
}

const app = createApp({ name: "remote-cache-test" });

async function get(path = DOCUMENT, init: RequestInit = {}, vars: Record<string, string> = ON) {
  const background: Promise<unknown>[] = [];
  const res = await app.request(`${ORIGIN}${path}`, init, envWith(vars), executionCtx(background));
  return { res, background };
}

const text = async (res: Response) => await res.text();

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql, remoteCacheSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  stubUpstream();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  upstreamCalls = [];
  responder = crossrefFlow;
  // The per-host breaker, the pacing clock and the in-flight dedupe are
  // per-isolate state; a test that trips the breaker must not silence the next.
  resetUpstreamState();
  resetRemoteReadState();
  await env.DB.prepare("DELETE FROM remote_cache").run();
  const blobs = await remoteBlobKeysOf(KEY);
  await env.BUCKET.delete([blobs.json, blobs.xml]);
});

async function storedEntry() {
  return await lookupRemoteEntry(env.DB, KEY);
}

describe("a cold GET of a DOI key", () => {
  it("fetches, stores and serves the normalized item", async () => {
    const { res } = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(res.headers.get("X-Relaton-Remote-Namespace")).toBe("doi");
    expect(res.headers.get("X-Relaton-Flavor")).toBe("doi");
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{64}"$/);

    const body = JSON.parse(await text(res)) as Record<string, unknown>;
    // The gem's DOI record shape: the DOI is the primary docidentifier, and
    // every other identifier is carried beside it as the gem carries it.
    expect(body.docidentifier).toEqual([
      { type: "DOI", content: DOI, primary: true },
      { type: "ISBN", content: "9781569005927", primary: false },
    ]);
    expect(body.type).toBe("book");
    expect(body.fetched).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.relation).toEqual([
      {
        type: "hasPart",
        bibitem: {
          title: [{ type: "main", content: "Chapter One", script: "Latn" }],
          docidentifier: [{ content: `${DOI}.ch1`, type: "DOI" }],
        },
      },
      {
        type: "hasPart",
        bibitem: {
          title: [{ type: "main", content: "Chapter Two", script: "Latn" }],
          docidentifier: [{ content: `${DOI}.ch2`, type: "DOI" }],
        },
      },
    ]);

    // doi.org for the agency, Crossref for the work, one batched lookup for
    // both relation titles.
    expect(upstreamCalls).toHaveLength(3);
    expect(upstreamCalls[0]).toBe(`https://doi.org/ra/${encodeURIComponent(DOI)}`);
    expect(upstreamCalls[1]).toBe(`https://api.crossref.org/works/${encodeURIComponent(DOI)}`);
    expect(upstreamCalls[2]).toContain("select=DOI,title");
    expect(upstreamCalls[2]).toContain(`doi:${encodeURIComponent(DOI)}.ch1,doi:`);
  });

  it("normalises a URL-form relation id for the batched relation-title lookup (relaton-api-js#399)", async () => {
    const TARGET = "10.1002/0470841559";
    const URL_FORM = {
      ...WORK,
      relation: { "is-part-of": [{ id: `https://doi.org/${TARGET}`, "id-type": "doi" }] },
    };
    responder = (url) => {
      if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref" }]);
      if (url.includes("/works?")) {
        return json({ status: "ok", message: { items: [{ DOI: TARGET, title: ["The Parent Book"] }] } });
      }
      return json({ status: "ok", message: URL_FORM });
    };
    const { res } = await get();
    expect(res.status).toBe(200);
    const body = JSON.parse(await text(res)) as {
      relation: { type: string; bibitem: { title?: { content: string }[]; docidentifier: { content: string }[] } }[];
    };
    expect(body.relation).toHaveLength(1);
    expect(body.relation[0]!.type).toBe("partOf");
    // The bibitem keeps the id as Crossref printed it; the title came from the bare-DOI lookup.
    expect(body.relation[0]!.bibitem.docidentifier).toEqual([{ content: `https://doi.org/${TARGET}`, type: "DOI" }]);
    expect(body.relation[0]!.bibitem.title).toEqual([{ type: "main", content: "The Parent Book", script: "Latn" }]);
    const batch = upstreamCalls.find((u) => u.includes("/works?"));
    expect(batch).toContain(`filter=doi:${encodeURIComponent(TARGET)}`);
    expect(batch).not.toContain("https%3A");
    expect(batch).not.toContain("doi.org");
    expect(upstreamCalls).toHaveLength(3);
  });

  it("stores the metadata row and both representations", async () => {
    await get();
    const entry = await storedEntry();
    const grammarHash = await grammarHashOf(RELATON_TS_VERSION, "doi", DOI_GRAMMAR_VERSION);
    expect(entry).toMatchObject({
      namespace: "doi",
      key: KEY.key,
      status: "ok",
      flavor: "doi",
      modelVersion: REMOTE_MODEL_VERSION,
      grammarHash,
      sourceUrl: `https://api.crossref.org/works/${encodeURIComponent(DOI)}`,
      reason: null,
    });
    // Fresh for the namespace's positive TTL, servable for the stale window.
    const fetchedAt = Date.parse(entry!.fetchedAt);
    expect(Date.parse(entry!.validUntil) - fetchedAt).toBe(DOI_TTL_POLICY.positiveMs);
    expect(Date.parse(entry!.staleUntil) - fetchedAt)
      .toBe(DOI_TTL_POLICY.positiveMs + DOI_TTL_POLICY.staleWindowMs);

    const blobs = await remoteBlobKeysOf(KEY);
    const stored = await env.BUCKET.get(blobs.json);
    expect(stored).not.toBeNull();
    const storedItem = JSON.parse(await stored!.text()) as { docidentifier: { type: string; content: string }[] };
    expect(storedItem.docidentifier[0]).toEqual({ type: "DOI", content: DOI, primary: true });
    const xml = await env.BUCKET.get(blobs.xml);
    expect(await xml!.text()).toContain("<bibdata");
  });

  it("serves the second request from the cache without touching the upstream", async () => {
    const first = await get();
    await text(first.res);
    const calls = upstreamCalls.length;
    const { res } = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(res.headers.get("Cache-Control")).toMatch(/^public, max-age=\d+, stale-while-revalidate=\d+$/);
    expect(Number(res.headers.get("X-Relaton-Remote-Age"))).toBeLessThan(5);
    expect(upstreamCalls).toHaveLength(calls);
  });

  it("records a hit datapoint when a fresh entry is served", async () => {
    await (await get()).res.text();
    const points: DataPoint[] = [];
    const res = await app.request(`${ORIGIN}${DOCUMENT}`, {}, envWithAE(ON, points), executionCtx([]));
    expect(res.status).toBe(200);
    await res.text();
    const hit = points.find((p) => p.blobs[0] === "hit");
    expect(hit).toBeDefined();
    expect(hit!.indexes).toEqual(["remote_cache"]);
    expect(hit!.blobs[1]).toBe("doi");
    expect(hit!.blobs[4]).toBe(KEY.key);
    expect(hit!.doubles[3]).toBeGreaterThanOrEqual(0);
  });
});

describe("enrichment grace and background hydration (relaton-api-js#393)", () => {
  // Well past the grace window, so the base answer cannot be waiting on it.
  const DELAY = ENRICHMENT_GRACE_MS + 1_500;

  async function storedJson(): Promise<Record<string, any>> {
    const blobs = await remoteBlobKeysOf(KEY);
    const obj = await env.BUCKET.get(blobs.json);
    return JSON.parse(await obj!.text()) as Record<string, any>;
  }

  it("answers with the base item when the enrichment misses the grace and hydrates the stored entry after", { timeout: 60_000 }, async () => {
    let enrichmentDone = false;
    responder = (url) => {
      if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref" }]);
      if (url.includes("/works?")) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            enrichmentDone = true;
            resolve(json({
              status: "ok",
              message: {
                items: [
                  { DOI: `${DOI}.ch1`, title: ["Chapter One"] },
                  { DOI: `${DOI}.ch2`, title: ["Chapter Two"] },
                ],
              },
            }));
          }, DELAY);
        });
      }
      return json({ status: "ok", message: WORK });
    };

    const started = Date.now();
    const { res, background } = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Cache")).toBe("miss");
    // The answer did not wait for the enrichment search.
    expect(enrichmentDone).toBe(false);
    expect(Date.now() - started).toBeLessThan(DELAY);
    const body = JSON.parse(await text(res)) as { relation: { bibitem: { title?: unknown } }[] };
    expect(body.relation).toHaveLength(2);
    expect(body.relation[0]!.bibitem.title).toBeUndefined();

    // The base item is what was stored at answer time.
    const baseEntry = await storedEntry();
    expect(baseEntry!.status).toBe("ok");
    expect((await storedJson()).relation[0].bibitem.title).toBeUndefined();

    // The background hydration rewrites the entry once the enrichment answers,
    // keeping the entry's generation (fetchedAt, validUntil).
    await Promise.all(background);
    const entry = await storedEntry();
    expect(entry!.fetchedAt).toBe(baseEntry!.fetchedAt);
    expect(entry!.validUntil).toBe(baseEntry!.validUntil);
    expect(entry!.contentHash).not.toBe(baseEntry!.contentHash);
    const blobs = await remoteBlobKeysOf(KEY);
    const hydratedText = await (await env.BUCKET.get(blobs.json))!.text();
    expect(entry!.contentHash).toBe(await sha256Hex(hydratedText));
    const hydrated = JSON.parse(hydratedText) as { relation: { bibitem: { title?: { content: string }[] } }[] };
    expect(hydrated.relation[0]!.bibitem.title![0]!.content).toBe("Chapter One");
    expect(await (await env.BUCKET.get(blobs.xml))!.text()).toContain("Chapter One");

    // The next read is a hit with the enriched item and its ETag.
    const second = await get();
    expect(second.res.status).toBe(200);
    expect(second.res.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(second.res.headers.get("ETag")).toBe(`"${entry!.contentHash}"`);
    const secondBody = JSON.parse(await text(second.res)) as { relation: { bibitem: { title?: { content: string }[] } }[] };
    expect(secondBody.relation[0]!.bibitem.title![0]!.content).toBe("Chapter One");
    // The cold fetch still made the same three upstream calls (agency, work, one relation batch).
    expect(upstreamCalls).toHaveLength(3);
  });

  it("keeps the stored entry when a late enrichment adds nothing", { timeout: 60_000 }, async () => {
    const SIMPLE = {
      DOI,
      type: "journal-article",
      title: ["A Journal Article"],
      publisher: "Wiley",
      URL: `https://doi.org/${DOI}`,
      published: { "date-parts": [[2020, 1, 1]] },
      author: [{ given: "Ada", family: "Lovelace" }],
    };
    responder = (url) => {
      if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref" }]);
      if (url.includes("/works?query=")) {
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(json({
            status: "ok",
            message: {
              items: [{
                DOI: "10.1002/other",
                title: ["Something Else"],
                "container-title": ["Another Book"],
                "publisher-location": "Paris",
              }],
            },
          })), DELAY);
        });
      }
      return json({ status: "ok", message: SIMPLE });
    };
    const { res, background } = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Cache")).toBe("miss");
    const baseEntry = await storedEntry();
    await text(res);
    await Promise.all(background);
    const after = await storedEntry();
    // The enrichment found no matching container: the entry is the base one.
    expect(after!.contentHash).toBe(baseEntry!.contentHash);
    expect(after!.fetchedAt).toBe(baseEntry!.fetchedAt);
    expect((await storedJson()).place).toBeUndefined();
    // The upstream call count includes the late search.
    expect(upstreamCalls).toHaveLength(3);
  });
});

describe("key canonicalization end to end", () => {
  it("answers every spelling of one DOI from one entry", async () => {
    await (await get()).res.text();
    const calls = upstreamCalls.length;
    for (const form of [
      `https://doi.org/${DOI}`,
      `http://dx.doi.org/${DOI}`,
      `doi:${DOI}`.toUpperCase(),
      DOI,
      `  ${DOI}  `,
    ]) {
      const { res } = await get(`/v3/documents/${encodeURIComponent(form)}`);
      expect(res.status, form).toBe(200);
      expect(res.headers.get("X-Relaton-Cache"), form).toBe("hit");
      await res.text();
    }
    expect(upstreamCalls).toHaveLength(calls);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM remote_cache").first<{ n: number }>())
      .toEqual({ n: 1 });
  });
});

describe("content negotiation and conditional requests", () => {
  it("serves YAML and the generated XML with the ETag of that representation", async () => {
    const jsonRes = await get();
    const jsonTag = jsonRes.res.headers.get("ETag")!;
    await jsonRes.res.text();

    const yaml = await get(DOCUMENT, { headers: { Accept: "application/yaml" } });
    expect(yaml.res.headers.get("content-type")).toContain("application/yaml");
    const yamlTag = yaml.res.headers.get("ETag")!;
    expect(yamlTag).not.toBe(jsonTag);
    expect(await yaml.res.text()).toContain("docidentifier:");

    const xml = await get(DOCUMENT, { headers: { Accept: "application/relaton+xml" } });
    expect(xml.res.headers.get("content-type")).toContain("application/relaton+xml");
    expect(await xml.res.text()).toContain(`<docidentifier type="DOI" primary="true">${DOI}</docidentifier>`);
    expect(xml.res.headers.get("ETag")).not.toBe(yamlTag);

    const query = await get(`${DOCUMENT}?format=yaml`);
    expect(query.res.headers.get("content-type")).toContain("application/yaml");
    await query.res.text();

    const bad = await get(DOCUMENT, { headers: { Accept: "image/png" } });
    expect(bad.res.status).toBe(406);
  });

  it("answers 304 to a matching If-None-Match, for each representation", async () => {
    const first = await get();
    const etag = first.res.headers.get("ETag")!;
    await first.res.text();

    const revalidated = await get(DOCUMENT, { headers: { "If-None-Match": etag } });
    expect(revalidated.res.status).toBe(304);
    expect(revalidated.res.headers.get("ETag")).toBe(etag);
    expect(await revalidated.res.text()).toBe("");

    const yaml = await get(DOCUMENT, { headers: { Accept: "application/yaml" } });
    const yamlTag = yaml.res.headers.get("ETag")!;
    await yaml.res.text();
    const yamlAgain = await get(DOCUMENT, { headers: { Accept: "application/yaml", "If-None-Match": yamlTag } });
    expect(yamlAgain.res.status).toBe(304);

    // A tag of another representation revalidates that representation only.
    const cross = await get(DOCUMENT, { headers: { "If-None-Match": yamlTag } });
    expect(cross.res.status).toBe(200);
    await cross.res.text();
  });

  it("answers HEAD with the headers and no body", async () => {
    await (await get()).res.text();
    const { res } = await get(DOCUMENT, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{64}"$/);
    expect(res.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(await res.text()).toBe("");
  });
});

describe("negative caching", () => {
  it("caches a doi.org-confirmed miss and repeats it without asking again", async () => {
    responder = (url) => (url.startsWith("https://doi.org/ra/") ? json([]) : new Response("Resource not found.", { status: 404 }));
    const first = await get();
    expect(first.res.status).toBe(404);
    expect(first.res.headers.get("content-type")).toContain("application/problem+json");
    expect(first.res.headers.get("X-Relaton-Cache")).toBe("negative");
    const body = JSON.parse(await text(first.res)) as { title: string; detail: string };
    expect(body.title).toBe("Not Found");
    expect(body.detail).toContain("doi_not_registered");

    const entry = await storedEntry();
    expect(entry).toMatchObject({ status: "not_found", reason: "doi_not_registered" });
    // A negative entry lives minutes-to-an-hour, and has no stale window.
    expect(Date.parse(entry!.validUntil) - Date.parse(entry!.fetchedAt)).toBe(DOI_TTL_POLICY.negativeMs);
    expect(entry!.staleUntil).toBe(entry!.validUntil);
    expect(entry!.contentHash).toBeNull();

    const calls = upstreamCalls.length;
    const second = await get();
    expect(second.res.status).toBe(404);
    expect(upstreamCalls).toHaveLength(calls);
  });

  it("caches a Crossref 404 the same way", async () => {
    responder = (url) => {
      if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref" }]);
      return new Response("Resource not found.", { status: 404 });
    };
    const { res } = await get();
    expect(res.status).toBe(404);
    expect(await storedEntry()).toMatchObject({ status: "not_found", reason: "crossref_404" });
  });

  it("never caches a transient failure: a 503 with Retry-After and no row", async () => {
    responder = () => new Response("upstream exploded", { status: 500 });
    const { res } = await get();
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("Retry-After")).toBe("60");
    const body = JSON.parse(await text(res)) as { type: string; title: string };
    expect(body.type).toBe("https://api.relaton.org/problems/remote-unavailable");
    expect(body.title).toBe("Remote source unavailable");
    expect(await storedEntry()).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM remote_cache").first<{ n: number }>())
      .toEqual({ n: 0 });
  });

  it("answers a DOI of an agency it cannot parse as a miss, without caching it", async () => {
    responder = (url) => {
      if (!url.startsWith("https://doi.org/ra/")) return new Response("Resource not found.", { status: 404 });
      return json([{ RA: "DataCite", status: "HTTP 200 OK" }]);
    };
    const { res } = await get();
    expect(res.status).toBe(404);
    expect(await storedEntry()).toBeNull();
  });
});

describe("identity validation", () => {
  it("refuses a payload that names another DOI, and stores nothing", async () => {
    responder = (url) => {
      if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref" }]);
      return json({ status: "ok", message: { ...WORK, DOI: "10.1002/9999999999" } });
    };
    const { res } = await get();
    expect(res.status).toBe(503);
    expect((JSON.parse(await text(res)) as { detail: string }).detail).toContain("identity mismatch");
    expect(await storedEntry()).toBeNull();
  });

  it("refuses a body that is not a Crossref work, and stores nothing", async () => {
    responder = (url) => {
      if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref" }]);
      return json({ status: "error", message: "broken" });
    };
    const { res } = await get();
    expect(res.status).toBe(503);
    expect(await storedEntry()).toBeNull();
  });

  it("answers the item it stored, never the body the upstream sent", async () => {
    responder = (url) => {
      if (url.startsWith("https://doi.org/ra/")) return json([{ RA: "Crossref" }]);
      return json({ status: "ok", message: { ...WORK, "publisher-location": "<script>alert(1)</script>" } });
    };
    const { res } = await get();
    const body = await text(res);
    expect(body).toContain("Occupational Therapy Manager");
    // The item is the parsed model: the location is a place entry, not markup.
    expect(JSON.parse(body)).toMatchObject({ place: [{ city: "<script>alert(1)</script>" }] });
  });
});

describe("stale-while-revalidate", () => {
  async function expireFreshWindow() {
    await (await get()).res.text();
    const past = new Date(Date.now() - 1000).toISOString();
    await env.DB.prepare("UPDATE remote_cache SET valid_until = ?1 WHERE namespace = 'doi' AND key = ?2")
      .bind(past, KEY.key).run();
  }

  // The failed revalidation this test awaits runs the client's real backoff
  // (1 s, then 2 s), so it needs a longer leash than a plain read.
  it("serves the stored item with a warning while the upstream is down", { timeout: 60_000 }, async () => {
    await expireFreshWindow();
    responder = () => new Response("upstream exploded", { status: 500 });

    const first = await get();
    expect(first.res.status).toBe(200);
    expect(first.res.headers.get("X-Relaton-Cache")).toBe("stale");
    expect(first.res.headers.get("Warning")).toBe('110 - "Response is stale"');
    expect(first.res.headers.get("Cache-Control")).toMatch(/^public, max-age=0/);
    expect((JSON.parse(await text(first.res)) as { docidentifier: { content: string }[] }).docidentifier[0]!.content)
      .toBe(DOI);
    await Promise.all(first.background);

    // The failed revalidation left the entry exactly as it was, so the next
    // request answers the same way instead of turning into a 503.
    const before = await storedEntry();
    const second = await get();
    expect(second.res.status).toBe(200);
    expect(second.res.headers.get("X-Relaton-Cache")).toBe("stale");
    await text(second.res);
    await Promise.all(second.background);
    expect(await storedEntry()).toEqual(before);
  });

  it("refreshes the entry in the background when the upstream answers again", { timeout: 60_000 }, async () => {
    await expireFreshWindow();
    const before = await storedEntry();
    const { res, background } = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Cache")).toBe("stale");
    await text(res);
    await Promise.all(background);
    const after = await storedEntry();
    expect(Date.parse(after!.fetchedAt)).toBeGreaterThanOrEqual(Date.parse(before!.fetchedAt));
    expect(Date.parse(after!.validUntil)).toBeGreaterThan(Date.now());
  });

  it("records a stale datapoint when a stale entry is served", { timeout: 60_000 }, async () => {
    await expireFreshWindow();
    const points: DataPoint[] = [];
    const background: Promise<unknown>[] = [];
    const res = await app.request(
      `${ORIGIN}${DOCUMENT}`, {}, envWithAE(ON, points), executionCtx(background),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Cache")).toBe("stale");
    await text(res);
    await Promise.all(background);
    const stale = points.find((p) => p.blobs[0] === "stale");
    expect(stale).toBeDefined();
    expect(stale!.blobs[1]).toBe("doi");
    expect(stale!.doubles[7]).toBe(1);
  });
});

describe("invalidation by model and grammar version", () => {
  it("refetches an entry produced under another grammar hash", async () => {
    await (await get()).res.text();
    const calls = upstreamCalls.length;
    await env.DB.prepare("UPDATE remote_cache SET grammar_hash = 'stale' WHERE key = ?1").bind(KEY.key).run();
    const { res } = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Cache")).toBe("miss");
    await text(res);
    expect(upstreamCalls).toHaveLength(calls + 3);
    const entry = await storedEntry();
    expect(entry!.grammarHash).toBe(await grammarHashOf(RELATON_TS_VERSION, "doi", DOI_GRAMMAR_VERSION));
  });

  it("refetches an entry produced under another model version", async () => {
    await (await get()).res.text();
    const calls = upstreamCalls.length;
    await env.DB.prepare("UPDATE remote_cache SET model_version = 'relaton/relaton@old' WHERE key = ?1").bind(KEY.key).run();
    const { res } = await get();
    expect(res.headers.get("X-Relaton-Cache")).toBe("miss");
    await text(res);
    expect(upstreamCalls).toHaveLength(calls + 3);
    expect((await storedEntry())!.modelVersion).toBe(REMOTE_MODEL_VERSION);
  });
});

describe("retries and throttling", () => {
  it("retries a throttle and stores the answer", async () => {
    responder = (url, attempt) => {
      if (!url.startsWith("https://doi.org/ra/")) return crossrefFlow(url, attempt);
      return attempt === 1
        ? new Response("slow down", { status: 429, headers: { "Retry-After": "1" } })
        : json([{ RA: "Crossref" }]);
    };
    const { res } = await get();
    expect(res.status).toBe(200);
    await text(res);
    expect(upstreamCalls.filter((u) => u.startsWith("https://doi.org/ra/"))).toHaveLength(2);
  });

  it("obeys a Retry-After longer than it will wait instead of retrying inside it", async () => {
    responder = () => new Response("slow down", { status: 429, headers: { "Retry-After": "60" } });
    const { res } = await get();
    expect(res.status).toBe(503);
    // The agency lookup and the work lookup run together: each asked once, neither retried.
    expect(upstreamCalls).toHaveLength(2);
    expect(upstreamCalls.filter((u) => u.startsWith("https://api.crossref.org/"))).toHaveLength(1);
    expect(await storedEntry()).toBeNull();
  });
});

describe("the flags", () => {
  it("is off unless the namespace is allowlisted", async () => {
    const { res } = await get(DOCUMENT, {}, {});
    expect(res.status).toBe(404);
    expect(((JSON.parse(await text(res)) as { detail: string })).detail).toContain("unknown key");
    expect(upstreamCalls).toHaveLength(0);
  });

  it("kill switch: off even with the namespace allowlisted", async () => {
    const { res } = await get(DOCUMENT, {}, { ...ON, REMOTE_CACHE_DISABLED: "1" });
    expect(res.status).toBe(404);
    expect(upstreamCalls).toHaveLength(0);
  });

  it("read-only mode serves a stored entry and fetches nothing", async () => {
    await (await get()).res.text();
    const calls = upstreamCalls.length;
    const hit = await get(DOCUMENT, {}, { ...ON, REMOTE_CACHE_READ_ONLY: "1" });
    expect(hit.res.status).toBe(200);
    expect(hit.res.headers.get("X-Relaton-Cache")).toBe("hit");
    await hit.res.text();
    expect(upstreamCalls).toHaveLength(calls);

    const cold = await get(
      `/v3/documents/${encodeURIComponent(`doi:10.1002/9781118653999`)}`,
      {},
      { ...ON, REMOTE_CACHE_READ_ONLY: "1" },
    );
    expect(cold.res.status).toBe(404);
    expect(upstreamCalls).toHaveLength(calls);
  });
});

describe("the dataset stays authoritative", () => {
  it("serves a dataset document for the same key, before any remote entry", async () => {
    await (await get()).res.text();
    const data = { doctype: "standard", docidentifier: [{ content: KEY.key, type: "DOI", primary: true }], title: [{ content: "Curated" }] };
    await env.DB.prepare(
      `INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, 'doi', 'data/curated.yaml', ?2, ?3)`,
    ).bind(KEY.key, JSON.stringify(data), new Date().toISOString()).run();

    const calls = upstreamCalls.length;
    const { res } = await get();
    expect(res.status).toBe(200);
    expect(JSON.parse(await text(res))).toMatchObject({ title: [{ content: "Curated" }] });
    expect(res.headers.get("X-Relaton-Flavor")).toBe("doi");
    expect(upstreamCalls).toHaveLength(calls);

    await env.DB.prepare("DELETE FROM documents_v2 WHERE key = ?1").bind(KEY.key).run();
  });

  it("still answers an ordinary dataset key with the cache on", async () => {
    const { res } = await get("/v3/documents/ISO%2099999:2999");
    expect(res.status).toBe(404);
    expect(upstreamCalls).toHaveLength(0);
  });
});

describe("the admin warm endpoint", () => {
  const auth = { Authorization: `Bearer ${(env as unknown as { ADMIN_TOKEN: string }).ADMIN_TOKEN}` };

  it("refuses without the admin token", async () => {
    const { res } = await get("/admin/remote-fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: [DOI] }),
    });
    expect(res.status).toBe(403);
  });

  it("fetches and stores on request, then reports the cache's size", async () => {
    const { res } = await get("/admin/remote-fetch", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: [`https://doi.org/${DOI}`] }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(await text(res)) as {
      warmed: { input: string; key: string; outcome: string; calls: number }[];
      cache: { namespaces: string[]; entries: number; ok: number; negative: number };
    };
    expect(body.warmed).toEqual([
      { input: `https://doi.org/${DOI}`, key: KEY.key, outcome: "stored", reason: null, calls: 3 },
    ]);
    expect(body.cache.namespaces).toEqual(["doi"]);
    expect(body.cache.entries).toBe(1);
    expect(body.cache.ok).toBe(1);
    expect(body.cache.negative).toBe(0);

    // A second warm finds the entry fresh and leaves the upstream alone.
    const calls = upstreamCalls.length;
    const again = await get("/admin/remote-fetch", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: [DOI] }),
    });
    expect(((JSON.parse(await again.res.text())) as { warmed: { outcome: string }[] }).warmed[0]!.outcome)
      .toBe("skipped");
    expect(upstreamCalls).toHaveLength(calls);
  });

  it("is the cache's status probe with no identifiers, and refuses too many", async () => {
    const status = await get("/admin/remote-fetch", {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({}),
    });
    expect(status.res.status).toBe(200);
    const body = JSON.parse(await text(status.res)) as { warmed: unknown[]; cache: { entries: number } };
    expect(body.warmed).toEqual([]);
    expect(body.cache.entries).toBe(0);

    const tooMany = await get("/admin/remote-fetch", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers: Array.from({ length: 21 }, (_, i) => `10.1002/x${i}`) }),
    });
    expect(tooMany.res.status).toBe(400);
  });
});
