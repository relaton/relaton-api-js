import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { parseConfig, type RelatonApiConfig } from "./config";
import type { AppEnv } from "./env";
import { RETRY_AFTER_SECONDS, retryableReadProblem, isRetryableReadError } from "./lib/import_status";
import { retryingReadDb } from "./lib/d1_retry";
import { adminRoutes } from "./routes/admin";
import { storeRoutes } from "./routes/store";
import { contributionRoutes } from "./routes/contributions";
import { v3Routes } from "./routes/v3";
import { schemaRoutes } from "./routes/schema";
import { cloudStoreRoutes } from "./routes/cloudstore";
import { graphqlRoute } from "./routes/graphql";
import { renderHome } from "./routes/home";
import { renderCreatePage, renderCreatePreview, type CreatePayload } from "./routes/create";
import { METANORMA_ICON_DARK_BG, METANORMA_ICON_LIGHT_BG } from "./assets/metanorma";
import { renderSearchPage } from "./routes/search";
import { renderVerifyPage } from "./routes/verify";
import { renderAiPage } from "./routes/ai";
import { handleMcp } from "./routes/mcp";
import { logEvent, recordRequest } from "./lib/obs";
import { isColdIsolate, recordedTimings } from "./lib/timing";

const LLMS_TXT = `# Relaton API — bibliographic data for standards documents

Relaton aggregates the relaton-data-* repositories: 300,000+ bibliographic
records for standards (ISO, IEC, IETF/BCP/RFC, ITU, NIST, IEEE, W3C, 3GPP,
IHO, OGC, …) with identifier parsing that matches the pubid gem.

## HTTP API (read-only, no auth)
- GET /v3/documents/{key} — one record by key; Accept: application/json | application/relaton+xml | application/xml | application/yaml | application/x-bibtex | text/x-research-info-systems | application/vnd.citationstyles.csl+json (or ?format=json|xml|yaml|bibtex|ris|csl-json); the JSON answer carries availability (open|preview|commercial|unknown) and access — the publisher's page, the recorded preview link, and the co-publisher / authorised-reseller realizations of the same work; a DOI or ISBN key the datasets miss answers from the remote cache (Crossref / OpenLibrary item fetched, validated and stored, with X-Relaton-Remote-* provenance: doi:10.1002/9781118653128, isbn:9780306406157, ISBN-10 forms)
- POST /v3/documents/batch {"queries": ["ISO 9001:2015", "RFC 8446", …], "format"?: "json|yaml|bibtex|ris|csl-json", "select"?: ["title", "date", …]} — resolve up to 100 identifiers or keys in one request (same lanes as GET /v3/documents/{key}); one result per query in request order with matched_by (key|lookup|slug|docid|undated|remote), availability, and record (or content in another format); select projects top-level JSON fields; a DOI/ISBN query the datasets miss answers from the remote cache (stored entries freely; the first 8 cold remote queries fetched from the upstream)
- GET /v3/updates.atom?q=… — Atom 1.0 update feed (fleet-wide, per flavor /v3/flavors/{flavor}/updates.atom); ?q= is a watch query resolved like /v3/resolve (a designation, a prefix, a keyword)
- GET /v3/documents?q=…&flavor=…&doctype=…&status=…&year=…&cursor=…&limit=… — key-ordered search, Link-header paging; q matches a substring of the identifier or shown title (trigram) and the titles in other languages by words (keyword index; an item matched there carries highlight, the matched title with <mark>)
- GET /v3/documents/keys?flavor=…&cursor=…&limit=… — every document key of a flavor, key-ordered, up to 50000 a page → {keys, next_cursor, total}
- GET /v3/search?q=…&flavor=…&doctype=…&status=…&year=…&availability=…&cursor=…&limit=… — relevance-ranked hybrid search (identifier pin, then keyword + trigram + semantic lanes fused; per-lane ranks in "lanes"; rank contract version in "rank_contract"); the keyword lane searches docid, title, abstract and the titles in other languages (other_titles), and highlight is the matched text
- POST /v3/validate {"references": ["ISO 9001:2008", …]} or {"text": "one reference per line"} (+ "style" for a citation) — citation validation: per reference, parsed? resolved? current edition? superseded? correctly cited? (max 50; an undated reference is a warning that lists its editions, never resolved to one; ?format=markdown for a report table)
- POST /v3/contributions {"flavor": "iso", "key": "ISO 9001:2015", "kind": "correction", "payload": {"changes": {"abstract": "…"}}} — propose a metadata correction or relation addition (a GitHub access token as the bearer credential); moderated, approved contributions open a pull request against the data repo (GET /v3/contributions/{id})
- GET /v3/resolve?q=…&flavor=…&limit=…&cursor=… — any identifier string → pubid parse + ranked candidate record keys, one per record at its best tier (exact > lookup/slug/docid > dated > undated > subset > supplement > substring > fuzzy), cursor paging via next_cursor; candidates, never authority
- GET /verify?code=10.17487/RFC8446 — live DOI (CrossRef) / ISBN (OpenLibrary) resolution
- GET /collections — browsable collections; /collections/{flavor}/entries/{key} — record pages
- OpenAPI spec: /openapi.json — reference UI: /docs — GraphQL: /graphql (POST; the schema is derived from the model schema at /schema/relaton-bib-item.json — select only the fields you need; document(key), documentsByKeys(keys) for batch resolution, documents(filter, first, after), flavors, version; raw/unmodeled return any stored data losslessly) — JSON Schemas: /schema

## Transport notes
- XML, YAML and the citation exports (BibTeX, RIS, CSL-JSON) are gzip-compressed when the client sends Accept-Encoding: gzip (bodies over 1 KB); JSON is compressed by the edge. The ETag is the tag of the uncompressed body.
- Send a User-Agent header: the Cloudflare zone blocks the default Python urllib User-Agent (HTTP 403, Cloudflare error 1010). curl, python-requests, axios, Go and browsers pass.
- Warm document reads are served from the edge (X-Relaton-Cache: hit) without a D1 query; a re-ingest invalidates them.

## MCP server
- URL: https://api.relaton.org/mcp (Streamable HTTP, JSON-RPC 2.0, public, read-only)
- Tools: relaton_search, relaton_fetch (yaml|xml|json), relaton_cite (Metanorma anchor + AsciiBib block),
  relaton_create_record, relaton_verify
- Prompt: cite-in-metanorma — the full find/cite/verify workflow for editing Metanorma documents

## Citing in Metanorma
Records are cited by anchor: <<ANCHOR>> or cite:[ANCHOR] in the text, with the
AsciiBib block (path-style, per relaton.org/specs/asciibib) pasted under a
[bibliography] heading. Every record page exposes both with copy buttons.
Field semantics: relaton.org/model — serializations: relaton.org/specs/relaton-yaml.

## Record model
Records are Relaton bibliographic items (relaton.org/model); the TypeScript
implementation with zod schemas and YAML/XML/AsciiBib serializers is
relaton-ts (github.com/relaton/relaton-api-js, packages/relaton-ts).
`;

// Read-only POST endpoints: like GET they run on a D1 read-replication
// session (see the session middleware below).
const READ_ONLY_POST_PATHS = new Set(["/v3/documents/batch", "/v3/cite"]);

export function createApp(configInput: unknown = {}) {
  const config: RelatonApiConfig = parseConfig(configInput);
  const app = new OpenAPIHono<AppEnv>();

  app.doc31(config.paths.openapi, (c) => ({
    openapi: "3.1.0",
    info: {
      title: config.name,
      version: c.env.API_VERSION ?? "dev",
      description:
        "Bibliographic data for technical standards, aggregated across relaton-data-* repositories.",
    },
    servers: [{ url: "https://api.relaton.org" }],
  }));

  app.get(config.paths.docs, (c) => c.html(`<!doctype html>
<html>
  <head>
    <title>${config.name}</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
    <scalar-api-reference url="${config.paths.openapi}"></scalar-api-reference>
  </body>
</html>`));

  app.use("*", cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type"],
    exposeHeaders: ["Retry-After"],
  }));

  // D1 read replication is enabled on both databases
  // (read_replication.mode = auto), but Cloudflare routes reads to a
  // replica only through the Sessions API: a plain env.DB query still runs
  // on the single-threaded primary, and a burst of searches exhausts its
  // 10-second resource budget ("Dataset busy" 503, relaton#851). Each
  // GET/HEAD request — and each read-only POST (/v3/documents/batch,
  // /v3/cite) — opens a fresh unconstrained session, so the read can be
  // served from the replica nearest the client. The admin/ingest POST
  // routes keep the plain binding and stay on the primary.
  app.use("*", async (c, next) => {
    const db = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (
      db && typeof db.withSession === "function" &&
      (c.req.method === "GET" || c.req.method === "HEAD" || READ_ONLY_POST_PATHS.has(c.req.path))
    ) {
      // A derived env per request — c.env is the shared bindings object, and
      // the prototype chain still resolves every other binding.
      c.env = Object.create(c.env, {
        // A retryable read failure (D1 burst overload, relaton-api-js#387)
        // is retried twice with a short jittered delay before the error
        // path turns it into the 503 + Retry-After.
        DB: { value: retryingReadDb(db.withSession("first-unconstrained")), enumerable: true },
      }) as typeof c.env;
    }
    await next();
  });

  // Per-request observation (TODO.api/10): one Analytics Engine datapoint
  // per served response, written outside the response path.
  app.use("*", async (c, next) => {
    const started = Date.now();
    const cold = isColdIsolate();
    await next();
    const ms = Date.now() - started;
    const cacheHeader = c.res.headers.get("X-Relaton-Cache");
    try {
      c.executionCtx.waitUntil(Promise.resolve().then(() =>
        recordRequest(c.env as never, {
          route: routeLabel(c.req.path),
          method: c.req.method,
          status: c.res.status,
          ms,
          flavor: c.req.query("flavor") ?? null,
          key: c.req.query("code") ?? c.req.query("key") ?? null,
          cold,
          cacheHit: cacheHeader === null ? undefined : cacheHeader === "hit",
          totals: recordedTimings(c.req.raw)?.totals(),
        }),
      ));
    } catch {
      // No execution context (tests) — observation is best-effort.
    }
  });

  // Public write endpoints sit behind the optional rate-limit binding —
  // reads stay unlimited (pure GETs over D1/R2). Absent binding = off.
  app.use("/mcp", rateLimitGuard);
  app.use("/create/preview", rateLimitGuard);
  // Batch POST: one request fans out to up to 50 reference checks.
  app.use("/v3/validate", rateLimitGuard);
  // Batch document fetch: one POST resolves up to 100 queries.
  app.use("/v3/documents/batch", rateLimitGuard);
  // Contribution submissions are authenticated but still public-write.
  app.use("/v3/contributions", rateLimitGuard);

  app.get("/", async (c) =>
    c.html(await renderHome(c.env.DB, c.env.API_VERSION ?? "dev", config.name), 200, {
      "cache-control": "public, max-age=300, stale-while-revalidate=86400",
    }));

  app.get("/assets/metanorma-icon-dark-bg.svg", (c) =>
    c.body(METANORMA_ICON_DARK_BG, 200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" }));
  app.get("/assets/metanorma-icon-light-bg.svg", (c) =>
    c.body(METANORMA_ICON_LIGHT_BG, 200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" }));
  app.get("/search", async (c) =>
    c.html(await renderSearchPage(c.env, c.env.DB, new URL(c.req.url)), 200, {
      // Search is query-dependent; a one-minute window absorbs paging clicks.
      "cache-control": "public, max-age=60, stale-while-revalidate=3600",
    }));
  app.get("/verify", async (c) => c.html(await renderVerifyPage(c.req.query("code"))));
  app.get("/ai", (c) => c.html(renderAiPage()));
  app.get("/llms.txt", (c) => c.text(LLMS_TXT, 200, { "Content-Type": "text/plain; charset=utf-8" }));
  app.post("/mcp", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    const req = body as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      const result = await handleMcp(c.env as never, {
        jsonrpc: req.jsonrpc ?? "2.0",
        id: req.id ?? null,
        method: req.method ?? "",
        params: req.params,
      });
      return c.json({ jsonrpc: "2.0", id: req.id ?? null, result });
    } catch (e) {
      return c.json({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32603, message: String(e) } });
    }
  });
  app.get("/mcp", (c) => c.text("Relaton MCP server — POST JSON-RPC 2.0 here (Streamable HTTP, stateless). See /ai for setup.", 405, { Allow: "POST" }));
  app.get("/create", (c) => c.html(renderCreatePage()));
  app.post("/create/preview", async (c) => {
    const payload = await c.req.json<CreatePayload>().catch(() => ({}));
    return c.json(renderCreatePreview(payload));
  });


  app.route("/", v3Routes);
  app.route("/", storeRoutes);
  app.route("/", contributionRoutes);
  app.route("/", schemaRoutes);
  app.route("/", cloudStoreRoutes);
  app.route("/", adminRoutes);
  app.all(config.paths.graphql, graphqlRoute());

  app.notFound((c) => {
    // Logged so gaps in the surface show up in the logs, not just as
    // 404s in the analytics.
    logEvent("route_unmatched", { path: c.req.path, method: c.req.method });
    return c.text("Resource doesn't exist.", 404);
  });

  // Surface the actual error so debugging doesn't require tail.
  app.onError((err, c) => {
    console.error(`Unhandled error on ${c.req.method} ${c.req.path}:`, err);
    // relaton-api-js#190: import windows and D1 burst overloads both
    // 500 reads transiently; answer 503 + Retry-After so consumers back
    // off instead of reading it as an outage.
    if (isRetryableReadError(err.message)) {
      return c.json(retryableReadProblem(err.message), 503, {
        "Retry-After": String(RETRY_AFTER_SECONDS),
        // RFC 9457 media type: consumers (and the contract runner's retry
        // classifier) read the problem by this header, not the body shape
        "content-type": "application/problem+json",
      });
    }
    return c.text(`Internal server error: ${err.message}`, 500);
  });

  return app;
}

const TIMELINE_PATH = /^\/v3\/documents\/.+\/timeline$/;

// Collapse key-shaped segments so the analytics index stays
// low-cardinality.
function routeLabel(path: string): string {
  if (TIMELINE_PATH.test(path)) return "/v3/documents/:key/timeline";
  return path
    .replace(/\/v3\/documents\/.+/, "/v3/documents/:key")
    .replace(/\/v3\/store\/objects\/.+/, "/v3/store/objects/:key")
    .replace(/\/v3\/contributions\/.+/, "/v3/contributions/:id")
    .replace(/\/collections\/[^/]+\/entries\/.+/, "/collections/:flavor/entries/:key")
    .replace(/^\/([a-z0-9-]+)\/documents\/.+/, "/:flavor/documents/:key");
}

async function rateLimitGuard(c: import("hono").Context<AppEnv>, next: () => Promise<void>) {
  const limiter = (c.env as unknown as { RATE_LIMITER?: { limit(key: { key: string }): Promise<{ success: boolean }> } }).RATE_LIMITER;
  if (!limiter) return next();
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const { success } = await limiter.limit({ key: ip });
  if (!success) return c.text("Too many requests.", 429, { "retry-after": "10" });
  return next();
}
