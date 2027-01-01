import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { dump as dumpYaml } from "js-yaml";
import type { AppEnv } from "../env";
import { getDocument, listFlavorKeys, resolveDocumentByKey, resolveDocumentByKeyFallback, resolveDocumentKey, resolveFallbackDocumentKey, searchCollectionPages, type StorageV2Doc } from "../lib/storage2";
import { getDocumentWithExactRealizations, getRealization, getRealizationByDocid, listRealizations } from "../lib/realizations";
import { batchQueryOf, lookupDocumentsBatch, mapPool } from "../lib/batch_lookup";
import { BatchDocumentsRequestSchema, BatchDocumentsResponseSchema } from "./batch_schema";
import { AVAILABILITY_VALUES, accessLinksFor, availabilityFacet, availabilityOf } from "../lib/availability";
import { aggregateFacetCells, readFacetCells } from "../lib/facet_cells";
import {
  allPartsBaseOf,
  applyPublicationDateFilter,
  isUndatedQuery,
  mostRecentReferenceData,
  parseDateBound,
  resolveAllPartsDocument,
  resolveDocumentByDateRange,
  resolveUndatedDocument,
  type DateRange,
} from "../lib/document_transforms";
import { RETRY_AFTER_SECONDS, retryableReadProblem, isRetryableReadError } from "../lib/import_status";
// Deep path: self-contained and extension-free, loadable under plain node
// as well as the bundler (same import discipline produce.ts uses).
import { normKey } from "../pubid/keys.ts";
import { decodeCursor, encodeCursor } from "../lib/cursor";
import { parseSlugRender, resolveId } from "../lib/resolve";
import {
  EXPORT_MEDIA_TYPES,
  exportFilename,
  exportFormatOfMediaType,
  isExportFormat,
  renderExport,
} from "../lib/export_formats";
import { DOC_ALIAS_CACHE, currentFlavorEpoch, docAliasCacheKey, readDocAliasPointer } from "../lib/edge_doc_alias";
import { timingsFor, type PhaseTimings } from "../lib/timing";
import { clientAcceptEncoding, wantsGzip } from "../lib/representation_encoding";
import { buildTimeline, type TimelineNode } from "../lib/timeline";
import { diffRecords, previousEdition, relationBetween, type DiffSide } from "../lib/edition_diff";
import { renderAtomFeed } from "../lib/atom";
import { RANK_CONTRACT } from "../lib/rank";
import { rankedSearch } from "../lib/search2";
import { canFuzzyLaneAddRecords, collectionFuzzyQuery, ftsPhrase, otherTitlesHighlights, searchCollectionByText, textCondition } from "../lib/collection_search";
import { recordGrammarMiss } from "../lib/obs";
import { datasetHorizon, horizonHeaders } from "../lib/dataset_horizon";
import { readRemoteDocument, resolveRemoteKey, REMOTE_RETRY_AFTER_SECONDS, REMOTE_UNAVAILABLE_PROBLEM_TYPE } from "../remote/read";
import { lookupRemoteDocuments } from "../remote/lookup";
import { CITE_STYLES, isCiteStyle, renderCitation } from "../lib/cite";
import { MAX_REFERENCES, reportMarkdown, splitReferences, validateReferences } from "../lib/validate";
import { RESOLVE_FLAVORS } from "../pubid/engine";
import { ResolveQuerySchema, ResolveResponseSchema } from "./resolve_schema";

// API v3 (TODO.api/03): the modern surface over the storage v2 loader —
// content negotiation, RFC 9457 problem+json errors, strong ETags with
// immutable caching, cursor pagination with Link headers. The document
// route caches whole responses in the Workers edge cache (caches.default)
// under a version-stamped key — the row's indexed_at is the key version,
// so a re-ingest that touches a document serves a fresh entry while every
// untouched document keeps its cache hit. No purge step exists: orphaned
// entries simply age out.
//
// R2 blob convention: the same key the v1 ingest wrote —
// `<flavor>/<file without .yaml>` holding bibdata XML.

const JSON_TYPE = "application/json";
const XML_TYPE = "application/relaton+xml";
const YAML_TYPE = "application/yaml";

// The Accept header spellings each representation answers to (#317). A
// client asks for a representation, not a spelling: the table names every
// accepted alias (the generic `application/xml`, `application/x-yaml`, the
// RIS alias, …) and maps it to the representation it selects. Order is the
// negotiation precedence when an Accept offers several.
const NEGOTIABLE: { representation: string; accepts: string[] }[] = [
  { representation: XML_TYPE, accepts: [XML_TYPE, "application/xml", "text/xml"] },
  { representation: YAML_TYPE, accepts: [YAML_TYPE, "application/x-yaml", "text/yaml"] },
  { representation: EXPORT_MEDIA_TYPES.bibtex, accepts: [EXPORT_MEDIA_TYPES.bibtex] },
  { representation: EXPORT_MEDIA_TYPES.ris, accepts: [EXPORT_MEDIA_TYPES.ris, "application/x-research-info-systems"] },
  { representation: EXPORT_MEDIA_TYPES["csl-json"], accepts: [EXPORT_MEDIA_TYPES["csl-json"]] },
  { representation: JSON_TYPE, accepts: [JSON_TYPE, "application/*", "*/*"] },
];

const IMMUTABLE = "public, max-age=31536000, immutable";

function problem(c: any, status: number, title: string, detail?: string, headers: Record<string, string> = {}) {
  return c.json({ type: "about:blank", title, status, ...(detail ? { detail } : {}) }, status as 400, {
    "content-type": "application/problem+json",
    ...headers,
  });
}

// The remote cache (relaton-api-js#308): a key no dataset document answers may
// be a remote identity — a DOI today — that this Worker fetched, validated and
// stored on an earlier request. The dataset always wins, so this runs only on
// a dataset miss, and answers nothing at all when the cache is off or the key
// is not a remote key.
async function remoteDocumentResponse(
  c: any,
  keyText: string,
  representation: string | null,
  flavorHint: string | null,
): Promise<Response | null> {
  let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  try {
    waitUntil = (promise: Promise<unknown>) => c.executionCtx.waitUntil(promise);
  } catch { /* no execution context — no background revalidation */ }
  const timings = timingsFor(c.req.raw);
  // The remote cache stores the record and its XML; a citation export is
  // rendered from the stored record in the same request (#317).
  const exportFormat = representation ? exportFormatOfMediaType(representation) : null;
  const outcome = await timings.measure("remote", () => readRemoteDocument({
    env: c.env,
    keyText,
    representation: exportFormat ? JSON_TYPE : representation,
    ifNoneMatch: exportFormat ? undefined : c.req.header("If-None-Match"),
    method: c.req.method === "HEAD" ? "HEAD" : "GET",
    flavorHint,
    ...(waitUntil ? { waitUntil } : {}),
    timings,
  }));

  if (outcome.kind === "not_applicable") return null;
  if (outcome.kind === "document") {
    if (outcome.status === 304) return c.body(null, 304, outcome.headers);
    const serverTiming = timings.serverTiming();
    if (exportFormat && outcome.body !== null) {
      const body = renderExport(JSON.parse(outcome.body) as Record<string, unknown>, exportFormat);
      const etag = await etagOf(body);
      const headers = {
        ...outcome.headers,
        ETag: etag,
        "Content-Type": representation!,
        "Content-Disposition": `attachment; filename="${exportFilename(exportFormat, keyText)}"`,
        ...(serverTiming ? { "Server-Timing": serverTiming } : {}),
      };
      if (ifNoneMatchSatisfied(c.req.header("If-None-Match"), etag)) return c.body(null, 304, headers);
      if (c.req.method === "HEAD") return c.body(null, 200, headers);
      return c.body(body, 200, headers);
    }
    const headers = { ...outcome.headers, ...(serverTiming ? { "Server-Timing": serverTiming } : {}) };
    if (c.req.method === "HEAD" || outcome.body === null) return c.body(null, 200, headers);
    // A document outcome is only built for a negotiated representation.
    return c.body(outcome.body, 200, { ...headers, "Content-Type": representation ?? JSON_TYPE });
  }
  if (outcome.kind === "not_found") {
    return problem(c, 404, "Not Found", outcome.detail, outcome.headers);
  }
  if (outcome.kind === "not_acceptable") {
    return problem(c, 406, "Not Acceptable", outcome.detail);
  }
  // An upstream that cannot answer, with nothing stored to fall back on: a
  // retryable 503, so a consumer backs off (or asks its own flavor path)
  // rather than reading it as "no such document". The failure itself is a
  // `remote_cache` datapoint and log line (src/remote/observe.ts).
  return c.json({
    type: REMOTE_UNAVAILABLE_PROBLEM_TYPE,
    title: "Remote source unavailable",
    status: 503,
    detail: outcome.detail,
  }, 503, {
    "content-type": "application/problem+json",
    "Retry-After": String(REMOTE_RETRY_AFTER_SECONDS),
  });
}

// The representation the request asks for, or null when an Accept header
// names only types this route cannot serve (406). `?format=` names one
// directly (json, xml, yaml, bibtex, ris, csl-json); otherwise the Accept
// header is matched against NEGOTIABLE, first table entry wins.
function negotiate(accept: string | undefined, format: string | undefined): string | null {
  if (format === "xml") return XML_TYPE;
  if (format === "yaml") return YAML_TYPE;
  if (format === "json") return JSON_TYPE;
  if (format !== undefined && isExportFormat(format)) return EXPORT_MEDIA_TYPES[format];
  const offered = (accept ?? "").split(",").map((t) => t.split(";")[0]!.trim().toLowerCase()).filter(Boolean);
  if (!offered.length) return JSON_TYPE;
  for (const candidate of NEGOTIABLE) {
    if (candidate.accepts.some((type) => offered.includes(type))) return candidate.representation;
  }
  return null;
}

function blobKeyOf(flavor: string, file: string): string {
  return `${flavor}/${file.replace(/\.ya?ml$/, "")}`;
}

async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return `"${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
}

function ifNoneMatchSatisfied(header: string | undefined, etag: string): boolean {
  const opaque = (tag: string) => tag.replace(/^W\//, "");
  return (header ?? "").split(",").map((t) => t.trim()).some((t) => t === "*" || opaque(t) === opaque(etag));
}

const COMPRESS_MIN_BYTES = 1024;

async function gzipText(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** JSON is compressed by the edge automatically; the other representations also vary on Accept-Encoding. */
function varyOf(type: string): string {
  return type === JSON_TYPE ? "Accept" : "Accept, Accept-Encoding";
}

/**
 * The 200 of a document representation, gzipped when the client accepts it
 * and the body is worth compressing (relaton-api-js#385). JSON is left to
 * Cloudflare's automatic compression; XML, YAML and the citation exports are
 * not compressed by the edge, so the worker does it with CompressionStream.
 * The ETag stays the tag of the uncompressed body.
 *
 * The gzipped response carries `encodeBody: "manual"` (relaton-api-js#409):
 * the body is already encoded, and without the flag the Workers runtime
 * encodes it again per the Content-Encoding header for clients that accept
 * gzip (a gzip of the gzip) and hands the raw gzip bytes to the clients that
 * do not (an undeclared gzip body).
 */
async function encodedResponse(
  c: any,
  body: string,
  type: string,
  headers: Record<string, string>,
): Promise<Response> {
  const bytes = new TextEncoder().encode(body);
  const compress = type !== JSON_TYPE && bytes.length >= COMPRESS_MIN_BYTES &&
    wantsGzip(clientAcceptEncoding(c.req), c.req.header("accept-encoding"));
  if (!compress) return c.body(body, 200, { "Content-Type": type, ...headers });
  const gzipped = await gzipText(body);
  // A small body deflates to more bytes than it had (gzip framing): answer
  // uncompressed unless the compressed body is actually smaller.
  if (gzipped.length >= bytes.length) return c.body(body, 200, { "Content-Type": type, ...headers });
  return new Response(gzipped as unknown as BodyInit, {
    status: 200,
    headers: { "Content-Type": type, ...headers, "Content-Encoding": "gzip" },
    encodeBody: "manual",
  });
}

function yamlOf(data: Record<string, unknown>): string {
  return dumpYaml(data, { lineWidth: -1 });
}

// The `since` bound of /v3/updates as epoch milliseconds: a YYYY-MM-DD day
// reads at its 00:00:00 UTC start, a full RFC 3339 timestamp at its instant.
// Anything else is null (the route answers 400).
function sinceInstantOf(input: string): number | null {
  const text = input.trim();
  const dateOnly = parseDateBound(text);
  if (dateOnly) return Date.parse(`${dateOnly}T00:00:00Z`);
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(text);
  if (!m || !parseDateBound(m[1]!)) return null;
  if (Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4] ?? 0) > 59) return null;
  const offset = m[6]!.toUpperCase();
  const tz = offset === "Z" || offset.includes(":") ? offset : `${offset.slice(0, 3)}:${offset.slice(3)}`;
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4] ?? "00"}${m[5] ? `.${m[5]}` : ""}${tz}`);
  return Number.isFinite(ms) ? ms : null;
}

function updatedOnOrAfter(updatedAt: string, sinceMs: number): boolean {
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) && ms >= sinceMs;
}

// The pubid-scheme slug form (relaton#441): "/"-joined segments parse back
// to the identifier structurally (engine-free), and the identifier's
// canonical render runs the standard resolution chain. A slug of an
// unregistered flavor (nist, ieee — see slug_registry) answers null like
// any other miss. The resolver lives in lib/resolve (getDocumentBySlug).

const keyRoute = createRoute({
  method: "get",
  path: "/v3/documents/{key}",
  request: {
    params: z.object({ key: z.string().min(1) }),
    query: z.object({
      format: z.enum(["json", "xml", "yaml", "bibtex", "ris", "csl-json"]).optional().openapi({
        description: "The representation of the record: `json` (default), `xml` (the stored bibdata XML), `yaml`, or a citation export — `bibtex`, `ris`, `csl-json`. An explicit format overrides the Accept header.",
      }),
      flavor: z.string().min(1).optional().openapi({
        description: "Select a specific publisher realization (ISO 690 manifestation) of a jointly published work, e.g. `iso` or `iec`",
      }),
      publication_date_before: z.string().optional().openapi({
        description: "Publication date upper bound (exclusive, YYYY-MM-DD); selects the newest edition of the key published before this date",
      }),
      publication_date_after: z.string().optional().openapi({
        description: "Publication date lower bound (inclusive, YYYY-MM-DD)",
      }),
    }),
  },
  responses: {
    200: { description: "The document in the negotiated representation: JSON (`application/json`, the default), Relaton XML (`application/relaton+xml`, `application/xml`), YAML (`application/yaml`, `application/x-yaml`), or a citation export — BibTeX (`application/x-bibtex`), RIS (`text/x-research-info-systems`), CSL-JSON (`application/vnd.citationstyles.csl+json`), also selectable with `?format=`. The response carries `Vary: Accept`; BibTeX/RIS/CSL-JSON set `Content-Disposition` as a download. The JSON representation carries `availability` — `open` | `preview` | `commercial` | `unknown`, the same flavour class the `/v3/documents/facets` facet and the `/v3/search` filter count — and `access`, the places the document can be obtained: the record's own normalised link (`role: publisher`, or `reseller` for a resold designation), any recorded preview link (`role: preview`), and the other realizations of the same work (co-publisher editions, and the authorised reseller's page for a resold designation, e.g. BSI's page for an ASTM work). A dataset document answers first; a key of a remote namespace (a DOI, behind the remote cache's allowlist) answers the item this API fetched, validated and stored from the upstream, with its provenance headers", content: { "*/*": { schema: z.any() } } },
    304: { description: "Not modified (ETag match)" },
    400: { description: "Invalid publication_date_before/after (not a valid YYYY-MM-DD date)", content: { "application/problem+json": { schema: z.any() } } },
    404: { description: "Unknown key, unknown flavor realization, or no edition in the requested publication date range. An unknown key's 404 carries the dataset horizon of the key's flavor when it parses to one: `X-Relaton-Flavor`, `X-Relaton-Dataset-Last-Modified` (the flavor's last dataset commit), `X-Relaton-Dataset-Indexed-At`, and `X-Relaton-Negative: authoritative | provisional` — `authoritative` when the key is dated and its edition year predates the dataset horizon (the 404 is then `Cache-Control: public, max-age=300`), `provisional` otherwise; none of these on a remote-cache negative (`X-Relaton-Cache: negative`). A remote-cached key answers 404 here too — a source-confirmed miss, or a namespace this deployment does not parse", content: { "application/problem+json": { schema: z.any() } } },
    406: { description: "XML requested but no bibdata XML is stored (or the answer is a synthesized all-parts/undated/date-range representation), or an Accept header names only types this route cannot serve (anything outside application/relaton+xml, application/xml, application/yaml, application/x-yaml, application/x-bibtex, text/x-research-info-systems, application/vnd.citationstyles.csl+json, application/json)", content: { "application/problem+json": { schema: z.any() } } },
    503: { description: "The remote cache is enabled for this key's namespace, nothing is stored for it, and the upstream could not answer. Retry after Retry-After", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const batchRoute = createRoute({
  method: "post",
  path: "/v3/documents/batch",
  request: {
    body: {
      content: {
        "application/json": {
          schema: BatchDocumentsRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description:
        "One result per query, in request order: the found record (its stored model JSON in `record`, or the rendered text in `content` for the yaml and citation-export formats) with its key, flavor, availability, access links (JSON), generation and matching lane; `not_found` (checked, no record); `deferred` for a cold remote-cache key (DOI, ISBN) the per-request fetch budget of 8 left for the next request (`reason: \"remote_fetch_budget\"`, `retryable: true`) or whose upstream could not answer the fetch (`reason: \"remote_upstream_unavailable\"`, `retryable: true`); or `error` for a query whose options are invalid (the other queries still answer). A query carries GET /v3/documents/{key} parity options: `flavor`, `publication_date_before`/`after` and `all_parts`. Many lookups in one request share one D1 batch of index probes and parallel body reads instead of one round trip per key.",
      content: { "application/json": { schema: BatchDocumentsResponseSchema } },
    },
    400: { description: "Malformed body: queries missing, empty, malformed or over the 100-query limit", content: { "application/problem+json": { schema: z.any() } } },
    422: { description: "`select` given with a format other than json", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const realizationsRoute = createRoute({
  method: "get",
  path: "/v3/documents/{key}/realizations",
  request: {
    params: z.object({ key: z.string().min(1) }),
  },
  responses: {
    200: {
      description: "ISO 690 Work → Manifestations: every publisher realization (e.g. ISO vs IEC) of the jointly published document",
      content: { "application/json": { schema: z.any() } },
    },
    404: { description: "Unknown key", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const collectionRoute = createRoute({
  method: "get",
  path: "/v3/documents",
  request: {
    query: z.object({
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      flavor: z.string().optional(),
      year: z.coerce.number().int().optional(),
      doctype: z.string().optional(),
      status: z.string().optional(),
      q: z.string().optional().openapi({
        description:
          "Search text. A `q` of 3+ characters matches a substring of the primary identifier or of the title that the result " +
          "shows (the English main title, or the first available title) through the trigram index, and the titles in other " +
          "languages by words through the keyword index (`other_titles`). A shorter `q` matches a substring of the " +
          "identifier, the shown title or an other-language title. An item whose match is in an other-language title " +
          "carries `highlight` — the matched title with the matched words in `<mark>` (relaton-api-js#369).",
      }),
    }),
  },
  responses: {
    200: {
      description: "A page of documents, key-ordered, with a Link header when more remain",
      content: { "application/json": { schema: z.any() } },
    },
  },
});

const flavorKeysRoute = createRoute({
  method: "get",
  path: "/v3/documents/keys",
  request: {
    query: z.object({
      flavor: z.string().min(1),
      limit: z.coerce.number().int().min(1).max(50_000).optional(),
      cursor: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: "Every document key of a flavor, key-ordered, in large pages, with the live total (relaton-api-js#215). Each key resolves at /v3/documents/{key}.",
      content: { "application/json": { schema: z.any() } },
    },
    304: { description: "Not modified (ETag match)" },
    400: { description: "Missing flavor or limit out of range", content: { "application/problem+json": { schema: z.any() } } },
    404: { description: "Unknown flavor", content: { "application/problem+json": { schema: z.any() } } },
    422: { description: "Invalid cursor", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const flavorsRoute = createRoute({
  method: "get",
  path: "/v3/flavors",
  responses: {
    200: {
      description: "Per-flavor coverage. `ingest: false` marks a dataset a combined one supersedes (its indexed_at is frozen by decision, not stale)",
      content: { "application/json": { schema: z.any() } },
    },
  },
});

const updatesRoute = createRoute({
  method: "get",
  path: "/v3/updates",
  request: {
    query: z.object({
      since: z.string().optional().openapi({
        description: "Only record sets whose updated_at is on/after this point: YYYY-MM-DD (UTC day start) or a full ISO 8601 timestamp",
      }),
    }),
  },
  responses: {
    200: {
      description: "Per-flavor last update: updated_at is the dataset's own last-update date (manifest `generated`) when recorded, else indexed_at",
      content: { "application/json": { schema: z.any() } },
    },
    304: { description: "Not modified (ETag match)" },
    400: { description: "Invalid since (not a valid YYYY-MM-DD date or ISO timestamp)", content: { "application/problem+json": { schema: z.any() } } },
  },
});

// Atom update feeds (#319): the /v3/updates stream as Atom 1.0, fleet-wide
// and per flavor, with a per-query watch URL — `?q=` is resolved by the same
// parser /v3/resolve uses (a designation, a prefix, a keyword) and narrows
// the feed to the flavours the query reaches. Short edge cache; no secrets
// in URLs.
const updatesAtomRoute = createRoute({
  method: "get",
  path: "/v3/updates.atom",
  request: {
    query: z.object({
      q: z.string().optional().openapi({
        description: "Watch query — a designation (`ASTM D638`), a prefix (`ASTM`) or a keyword — resolved by the /v3/resolve parser; the feed keeps the flavours the query reaches",
      }),
      since: z.string().optional().openapi({
        description: "Only record sets whose updated_at is on/after this point: YYYY-MM-DD (UTC day start) or a full ISO 8601 timestamp",
      }),
    }),
  },
  responses: {
    200: {
      description: "Atom 1.0 feed: one entry per flavour's dataset update (id, title, updated, link, summary). A `q=` watch feed is the same stream narrowed to the flavours the query resolves to",
      content: { "application/atom+xml": { schema: z.any() } },
    },
    400: { description: "Invalid since, or blank / over-long q", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const flavorUpdatesAtomRoute = createRoute({
  method: "get",
  path: "/v3/flavors/{flavor}/updates.atom",
  request: {
    params: z.object({ flavor: z.string().min(1) }),
    query: z.object({
      q: z.string().optional().openapi({ description: "Watch query — narrows the flavour's feed to the flavours the query resolves to" }),
      since: z.string().optional().openapi({ description: "Only record sets whose updated_at is on/after this point" }),
    }),
  },
  responses: {
    200: {
      description: "Atom 1.0 feed of one flavour's dataset update (one entry)" ,
      content: { "application/atom+xml": { schema: z.any() } },
    },
    400: { description: "Invalid since, or blank / over-long q", content: { "application/problem+json": { schema: z.any() } } },
    404: { description: "Unknown flavor", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const versionRoute = createRoute({
  method: "get",
  path: "/v3/version",
  responses: {
    200: { description: "Release and model versions", content: { "application/json": { schema: z.any() } } },
  },
});

const graphRoute = createRoute({
  method: "get",
  path: "/v3/documents/{key}/graph",
  request: {
    params: z.object({ key: z.string().min(1) }),
    query: z.object({
      depth: z.coerce.number().int().min(1).max(4).optional(),
      types: z.string().optional(),
    }),
  },
  responses: {
    200: { description: "The relation graph around the document: nodes (resolved documents and external targets) and typed edges", content: { "application/json": { schema: z.any() } } },
    404: { description: "Unknown key", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const chainRoute = createRoute({
  method: "get",
  path: "/v3/citations/{key}/chain",
  request: {
    params: z.object({ key: z.string().min(1) }),
  },
  responses: {
    200: { description: "The edition chain: the document, its ancestors and its descendants along the structural relation types, date-ordered", content: { "application/json": { schema: z.any() } } },
    404: { description: "Unknown key", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const facetsRoute = createRoute({
  method: "get",
  path: "/v3/documents/facets",
  request: {
    query: z.object({
      q: z.string().optional(),
      flavor: z.string().optional(),
      year: z.coerce.number().int().optional(),
      doctype: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: "Per-field value counts for the current query — the drill-down filters. `availability` counts the three documented levels and `unknown` over the rows the other facets cover (a flavour class: `open` freely downloadable, `preview` a free preview link is recorded, `commercial` purchase required, `unknown` no recorded evidence)",
      content: { "application/json": { schema: z.any() } },
    },
  },
});

export const v3Routes = new OpenAPIHono<AppEnv>();

// The Workers edge-cache key of a GET: the request URL with its query
// parameters sorted, so equivalent spellings share one cache entry. An
// optional version pins the contract the answer was produced under.
function edgeCacheKey(url: string, version?: string): Request {
  const canonical = new URL(url);
  canonical.searchParams.sort();
  if (version) canonical.searchParams.set("v", version);
  return new Request(canonical.toString(), { method: "GET" });
}


const resolveRoute = createRoute({
  method: "get",
  path: "/v3/resolve",
  request: { query: ResolveQuerySchema },
  responses: {
    200: {
      description: "The pubid parse of `q` and its ranked candidate records - discovery aids, never an authoritative answer (relaton#535); a Link header while the ranked list has more",
      content: { "application/json": { schema: ResolveResponseSchema } },
    },
    400: { description: "Missing or blank q, or an unknown flavor", content: { "application/problem+json": { schema: z.any() } } },
    422: { description: "Malformed cursor", content: { "application/problem+json": { schema: z.any() } } },
  },
});

// Resolve answers change only when the index does; a short shared cache
// absorbs repeated lookups without pinning a stale answer for long.
const RESOLVE_CACHE = "public, max-age=300";
const EDGE_HIT_TIMING = 'edge;desc="hit"';
const PROBE_HEADER = "x-relaton-probe";

v3Routes.openapi(
  resolveRoute,
  async (c) => {
    const q = c.req.valid("query");
    if (q.flavor && !RESOLVE_FLAVORS.has(q.flavor)) {
      return problem(c, 400, "Bad Request", `unknown flavor: ${q.flavor}`);
    }
    const rawCursor = decodeCursor(q.cursor);
    const offset = rawCursor === null ? 0 : /^\d+$/.test(String(rawCursor)) ? Number(rawCursor) : undefined;
    if (rawCursor === undefined || offset === undefined) {
      return problem(c, 422, "Unprocessable Content", "cursor is not a valid token");
    }
    const edge = (caches as unknown as { default: Cache }).default;
    const cacheKey = edgeCacheKey(c.req.url);
    try {
      const hit = await edge.match(cacheKey);
      if (hit) {
        const served = new Response(hit.body, hit);
        served.headers.set("X-Relaton-Cache", "hit");
        served.headers.set("Server-Timing", EDGE_HIT_TIMING);
        return served;
      }
    } catch { /* cache unavailable in this runtime — answer from D1 */ }
    const limit = q.limit ?? 10;
    const timings = timingsFor(c.req.raw);
    const result = await resolveId(c.env.DB, q.q, {
      flavor: q.flavor ?? null,
      limit,
      offset,
      timings,
    });
    // The contract suite's probes (hourly, fixed inputs) carry this header
    // so they never top the grammar-miss report.
    if (!result.parse_ok && offset === 0 && !c.req.header(PROBE_HEADER)) {
      recordGrammarMiss(c.env, q.q, result.reason ?? "no_grammar", q.flavor ?? null);
    }
    const headers: Record<string, string> = {
      "Cache-Control": RESOLVE_CACHE,
      "X-Relaton-Cache": "miss",
      "Server-Timing": timings.serverTiming(),
    };
    if (result.next_cursor) {
      const next = new URL(c.req.url);
      next.searchParams.set("cursor", result.next_cursor);
      next.searchParams.set("limit", String(limit));
      headers.Link = `<${next.pathname}${next.search}>; rel="next"`;
    }
    const res = c.json(result, 200, headers);
    try {
      c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
    } catch { /* no execution context — skip caching */ }
    return res;
  },
  (result, c) => {
    if (!result.success) {
      return problem(c, 400, "Bad Request", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    }
  },
);

const FACETS_CACHE = "public, max-age=120";

v3Routes.openapi(facetsRoute, async (c) => {
  const q = c.req.valid("query");
  // A `q`-less facet answer changes only on ingest: a short edge window
  // serves repeats without touching D1 (relaton-api-js#384). A `q` answer
  // keeps its uncached path.
  const cacheable = q.q === undefined;
  const edge = (caches as unknown as { default: Cache }).default;
  const cacheKey = edgeCacheKey(c.req.url);
  if (cacheable) {
    try {
      const hit = await edge.match(cacheKey);
      if (hit) {
        const headers: Record<string, string> = {};
        hit.headers.forEach((value, name) => { headers[name] = value; });
        headers["X-Relaton-Cache"] = "hit";
        headers["Server-Timing"] = EDGE_HIT_TIMING;
        return c.json(await hit.json(), 200, headers);
      }
    } catch { /* cache unavailable in this runtime — answer from D1 */ }
  }
  // A `q`-less facet answer is served from the materialised facet cells
  // (migration 0029, relaton-api-js#359): the cells of the filter aggregate
  // to the same facets the group-bys below produce, reading a few thousand
  // rows instead of the whole projection per dimension. A schema without the
  // cells table falls through to the group-bys.
  if (cacheable) {
    const cells = await readFacetCells(c.env.DB, {
      ...(q.flavor ? { flavor: q.flavor } : {}),
      ...(q.year ? { year: q.year } : {}),
      ...(q.doctype ? { doctype: q.doctype } : {}),
    });
    if (cells) {
      const headers: Record<string, string> = { "Cache-Control": FACETS_CACHE, "X-Relaton-Cache": "miss" };
      const res = c.json({ facets: aggregateFacetCells(cells) }, 200, headers);
      try {
        c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
      } catch { /* no execution context — skip caching */ }
      return res;
    }
  }
  const conditions: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (v: string | number): string => `?${binds.push(v)}`;
  if (q.flavor) conditions.push(`flavor = ${bind(q.flavor)}`);
  if (q.year) conditions.push(`year = ${bind(q.year)}`);
  if (q.doctype) conditions.push(`doctype = ${bind(q.doctype)}`);
  if (q.q) conditions.push(textCondition(q.q, bind, "documents_search"));
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const withWhere = conditions.length ? `${where} AND` : "WHERE";
  const facetStmt = (column: string) => c.env.DB.prepare(
    `SELECT ${column} AS value, COUNT(*) AS n FROM documents_search ${withWhere} ${column} IS NOT NULL GROUP BY +${column} ORDER BY n DESC LIMIT 15`,
  ).bind(...binds);
  // The flavor facet is cut to 15, but the availability facet is a fold of
  // every flavour present (a flavour class, lib/availability) — one group-by
  // answers both. All four group-bys run in one D1 batch (relaton-api-js#384).
  const [publisherRes, doctypeRes, yearsRes, flavorRes] = await c.env.DB.batch<{ value: string | number; n: number }>([
    facetStmt("publisher"),
    facetStmt("doctype"),
    facetStmt("year"),
    c.env.DB.prepare(
      `SELECT flavor AS value, COUNT(*) AS n FROM documents_search ${withWhere} flavor IS NOT NULL GROUP BY +flavor ORDER BY n DESC`,
    ).bind(...binds),
  ]);
  const publisher = publisherRes?.results ?? [];
  const doctype = doctypeRes?.results ?? [];
  const years = yearsRes?.results ?? [];
  const flavorCounts = (flavorRes?.results ?? []) as { value: string; n: number }[];
  const headers: Record<string, string> = cacheable ? { "Cache-Control": FACETS_CACHE, "X-Relaton-Cache": "miss" } : {};
  const res = c.json({
    facets: {
      publisher,
      doctype,
      flavor: flavorCounts.slice(0, 15),
      year: years,
      availability: availabilityFacet(flavorCounts),
    },
  }, 200, headers);
  if (cacheable) {
    try {
      c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
    } catch { /* no execution context — skip caching */ }
  }
  return res;
});

v3Routes.openapi(
  flavorKeysRoute,
  async (c) => {
    const q = c.req.valid("query");
    const limit = q.limit ?? 10_000;
    const cursor = decodeCursor(q.cursor);
    if (cursor === undefined) {
      return problem(c, 422, "Unprocessable Content", "cursor is not a valid token");
    }

    const listing = await listFlavorKeys(c.env.DB, { flavor: q.flavor, cursor, limit });
    if (!listing) return problem(c, 404, "Not Found", `unknown flavor: ${q.flavor}`);
    const { keys, total } = listing;

    const hasMore = keys.length > limit;
    const page = keys.slice(0, limit);
    const nextCursor = hasMore && page.length ? encodeCursor(page[page.length - 1]!) : null;
    const body = JSON.stringify({ keys: page, next_cursor: nextCursor, total });
    const etag = await etagOf(body);
    const headers: Record<string, string> = { ETag: etag, "Cache-Control": RESOLVE_CACHE };
    if (nextCursor) {
      const next = new URL(c.req.url);
      next.searchParams.set("cursor", nextCursor);
      next.searchParams.set("limit", String(limit));
      headers.Link = `<${next.pathname}${next.search}>; rel="next"`;
    }
    if (ifNoneMatchSatisfied(c.req.header("If-None-Match"), etag)) {
      return c.body(null, 304, headers);
    }
    return c.body(body, 200, { ...headers, "content-type": JSON_TYPE });
  },
  (result, c) => {
    if (!result.success) {
      return problem(c, 400, "Bad Request", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    }
  },
);

v3Routes.openapi(realizationsRoute, async (c) => {
  const { key } = c.req.valid("param");
  const keyText = decodeURIComponent(key);
  const work = await resolveDocumentByKey(c.env.DB, keyText, normKey(keyText), parseSlugRender(keyText), c.env.BUCKET)
    ?? await getRealizationByDocid(c.env.DB, keyText, c.env.BUCKET);
  if (!work) return problem(c, 404, "Not Found", `unknown key ${keyText}`);

  const realizations = await listRealizations(c.env.DB, work.key, work.flavor);
  return c.json({
    work: work.key,
    primary_flavor: work.flavor,
    count: realizations.length,
    realizations,
  });
});

v3Routes.openapi(keyRoute, async (c) => {
  const { key } = c.req.valid("param");
  const { format, flavor: requestedFlavor, publication_date_before: beforeRaw, publication_date_after: afterRaw } = c.req.valid("query");
  const keyText = decodeURIComponent(key);

  let range: DateRange | null = null;
  if (beforeRaw !== undefined || afterRaw !== undefined) {
    const before = beforeRaw === undefined ? null : parseDateBound(beforeRaw);
    if (beforeRaw !== undefined && before === null) {
      return problem(c, 400, "Bad Request", `publication_date_before is not a valid YYYY-MM-DD date: ${beforeRaw}`);
    }
    const after = afterRaw === undefined ? null : parseDateBound(afterRaw);
    if (afterRaw !== undefined && after === null) {
      return problem(c, 400, "Bad Request", `publication_date_after is not a valid YYYY-MM-DD date: ${afterRaw}`);
    }
    range = { before, after };
  }

  // The edge alias (relaton-api-js#388): the version-stamped cache key needs
  // the record's indexedAt, so a cache hit used to cost a D1 lookup (and an
  // R2 body read) before the cache was consulted. The pointer keyed by the
  // request URL and the negotiated representation holds the version-stamped
  // key, so a warm GET/HEAD answers with zero D1 queries; it expires after
  // DOC_ALIAS_CACHE, the version stamp handling re-ingests.
  const edge = (caches as unknown as { default: Cache }).default;
  const aliasedType = negotiate(c.req.header("Accept"), format);
  const aliasKey = aliasedType ? docAliasCacheKey(c.req.url, aliasedType) : null;
  if (aliasKey && (c.req.method === "GET" || c.req.method === "HEAD")) {
    try {
      const pointer = await readDocAliasPointer(edge, aliasKey);
      // The pointer is valid only while its flavour epoch still matches: an
      // ingest bumps the epoch, so a pointer minted before it falls through
      // to the D1 path and the fresh record.
      const fresh = pointer !== null && pointer.epoch === await currentFlavorEpoch(pointer.flavor, edge);
      const hit = fresh ? await edge.match(new Request(pointer.target, { method: "GET" })) : null;
      if (hit) {
        const etag = hit.headers.get("ETag")!;
        const caching: Record<string, string> = { ETag: etag, "Cache-Control": IMMUTABLE, "X-Relaton-Cache": "hit" };
        for (const name of ["X-Relaton-Flavor", "X-Relaton-Realizations", "Link", "Vary"]) {
          const value = hit.headers.get(name);
          if (value) caching[name] = value;
        }
        if (ifNoneMatchSatisfied(c.req.header("If-None-Match"), etag)) return c.body(null, 304, caching);
        if (c.req.method === "HEAD") return c.body(null, 200, caching);
        const cachedHeaders: Record<string, string> = {};
        hit.headers.forEach((value, name) => {
          if (!["content-encoding", "content-length", "content-type", "x-relaton-cache"].includes(name)) cachedHeaders[name] = value;
        });
        cachedHeaders["X-Relaton-Cache"] = "hit";
        return encodedResponse(c, await hit.text(), aliasedType!, cachedHeaders);
      }
    } catch { /* cache unavailable in this runtime — resolve through D1 */ }
  }

  const variants: string[] = [];
  let xmlAvailable = true;
  let doc: StorageV2Doc | null = null;
  let primaryFlavor: string | null = null;
  let prefetchedExact: Awaited<ReturnType<typeof getDocumentWithExactRealizations>>["exactRows"] | undefined;
  const timings = timingsFor(c.req.raw);

  // All-parts query: the synthesized aggregate record of the base family
  // (relaton-api-js#300). The gem's cache key renders "... (all parts)".
  const allPartsBase = allPartsBaseOf(keyText);
  if (allPartsBase !== null) {
    const aggregate = await resolveAllPartsDocument(c.env.DB, allPartsBase, c.env.BUCKET, {
      flavorHint: requestedFlavor ?? null,
      range,
    });
    if (!aggregate) return problem(c, 404, "Not Found", `unknown all-parts key ${keyText}`);
    if (requestedFlavor && requestedFlavor !== aggregate.flavor) {
      return problem(c, 404, "Not Found", `no ${requestedFlavor} realization for ${keyText}`);
    }
    doc = aggregate;
    primaryFlavor = aggregate.flavor;
    prefetchedExact = [];
    variants.push("allparts");
    xmlAvailable = false;
    if (range) {
      doc = { ...doc, data: applyPublicationDateFilter(doc.data, range) };
      variants.push(`range:${range.before ?? ""}:${range.after ?? ""}`);
    }
  } else {
    if (range) {
      // Publication date range: select the edition among the key's family
      // lane and apply filter_item_by_date (relaton-api-js#300).
      const selected = await resolveDocumentByDateRange(c.env.DB, keyText, range, requestedFlavor ?? null, c.env.BUCKET);
      if (!selected) {
        return problem(c, 404, "Not Found", `no edition of ${keyText} in the requested publication date range`);
      }
      doc = selected;
      primaryFlavor = selected.flavor;
      if (requestedFlavor && selected.flavor !== requestedFlavor) {
        doc = await getRealization(c.env.DB, selected.key, requestedFlavor, c.env.BUCKET);
        if (!doc) return problem(c, 404, "Not Found", `no ${requestedFlavor} realization for ${selected.key}`);
      }
      doc = { ...doc, data: applyPublicationDateFilter(doc.data, range) };
      variants.push(`range:${range.before ?? ""}:${range.after ?? ""}`);
      xmlAvailable = false;
    } else {
      // Fast path: canonical Work key PK lookup + exact realization rows in one
      // D1 batch (1 round-trip instead of 2); only check publisher-qualified
      // realization docids and alias/slug fallbacks on miss (relaton-api-js#241, #246).
      const { doc: direct, exactRows } = await getDocumentWithExactRealizations(c.env.DB, keyText, c.env.BUCKET, timings);
      if (direct) {
        primaryFlavor = direct.flavor;
        prefetchedExact = exactRows;
        if (requestedFlavor) {
          doc = requestedFlavor === direct.flavor ? direct : await getRealization(c.env.DB, direct.key, requestedFlavor, c.env.BUCKET);
          if (!doc) return problem(c, 404, "Not Found", `no ${requestedFlavor} realization for ${direct.key}`);
          if (doc.key !== direct.key) prefetchedExact = undefined;
        } else {
          doc = direct;
        }
      } else {
        if (!doc) {
          // The miss path's independent lanes run together (relaton-api-js#382),
          // and the dataset horizon the 404 carries (relaton-api-js#354) runs
          // alongside them instead of after the remote check (relaton-api-js#394):
          // the qualified-realization docid, the key fallbacks, the undated
          // lane, the all-parts aggregate and the horizon. Precedence is
          // unchanged: realization docid, key fallbacks, undated, all-parts.
          // The fast path above already missed the canonical key, so the key
          // lane starts at its fallback batch (no second PK lookup).
          const horizonP = timings.measure("horizon", () =>
            datasetHorizon(c.env.DB, keyText, requestedFlavor ?? null, timings));
          // A lane hit returns without awaiting the horizon; observe its
          // rejection here so only the 404 path sees it.
          void horizonP.catch(() => {});
          const [qualified, work, undatedDoc, aggregate] = await timings.measure("miss", () =>
            Promise.all([
              requestedFlavor
                ? Promise.resolve(null)
                : getRealizationByDocid(c.env.DB, keyText, c.env.BUCKET, timings),
              resolveDocumentByKeyFallback(
                c.env.DB, keyText, normKey(keyText), parseSlugRender(keyText), c.env.BUCKET, timings,
              ),
              // A bare (undated) key whose editions sit in the undated lane —
              // a flavour whose records carry no undated identifier (GB) —
              // answers as its newest edition (relaton-api-js#349); the
              // undated transformation below serves the most-recent-reference
              // form.
              resolveUndatedDocument(c.env.DB, keyText, requestedFlavor ?? null, c.env.BUCKET, timings),
              // A bare code of a multi-part family whose records are all parts
              // (GB/T 15843) answers as the family's all-parts aggregate
              // (relaton-api-js#349).
              resolveAllPartsDocument(c.env.DB, keyText, c.env.BUCKET, {
                flavorHint: requestedFlavor ?? null,
                timings,
              }),
            ]));
          if (qualified) {
            doc = qualified;
          } else if (work) {
            primaryFlavor = work.flavor;
            if (requestedFlavor) {
              doc = requestedFlavor === work.flavor ? work : await getRealization(c.env.DB, work.key, requestedFlavor, c.env.BUCKET);
              if (!doc) return problem(c, 404, "Not Found", `no ${requestedFlavor} realization for ${work.key}`);
            } else {
              doc = work;
            }
          } else if (undatedDoc) {
            primaryFlavor = undatedDoc.flavor;
            doc = requestedFlavor && requestedFlavor !== undatedDoc.flavor
              ? await getRealization(c.env.DB, undatedDoc.key, requestedFlavor, c.env.BUCKET)
              : undatedDoc;
            if (!doc) return problem(c, 404, "Not Found", `no ${requestedFlavor} realization for ${undatedDoc.key}`);
          } else if (aggregate) {
            doc = aggregate;
            primaryFlavor = aggregate.flavor;
            prefetchedExact = [];
            variants.push("allparts");
            xmlAvailable = false;
          }
          if (!doc) {
            // No dataset document: the remote cache may hold this identity
            // (and may fetch it now), else the key is unknown as before.
            const remote = await remoteDocumentResponse(
              c,
              keyText,
              negotiate(c.req.header("Accept"), format),
              requestedFlavor ?? null,
            );
            if (remote) return remote;
            // The miss is an answer about the dataset generation that
            // answered, not a bare world-negative (relaton-api-js#354): the
            // horizon headers say which generation and whether the dataset's
            // holdings for the key's edition year are complete.
            const horizon = await horizonP;
            const serverTiming = timings.serverTiming();
            return problem(c, 404, "Not Found", `unknown key ${keyText}`, {
              ...horizonHeaders(horizon),
              ...(serverTiming ? { "Server-Timing": serverTiming } : {}),
            });
          }
        }
      }
    }

    // Undated query: serve the most-recent-reference form when the query key
    // names the undated identity but the stored record is a dated edition.
    if (await isUndatedQuery(keyText, doc)) {
      doc = { ...doc, data: await mostRecentReferenceData(doc.data, doc.flavor) };
      variants.push("undated");
      xmlAvailable = false;
    }
  }

  const variant = variants.length ? variants.join("+") : null;
  const realizations = variants.includes("allparts")
    ? []
    : await listRealizations(c.env.DB, doc.key, primaryFlavor ?? doc.flavor, prefetchedExact);
  const realizationHeaders: Record<string, string> = { "X-Relaton-Flavor": doc.flavor, Vary: "Accept" };
  if (realizations.length > 1) {
    realizationHeaders["X-Relaton-Realizations"] = realizations.map((r) => r.flavor).join(",");
    const alts = realizations
      .filter((r) => r.flavor !== doc!.flavor)
      .map((r) => `<${r.href}>; rel="alternate"; title="${r.flavor} realization"`);
    if (alts.length) realizationHeaders.Link = alts.join(", ");
  }
  // Atom discovery (#319): the flavour's update feed and a watch URL for
  // this document, alongside the realization alternates.
  const origin = new URL(c.req.url).origin;
  const atomLinks = [
    `<${origin}/v3/flavors/${encodeURIComponent(doc.flavor)}/updates.atom>; rel="alternate"; type="application/atom+xml"; title="${doc.flavor} updates"`,
    `<${origin}/v3/updates.atom?q=${encodeURIComponent(doc.key)}>; rel="alternate"; type="application/atom+xml"; title="watch this document"`,
  ];
  realizationHeaders.Link = [realizationHeaders.Link, ...atomLinks].filter(Boolean).join(", ");

  const type = negotiate(c.req.header("Accept"), format);
  if (!type) {
    return problem(c, 406, "Not Acceptable", `cannot serve Accept: ${c.req.header("Accept")}`);
  }

  const cacheKeyOf = (doc_: StorageV2Doc, type_: string, variant_: string | null): Request => {
    const url = new URL(c.req.url);
    url.pathname = `/v3/documents/${encodeURIComponent(doc_.key)}`;
    url.search = "";
    url.searchParams.set("fl", doc_.flavor);
    url.searchParams.set("v", doc_.indexedAt);
    url.searchParams.set("f", type_);
    url.searchParams.set("r", String(realizations.length));
    if (variant_) url.searchParams.set("t", variant_);
    return new Request(url.toString(), { method: "GET" });
  };

  if (c.req.method === "GET" || c.req.method === "HEAD") {
    try {
      const hit = await edge.match(cacheKeyOf(doc, type, variant));
      if (hit) {
        const etag = hit.headers.get("ETag")!;
        const vary = varyOf(type);
        const caching = { ETag: etag, "Cache-Control": IMMUTABLE, "X-Relaton-Cache": "hit", ...realizationHeaders, Vary: vary };
        if (ifNoneMatchSatisfied(c.req.header("If-None-Match"), etag)) return c.body(null, 304, caching);
        if (c.req.method === "HEAD") return c.body(null, 200, caching);
        const cachedHeaders: Record<string, string> = {};
        hit.headers.forEach((value, name) => {
          if (!["content-encoding", "content-length", "content-type", "x-relaton-cache"].includes(name)) cachedHeaders[name] = value;
        });
        for (const [hk, hv] of Object.entries(realizationHeaders)) cachedHeaders[hk] = hv;
        cachedHeaders.Vary = vary;
        cachedHeaders["X-Relaton-Cache"] = "hit";
        return encodedResponse(c, await hit.text(), type, cachedHeaders);
      }
    } catch { /* cache unavailable in this runtime — build normally */ }
  }

  // A citation export is a download: the file name is the record's own key
  // slug, the same name the record page and the collection downloads give.
  const exportFormat = exportFormatOfMediaType(type);
  const representationHeaders: Record<string, string> = exportFormat
    ? { "Content-Disposition": `attachment; filename="${exportFilename(exportFormat, doc.key)}"` }
    : {};

  let body: string;
  if (type === XML_TYPE) {
    if (!xmlAvailable) {
      return problem(c, 406, "Not Acceptable", `no bibdata XML stored for ${doc.key}`);
    }
    const obj = await c.env.BUCKET.get(blobKeyOf(doc.flavor, doc.file));
    if (!obj) {
      return problem(c, 406, "Not Acceptable", `no bibdata XML stored for ${doc.key}`);
    }
    body = await obj.text();
  } else if (type === YAML_TYPE) {
    body = yamlOf(doc.data);
  } else if (exportFormat) {
    // The exports derive from the stored record, so they answer for every
    // variant (all-parts, undated, date-range) exactly as JSON does.
    body = renderExport(doc.data, exportFormat);
  } else {
    // The JSON representation carries the availability/access metadata
    // (relaton-api-js#322): `availability` is the flavour class the facet
    // and the search filter count, `access` the record's own normalised
    // link plus every recorded realization of the Work (co-publisher and
    // reseller pages, the recorded preview link).
    const access = await accessLinksFor(c.env.DB, c.env.BUCKET, doc, realizations);
    body = JSON.stringify({ ...doc.data, availability: availabilityOf(doc.flavor), access });
  }

  const etag = await etagOf(body);
  const storedHeaders = { "Content-Type": type, ETag: etag, "Cache-Control": IMMUTABLE, ...realizationHeaders, ...representationHeaders, Vary: varyOf(type) };
  const caching = { ETag: etag, "Cache-Control": IMMUTABLE, "X-Relaton-Cache": "miss", ...realizationHeaders, ...representationHeaders, Vary: varyOf(type) };
  if (ifNoneMatchSatisfied(c.req.header("If-None-Match"), etag)) {
    return c.body(null, 304, caching);
  }
  if (c.req.method === "HEAD") {
    try {
      const versionedKey = cacheKeyOf(doc, type, variant);
      c.executionCtx.waitUntil(edge.put(versionedKey, new Response(body, {
        headers: storedHeaders,
      })));
      if (aliasKey) {
        const pointerKey = aliasKey;
        const pointerFlavor = doc.flavor;
        c.executionCtx.waitUntil((async () => {
          const pointer = {
            target: versionedKey.url,
            flavor: pointerFlavor,
            epoch: await currentFlavorEpoch(pointerFlavor, edge),
          };
          await edge.put(pointerKey, new Response(JSON.stringify(pointer), {
            headers: { "Content-Type": "application/json", "Cache-Control": DOC_ALIAS_CACHE },
          }));
        })());
      }
    } catch { /* no execution context — skip caching */ }
    return c.body(null, 200, caching);
  }
  const served = await encodedResponse(c, body, type, { ...caching, "X-Relaton-Cache": "miss" });
  try {
    const versionedKey = cacheKeyOf(doc, type, variant);
    c.executionCtx.waitUntil(edge.put(versionedKey, new Response(body, {
      headers: storedHeaders,
    })));
    if (aliasKey) {
      const pointerKey = aliasKey;
      const pointerFlavor = doc.flavor;
      c.executionCtx.waitUntil((async () => {
        const pointer = {
          target: versionedKey.url,
          flavor: pointerFlavor,
          epoch: await currentFlavorEpoch(pointerFlavor, edge),
        };
        await edge.put(pointerKey, new Response(JSON.stringify(pointer), {
          headers: { "Content-Type": "application/json", "Cache-Control": DOC_ALIAS_CACHE },
        }));
      })());
    }
  } catch { /* no execution context — skip caching */ }
  return served;
}, (result, c) => {
  if (!result.success) {
    return problem(c, 400, "Bad Request", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
});

// Batch document fetch: many queries in, one result per query in request
// order. The lookups share one D1 batch of index probes and parallel body
// reads (lib/batch_lookup), so a client building a bibliography does not
// fan out one HTTP request and one D1 round trip per reference.
v3Routes.openapi(batchRoute, async (c) => {
  const body = c.req.valid("json");
  const format = body.format ?? "json";
  if (body.select && format !== "json") {
    return problem(c, 422, "Unprocessable Content", "select applies to format=json only");
  }
  // The access links read the realization and sibling records of every found
  // document; a JSON batch includes them on request only (`access: true`).
  const includeAccess = format === "json" && body.access === true;
  const matches = await lookupDocumentsBatch(c.env.DB, c.env.BUCKET, body.queries);
  // A query the dataset missed that names a remote identity (a DOI, an ISBN)
  // is answered from the remote cache: stored entries answer freely, the
  // first cold keys of the request fetch from the upstream (lib/remote/lookup).
  // Option-selected misses (all-parts, date ranges) and invalid queries never
  // reach the remote cache, as on GET.
  let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  try {
    const execution = c.executionCtx;
    waitUntil = (promise) => execution.waitUntil(promise);
  } catch { /* no execution context — skip background work */ }
  const remote = await lookupRemoteDocuments(
    c.env,
    matches.filter((match) => match.status === "not_found" && match.remoteEligible !== false).map((match) => match.query),
    waitUntil ? { waitUntil } : {},
  );
  let found = 0;
  let notFound = 0;
  let deferredCount = 0;
  let errors = 0;
  // Access links read the realization rows and sibling bodies of each found
  // Work; bounded in flight so a 100-query batch does not fan out all at once.
  const ACCESS_CONCURRENCY = 16;
  const results = await mapPool(matches, ACCESS_CONCURRENCY, async (match, index) => {
    if (match.status === "error") {
      errors += 1;
      return { query: match.query, status: "error" as const, error: match.error };
    }
    let hit: {
      key: string;
      flavor: string;
      indexedAt: string;
      data: Record<string, unknown>;
      matchedBy: string;
      primaryFlavor?: string;
      allParts?: boolean;
    } | null = null;
    if (match.status === "found") {
      hit = {
        key: match.doc.key, flavor: match.doc.flavor, indexedAt: match.doc.indexedAt,
        data: match.doc.data, matchedBy: match.matchedBy,
        ...(match.primaryFlavor ? { primaryFlavor: match.primaryFlavor } : {}),
        ...(match.allParts ? { allParts: true } : {}),
      };
    } else if (match.remoteEligible !== false) {
      const doc = remote.docs.get(match.query);
      const options = batchQueryOf(body.queries[index]!);
      const trimmed = match.query.trim();
      if (doc && (!options.flavor || options.flavor === doc.flavor)) {
        hit = { key: doc.key, flavor: doc.flavor, indexedAt: doc.indexedAt, data: doc.data, matchedBy: "remote" };
      } else if (!doc) {
        // A cold remote key the fetch budget left for the next request
        // (`remote_fetch_budget`), or one fetched within the budget whose
        // upstream could not answer — a transient failure or a rejected
        // payload (`remote_upstream_unavailable`, the GET 503 cases): neither
        // was checked, so neither is a miss. A `flavor` that the key's
        // namespace cannot carry answers not_found as GET does.
        const reason = remote.deferred.has(trimmed)
          ? "remote_fetch_budget" as const
          : remote.unavailable.has(trimmed)
            ? "remote_upstream_unavailable" as const
            : null;
        if (reason) {
          let flavorEligible = !options.flavor;
          if (!flavorEligible) {
            const resolved = await resolveRemoteKey(c.env, match.query);
            flavorEligible = Boolean(resolved && resolved.adapter.flavorOf(resolved.key.identifier) === options.flavor);
          }
          if (flavorEligible) {
            deferredCount += 1;
            return { query: match.query, status: "deferred" as const, reason, retryable: true };
          }
        }
      }
    }
    if (!hit) {
      notFound += 1;
      return { query: match.query, status: "not_found" as const };
    }
    found += 1;
    const item = {
      query: match.query,
      status: "found" as const,
      key: hit.key,
      flavor: hit.flavor,
      matched_by: hit.matchedBy,
      indexed_at: hit.indexedAt,
      availability: availabilityOf(hit.flavor),
    };
    if (format === "json") {
      const data = hit.data;
      const record = body.select
        ? Object.fromEntries(
          body.select
            .filter((field) => Object.prototype.hasOwnProperty.call(data, field))
            .map((field) => [field, data[field]]),
        )
        : data;
      if (!includeAccess) return { ...item, record };
      const docForAccess: StorageV2Doc = { key: hit.key, flavor: hit.flavor, file: "", data, indexedAt: hit.indexedAt };
      const realizations = hit.allParts
        ? []
        : await listRealizations(c.env.DB, hit.key, hit.primaryFlavor ?? hit.flavor);
      const access = await accessLinksFor(c.env.DB, c.env.BUCKET, docForAccess, realizations);
      return { ...item, access, record };
    }
    const content = format === "yaml" ? yamlOf(hit.data) : renderExport(hit.data, format);
    return { ...item, content };
  });
  return c.json({
    results,
    summary: { total: results.length, found, not_found: notFound, deferred: deferredCount, errors },
  }, 200);
}, (result, c) => {
  if (!result.success) {
    return problem(c, 400, "Bad Request", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
});

// The key-ordered document listing is the other hot read (the `q=` text
// search complements the ranked search); a short edge window serves repeats
// without touching D1.
const LIST_CACHE = "public, max-age=120";

v3Routes.openapi(collectionRoute, async (c) => {
  const q = c.req.valid("query");
  const limit = q.limit ?? 25;
  const cursor = decodeCursor(q.cursor);
  if (cursor === undefined) {
    return problem(c, 422, "Unprocessable Content", "cursor is not a valid token");
  }
  const edge = (caches as unknown as { default: Cache }).default;
  const cacheKey = edgeCacheKey(c.req.url);
  try {
    const hit = await edge.match(cacheKey);
    if (hit) {
      const served = new Response(hit.body, hit);
      served.headers.set("X-Relaton-Cache", "hit");
      served.headers.set("Server-Timing", EDGE_HIT_TIMING);
      return served;
    }
  } catch { /* cache unavailable in this runtime — answer from D1 */ }

  const filters = { cursor, limit, flavor: q.flavor, year: q.year ?? null, doctype: q.doctype, status: q.status };
  const timings = timingsFor(c.req.raw);
  const text = q.q;
  const rows = await timings.measure("search", () => text
    ? searchCollectionByText(c.env.DB, { ...filters, q: text }, timings)
    : searchCollectionPages(c.env.DB, filters, timings));

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);

  // A match in another-language title shows the title that matched
  // (relaton-api-js#369): the keyword index's snippet of other_titles.
  const otherHighlights = text ? await otherTitlesHighlights(c.env.DB, text, page.map((r) => r.key)) : new Map<string, string>();
  const items = page.map((r) => ({
    key: r.key,
    flavor: r.flavor,
    docid: r.docid ?? null,
    title: r.title ?? null,
    ...(otherHighlights.has(r.key) ? { highlight: otherHighlights.get(r.key) } : {}),
    api: `/v3/documents/${encodeURIComponent(r.key)}`,
  }));

  type FuzzyRow = {
    key: string; flavor: string; docid: string; title: string;
    year: number | null; doctype: string | null; status: string | null; highlight: string;
  };
  let fuzzy: { key: string; flavor: string; docid: string; title: string | null; highlight: string }[] = [];
  if (text && items.length < limit && canFuzzyLaneAddRecords(text, cursor)) {
    // The lane is an unordered, unfiltered scan (see collectionFuzzyQuery):
    // the scope is applied here, so a scoped query never answers with hits
    // from another flavor, year, doctype or status.
    const fuzzyQuery = collectionFuzzyQuery(text, limit * 2);
    const fuzzyMatches = await timings.measure("trigram", () => c.env.DB.prepare(fuzzyQuery.sql)
      .bind(...fuzzyQuery.binds).all<FuzzyRow>());
    timings.d1(fuzzyMatches);
    const seen = new Set(items.map((i) => i.key));
    fuzzy = (fuzzyMatches.results ?? [])
      .filter((m) => !seen.has(m.key))
      .filter((m) => (!q.flavor || m.flavor === q.flavor)
        && (q.year === undefined || m.year === q.year)
        && (!q.doctype || m.doctype === q.doctype)
        && (!q.status || m.status === q.status))
      .slice(0, limit)
      .map((m) => ({ key: m.key, flavor: m.flavor, docid: m.docid, title: m.title, highlight: m.highlight }));
  }

  const headers: Record<string, string> = {
    "Cache-Control": LIST_CACHE,
    "X-Relaton-Cache": "miss",
    "Server-Timing": timings.serverTiming(),
  };
  if (hasMore && page.length) {
    const next = new URL(c.req.url);
    next.searchParams.set("cursor", encodeCursor(page[page.length - 1]!.key));
    next.searchParams.set("limit", String(limit));
    headers.Link = `<${next.pathname}${next.search}>; rel="next"`;
  }
  const res = c.json(
    { items, fuzzy_hits: fuzzy, next_cursor: hasMore ? encodeCursor(page[page.length - 1]!.key) : null },
    200,
    headers,
  );
  try {
    c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
  } catch { /* no execution context — skip caching */ }
  return res;
});

// Flavor coverage is polled constantly (clients pick a flavor and check
// freshness) and changes only on ingest; a short edge window keeps that
// read off D1.
const FLAVORS_CACHE = "public, max-age=120";

interface FlavorV2Row {
  flavor: string;
  repo: string;
  last_modified: string | null;
  indexed_at: string;
  doc_count: number;
}

// flavors_v2 rows (flavor-ordered) with each flavor's index generation
// marker from the meta table, and whether the fleet still ingests the
// dataset: `ingest:<flavor> = 'false'` is a dataset a combined one
// supersedes (relaton/relaton-support configs.yml), which the sweep never
// re-ingests - so its indexed_at is frozen by decision, not by a missed
// wave. Reported, because a frozen row with no marker reads as a stale
// flavor (relaton-api-js#311).
async function flavorsWithSha(db: D1Database): Promise<(FlavorV2Row & { index_sha256: string | null; ingest: boolean })[]> {
  const { results } = await db.prepare(
    "SELECT flavor, repo, last_modified, indexed_at, doc_count FROM flavors_v2 ORDER BY flavor",
  ).all<FlavorV2Row>();
  const { results: markers } = await db.prepare(
    "SELECT key, value FROM meta WHERE key LIKE 'index_sha256:%' OR key LIKE 'ingest:%'",
  ).all<{ key: string; value: string }>();
  const shaOf = new Map<string, string>();
  const retired = new Set<string>();
  for (const row of markers ?? []) {
    if (row.key.startsWith("index_sha256:")) shaOf.set(row.key.slice("index_sha256:".length), row.value);
    else if (row.key.startsWith("ingest:") && row.value === "false") retired.add(row.key.slice("ingest:".length));
  }
  return (results ?? []).map((row) => ({
    ...row,
    index_sha256: shaOf.get(row.flavor) ?? null,
    // A flavor with no marker is ingested: only an explicit `ingest: false`
    // retires a dataset.
    ingest: !retired.has(row.flavor),
  }));
}

v3Routes.openapi(flavorsRoute, async (c) => {
  const edge = (caches as unknown as { default: Cache }).default;
  const cacheKey = edgeCacheKey(c.req.url);
  try {
    const hit = await edge.match(cacheKey);
    if (hit) {
      return c.json(await hit.json<{ flavors: unknown[] }>(), 200, { "Cache-Control": FLAVORS_CACHE, "X-Relaton-Cache": "hit" });
    }
  } catch { /* cache unavailable in this runtime — answer from D1 */ }
  const flavors = await flavorsWithSha(c.env.DB);
  const res = c.json({ flavors }, 200, { "Cache-Control": FLAVORS_CACHE, "X-Relaton-Cache": "miss" });
  try {
    c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
  } catch { /* no execution context — skip caching */ }
  return res;
});

// When each record set was last updated: updated_at is the dataset's own
// last-update date (stamped from the machine index's `generated`), falling
// back to indexed_at for rows ingested before that stamp existed. A short
// shared cache plus conditional requests keeps this cheap to poll.
const UPDATES_CACHE = "public, max-age=60";

v3Routes.openapi(updatesRoute, async (c) => {
  const q = c.req.valid("query");
  const since = q.since === undefined ? null : sinceInstantOf(q.since);
  if (q.since !== undefined && since === null) {
    return problem(c, 400, "Bad Request", `since is not a valid YYYY-MM-DD date or ISO timestamp: ${q.since}`);
  }
  const flavors = (await flavorsWithSha(c.env.DB))
    .map((row) => ({
      flavor: row.flavor,
      repo: row.repo,
      doc_count: row.doc_count,
      updated_at: row.last_modified ?? row.indexed_at,
      indexed_at: row.indexed_at,
      index_sha256: row.index_sha256,
      ingest: row.ingest,
    }))
    .filter((f) => since === null || updatedOnOrAfter(f.updated_at, since));
  // generated_at is the answer's clock, not the data: the ETag covers the
  // flavor list alone so a repeat conditional request still answers 304.
  const etag = await etagOf(JSON.stringify(flavors));
  const headers: Record<string, string> = { ETag: etag, "Cache-Control": UPDATES_CACHE };
  if (ifNoneMatchSatisfied(c.req.header("If-None-Match"), etag)) {
    return c.body(null, 304, headers);
  }
  const body = JSON.stringify({ generated_at: new Date().toISOString(), flavors });
  return c.body(body, 200, { ...headers, "content-type": JSON_TYPE });
});

// The Atom update feeds (#319): the same per-flavour update rows as
// /v3/updates, rendered as Atom 1.0. A `q=` watch is resolved with the same
// parser /v3/resolve uses (identifier pin, slug, then text lanes) and keeps
// the flavours its candidates reach; a watch that reaches nothing is a
// valid empty feed. Short edge cache like the listing.
const ATOM_TYPE = "application/atom+xml; charset=utf-8";
const ATOM_CACHE = "public, max-age=120";

async function watchFlavors(db: D1Database, q: string): Promise<Set<string>> {
  const result = await resolveId(db, q, { limit: 25 });
  const flavors = new Set<string>();
  if (result.parse_ok && result.flavor) flavors.add(result.flavor);
  for (const candidate of result.candidates) {
    flavors.add(candidate.flavor);
    for (const realization of candidate.realizations ?? []) flavors.add(realization);
  }
  return flavors;
}

async function updatesAtomResponse(
  c: any,
  opts: { flavor: string | null; q: string | undefined; since: string | undefined },
): Promise<Response> {
  const edge = (caches as unknown as { default: Cache }).default;
  const cacheKey = edgeCacheKey(c.req.url);
  try {
    const hit = await edge.match(cacheKey);
    if (hit) {
      const served = new Response(hit.body, hit);
      served.headers.set("X-Relaton-Cache", "hit");
      return served;
    }
  } catch { /* cache unavailable in this runtime — answer from D1 */ }

  const sinceMs = opts.since === undefined ? null : sinceInstantOf(opts.since);
  if (opts.since !== undefined && sinceMs === null) {
    return problem(c, 400, "Bad Request", `since is not a valid YYYY-MM-DD date or ISO timestamp: ${opts.since}`);
  }
  const q = opts.q?.trim() ?? "";
  if (opts.q !== undefined && (q === "" || q.length > 200)) {
    return problem(c, 400, "Bad Request", "q must be 1-200 characters");
  }

  const rows = (await flavorsWithSha(c.env.DB)).map((row) => ({
    ...row,
    updated_at: row.last_modified ?? row.indexed_at,
  }));
  let flavors = rows;
  if (opts.flavor !== null) {
    flavors = flavors.filter((row) => row.flavor === opts.flavor);
    if (!flavors.length) return problem(c, 404, "Not Found", `unknown flavor: ${opts.flavor}`);
  }
  if (q) {
    const watched = await watchFlavors(c.env.DB, q);
    flavors = flavors.filter((row) => watched.has(row.flavor));
  }
  if (sinceMs !== null) flavors = flavors.filter((row) => updatedOnOrAfter(row.updated_at, sinceMs));
  flavors.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.flavor.localeCompare(b.flavor));

  const origin = new URL(c.req.url).origin;
  const entries = flavors.map((row) => ({
    id: `${origin}/v3/flavors/${encodeURIComponent(row.flavor)}/updates.atom`,
    title: `${row.flavor} — ${row.doc_count} documents`,
    updated: row.updated_at,
    link: `${origin}/v3/documents?flavor=${encodeURIComponent(row.flavor)}`,
    summary: `${row.doc_count} documents; dataset updated ${row.updated_at}; indexed ${row.indexed_at}`
      + (row.index_sha256 ? `; index ${row.index_sha256.slice(0, 12)}` : "")
      + (row.ingest ? "" : "; retired (superseded dataset)"),
  }));
  const feedUrl = new URL(c.req.url).toString();
  const title = opts.flavor !== null
    ? `Relaton API — ${opts.flavor} updates`
    : q ? `Relaton API — updates matching ${q}` : "Relaton API — dataset updates";
  const body = renderAtomFeed({
    id: feedUrl,
    title,
    self: feedUrl,
    alternateJson: opts.flavor !== null ? `${origin}/v3/flavors` : `${origin}/v3/updates`,
    updated: entries[0]?.updated ?? new Date().toISOString(),
    entries,
  });
  const res = c.body(body, 200, { "Content-Type": ATOM_TYPE, "Cache-Control": ATOM_CACHE, "X-Relaton-Cache": "miss" });
  try {
    c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
  } catch { /* no execution context — skip caching */ }
  return res;
}

v3Routes.openapi(updatesAtomRoute, async (c) => {
  const q = c.req.valid("query");
  return updatesAtomResponse(c, { flavor: null, q: q.q, since: q.since });
});

v3Routes.openapi(flavorUpdatesAtomRoute, async (c) => {
  const { flavor } = c.req.valid("param");
  const q = c.req.valid("query");
  return updatesAtomResponse(c, { flavor: decodeURIComponent(flavor), q: q.q, since: q.since });
});

v3Routes.openapi(versionRoute, async (c) => {
  const release = c.env.API_VERSION ?? "dev";
  const relaton = (await c.env.DB.prepare(`SELECT value FROM meta WHERE key = 'relaton_version'`).first<{ value: string }>())?.value ?? "data-repos";
  return c.json({ release, relaton });
});

// --- status (relaton-api-js#190) -------------------------------------------
// One cheap probe answers whether reads are servable: while a D1 import
// runs, any read fails with the import marker — the same classifier the
// error path uses, so /v3/status and a 503 tell consumers the same story.
const statusRoute = createRoute({
  method: "get",
  path: "/v3/status",
  responses: {
    200: {
      description: "Reads servable",
      content: { "application/json": { schema: z.any() } },
    },
    503: {
      description: "An ingest import is running; retry after the interval in Retry-After",
      content: { "application/problem+json": { schema: z.any() } },
    },
  },
});

v3Routes.openapi(statusRoute, async (c) => {
  try {
    await c.env.DB.prepare("SELECT key FROM documents_search LIMIT 1").first();
    return c.json({
      status: "ok",
      service: "relaton-api",
      release: c.env.API_VERSION ?? "dev",
      // Blue-green read isolation (relaton-api-js#190): which database the
      // DB binding currently serves, and the lane state. The flip script
      // keeps both in step with the worker binding.
      db: c.env.LIVE_DB_ID ?? null,
      bluegreen: c.env.BLUEGREEN ?? "off",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isRetryableReadError(message)) {
      return c.json(retryableReadProblem(message), 503, {
        "Retry-After": String(RETRY_AFTER_SECONDS),
        "content-type": "application/problem+json",
      });
    }
    throw err;
  }
});


// --- citation graph ----------------------------------------------------

// The structural relation types that carry edition semantics. The cites
// family is noise for a graph walk.
const STRUCTURAL_TYPES = ["amends", "updates", "corrigends", "adoptedFrom", "derivedFrom"];

type GraphNode = { key: string; flavor: string; docid: string; title: string | null; year: number | null };
type GraphEdge = { from: string; type: string; to: string; external?: boolean };

const LOOKUP_BIND_CHUNK = 90;

type SearchRow = { key: string; flavor: string; docid: string | null; title: string | null; year: number | null };

function graphNode(row: SearchRow): GraphNode {
  return { key: row.key, flavor: row.flavor, docid: row.docid ?? "", title: row.title, year: row.year };
}

function lookupForms(reference: string): string[] {
  const norm = normKey(reference);
  return [...new Set([norm, norm.replace(/-/g, "")])].filter((form) => form.length > 0);
}

type LookupRow = SearchRow & { lookup: string };

function recordsByLookupKey(db: D1Database, references: string[]): D1PreparedStatement[] {
  return bindChunks([...new Set(references.flatMap(lookupForms))]).map((forms) =>
    db.prepare(
      `SELECT k.key AS lookup, s.key, s.flavor, s.docid, s.title, s.year
       FROM doc_keys AS k JOIN documents_search AS s ON s.key = k.document
       WHERE k.key IN (${placeholders(forms)}) ORDER BY s.key`,
    ).bind(...forms));
}

function addLookupMatches(resolved: Map<string, GraphNode>, references: string[], rows: LookupRow[]): void {
  const byLookup = new Map<string, GraphNode>();
  for (const row of rows) {
    if (!byLookup.has(row.lookup)) byLookup.set(row.lookup, graphNode(row));
  }
  for (const reference of references) {
    if (resolved.has(reference)) continue;
    const node = lookupForms(reference).map((form) => byLookup.get(form)).find(Boolean);
    if (node) resolved.set(reference, node);
  }
}

function bindChunks(values: string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < values.length; i += LOOKUP_BIND_CHUNK) chunks.push(values.slice(i, i + LOOKUP_BIND_CHUNK));
  return chunks;
}

function placeholders(values: string[]): string {
  return values.map(() => "?").join(",");
}

function recordsByKey(db: D1Database, keys: string[]): D1PreparedStatement {
  return db.prepare(
    `SELECT key, flavor, docid, title, year FROM documents_search WHERE key IN (${placeholders(keys)}) ORDER BY key`,
  ).bind(...keys);
}

function recordsByPrimaryDocid(db: D1Database, docids: string[]): D1PreparedStatement {
  return db.prepare(
    `SELECT s.key, s.flavor, s.docid, s.title, s.year
     FROM identifiers AS i JOIN documents_search AS s ON s.key = i.document
     WHERE i.raw IN (${placeholders(docids)}) AND s.docid = i.raw ORDER BY s.key`,
  ).bind(...docids);
}

async function resolveDocids(
  db: D1Database,
  keys: string[],
  docids: string[],
  timings?: PhaseTimings,
): Promise<Map<string, GraphNode>> {
  const out = new Map<string, GraphNode>();
  const keyList = [...new Set(keys.filter((k) => k.length > 0))];
  const docidList = [...new Set(docids.filter((d) => d.length > 0))];
  if (!keyList.length && !docidList.length) return out;
  const exactLookups = [
    ...bindChunks(keyList).map((chunk) => recordsByKey(db, chunk)),
    ...bindChunks(docidList).map((chunk) => recordsByPrimaryDocid(db, chunk)),
  ];
  const results = await db.batch<SearchRow>([...exactLookups, ...recordsByLookupKey(db, docidList)]);
  timings?.d1(results);
  const matches = results.slice(0, exactLookups.length);
  const lookupMatches = results.slice(exactLookups.length) as D1Result<LookupRow>[];
  const nodes = matches.flatMap((match) => match.results ?? []).map(graphNode);
  for (const node of nodes) out.set(node.key, node);
  for (const node of nodes) {
    if (node.docid && !out.has(node.docid)) out.set(node.docid, node);
  }
  addLookupMatches(out, docidList, lookupMatches.flatMap((match) => match.results ?? []));

  const searched = new Set(docidList);
  const unresolvedKeys = keyList.filter((key) => !out.has(key) && !searched.has(key));
  const keyLookups = recordsByLookupKey(db, unresolvedKeys);
  if (keyLookups.length) {
    const keyMatches = await db.batch<LookupRow>(keyLookups);
    timings?.d1(keyMatches);
    addLookupMatches(out, unresolvedKeys, keyMatches.flatMap((match) => match.results ?? []));
  }
  return out;
}

function incomingRelations(db: D1Database, key: string, docid: string): D1PreparedStatement {
  return db.prepare(
    "SELECT document, type FROM relations WHERE target = ?1 OR target IN (SELECT key FROM doc_keys WHERE document = ?2)",
  ).bind(docid, key);
}

async function walkGraph(
  db: D1Database,
  rootKey: string,
  rootDocid: string,
  depth: number,
  types: string[] | null,
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[]; externals: string[] }> {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const externals = new Set<string>();
  const visited = new Set<string>([rootKey]);
  let frontier: { key: string; docid: string }[] = [{ key: rootKey, docid: rootDocid }];
  const isWanted = (type: string) => !types || types.includes(type);

  for (let level = 0; level < depth && frontier.length; level++) {
    const results = await db.batch(frontier.flatMap((f) => [
      db.prepare("SELECT type, target FROM relations WHERE document = ?").bind(f.key),
      incomingRelations(db, f.key, f.docid),
    ]));

    const outgoing: GraphEdge[] = [];
    const incoming: GraphEdge[] = [];
    frontier.forEach((f, i) => {
      const out = (results[i * 2]?.results ?? []) as { type: string; target: string }[];
      const inc = (results[i * 2 + 1]?.results ?? []) as { document: string; type: string }[];
      for (const r of out) {
        if (r.target && isWanted(r.type)) outgoing.push({ from: f.key, type: r.type, to: r.target });
      }
      for (const r of inc) {
        if (isWanted(r.type)) incoming.push({ from: r.document, type: r.type, to: f.key });
      }
    });

    const references = [
      ...outgoing.map((e) => e.to),
      ...incoming.map((e) => e.from).filter((key) => !visited.has(key)),
    ];
    const resolved = await resolveDocids(db, references, outgoing.map((e) => e.to));
    const recordKey = (reference: string) => resolved.get(reference)?.key ?? reference;
    for (const edge of [...outgoing, ...incoming]) {
      const placed = { from: recordKey(edge.from), type: edge.type, to: recordKey(edge.to) };
      const edgeKey = `${placed.from}|${placed.type}|${placed.to}`;
      if (!edges.has(edgeKey)) edges.set(edgeKey, placed);
    }

    frontier = [];
    for (const reference of new Set(references)) {
      const node = resolved.get(reference);
      if (!node) {
        if (!visited.has(reference)) externals.add(reference);
        continue;
      }
      if (!nodes.has(node.key)) nodes.set(node.key, node);
      if (visited.has(node.key)) continue;
      visited.add(node.key);
      frontier.push({ key: node.key, docid: node.docid });
    }
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()], externals: [...externals] };
}

v3Routes.openapi(graphRoute, async (c) => {
  const { key } = c.req.valid("param");
  const { depth, types } = c.req.valid("query");
  const keyText = decodeURIComponent(key);
  const doc = await resolveDocumentKey(c.env.DB, keyText, normKey(keyText));
  if (!doc) return problem(c, 404, "Not Found", `unknown key ${keyText}`);

  const docid = (await c.env.DB.prepare(
    "SELECT docid FROM documents_search WHERE key = ?",
  ).bind(doc.key).first<{ docid: string }>())?.docid ?? "";

  const typeList = types ? types.split(",").map((t) => t.trim()).filter(Boolean) : null;
  const graph = await walkGraph(c.env.DB, doc.key, docid, depth ?? 2, typeList);
  return c.json({
    root: { key: doc.key, flavor: doc.flavor },
    depth: depth ?? 2,
    nodes: graph.nodes,
    edges: graph.edges,
    external: graph.externals,
  });
});

v3Routes.openapi(chainRoute, async (c) => {
  const { key } = c.req.valid("param");
  const keyText = decodeURIComponent(key);
  const doc = await resolveDocumentKey(c.env.DB, keyText, normKey(keyText));
  if (!doc) return problem(c, 404, "Not Found", `unknown key ${keyText}`);

  const docid = (await c.env.DB.prepare(
    "SELECT docid FROM documents_search WHERE key = ?",
  ).bind(doc.key).first<{ docid: string }>())?.docid ?? "";

  const graph = await walkGraph(c.env.DB, doc.key, docid, 4, ["amends", "updates", "corrigends"]);
  const seen = new Set<string>();
  const chain = [
    { key: doc.key, docid, year: null },
    ...graph.nodes
      .filter((n) => !seen.has(n.key) && seen.add(n.key))
      .map((n) => ({ key: n.key, docid: n.docid, year: n.year })),
  ].sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999));
  return c.json({ root: { key: doc.key }, chain });
});

// --- ranked search (epic #175, issue #179) -------------------------------
// Hybrid retrieval under the published rank contract
// (docs/search-rank-contract.md, lib/rank): the identifier pin, then a
// weighted reciprocal-rank fusion of the keyword (FTS5 bm25), trigram and
// semantic (Vectorize) lanes. /v3/documents stays the key-ordered listing;
// this is the relevance-ordered surface. Each item carries its rank per
// lane, so the order explains itself.

// The document URL per export format: what a search hit needs to point a
// client at a citation file without knowing the query parameter (#317).
const DOCUMENT_EXPORT_FORMATS = ["bibtex", "ris", "csl-json", "xml", "yaml"] as const;

function documentLinks(key: string): { api: string; exports: Record<string, string> } {
  const api = `/v3/documents/${encodeURIComponent(key)}`;
  const exports: Record<string, string> = {};
  for (const format of DOCUMENT_EXPORT_FORMATS) exports[format] = `${api}?format=${format}`;
  return { api, exports };
}

const searchRoute = createRoute({
  method: "get",
  path: "/v3/search",
  request: {
    query: z.object({
      q: z.string().min(1),
      flavor: z.string().optional(),
      doctype: z.string().optional(),
      status: z.string().optional(),
      year: z.coerce.number().int().optional(),
      availability: z.enum(AVAILABILITY_VALUES).optional().openapi({
        description: "Only documents of this availability level: `open` (freely downloadable), `preview` (a free preview link is recorded), `commercial` (purchase required), `unknown` (no recorded evidence) — the facet of the same name on /v3/documents/facets",
      }),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      cursor: z.string().optional(),
      semantic: z.enum(["0", "1", "false", "true"]).optional(),
    }),
  },
  responses: {
    200: {
      description: `Relevance-ranked documents under rank contract ${RANK_CONTRACT.version}, with per-lane ranks, a Link header while the ranked window has more. Each item carries \`api\` (the document URL, /v3/documents/{key}), \`exports\` — that URL per export format: bibtex, ris, csl-json, xml, yaml — and \`availability\`. The keyword lane searches docid, title, abstract and the titles in other languages (other_titles, migration 0027); \`highlight\` is the matched text — the keyword lane's other-language title snippet (\`<mark>\` around the matched words) or the trigram lane's docid/title snippet. The \`facets\` carry the keyword-hit counts per flavor, doctype and status, and folded to \`availability\`. The Link header carries the watch feed for the query (\`rel="alternate"; type="application/atom+xml"\`)`,
      content: { "application/json": { schema: z.any() } },
    },
    422: { description: "Blank query or malformed cursor", content: { "application/problem+json": { schema: z.any() } } },
  },
});

// The cursor is an offset inside the ranked window, tagged with the
// contract version: a cursor minted under another contract is refused
// rather than paging a differently-ordered list.
function encodeSearchCursor(offset: number): string {
  return encodeCursor(`${RANK_CONTRACT.version}:${offset}`);
}

function decodeSearchCursor(raw: string | undefined): number | null | undefined {
  if (!raw) return 0;
  const text = decodeCursor(raw);
  const m = typeof text === "string" ? /^(\d+\.\d+\.\d+):(\d+)$/.exec(text) : null;
  if (!m || m[1] !== RANK_CONTRACT.version) return undefined;
  const offset = Number(m[2]);
  return offset < RANK_CONTRACT.window ? offset : null;
}

// A search is the heaviest read the API runs (FTS + trigram + facet +
// identity lanes over the whole corpus). Repeats of a query are served from
// the Workers edge cache for a short window, so a burst of the same search
// never reaches D1 again; a unique query still does. The key carries the
// rank contract version, so a contract change never serves an old ranking.
const SEARCH_CACHE = "public, max-age=120";

v3Routes.openapi(searchRoute, async (c) => {
  const q = c.req.valid("query");
  const text = q.q.trim();
  if (!text) return problem(c, 422, "Unprocessable Content", "q is required");
  const offset = decodeSearchCursor(q.cursor);
  if (offset === undefined) {
    return problem(c, 422, "Unprocessable Content", "cursor is not a valid token for this rank contract");
  }
  const edge = (caches as unknown as { default: Cache }).default;
  const cacheKey = edgeCacheKey(c.req.url, RANK_CONTRACT.version);
  try {
    const hit = await edge.match(cacheKey);
    if (hit) {
      const served = new Response(hit.body, hit);
      served.headers.set("X-Relaton-Cache", "hit");
      served.headers.set("Server-Timing", EDGE_HIT_TIMING);
      return served;
    }
  } catch { /* cache unavailable in this runtime — answer from D1 */ }

  const limit = q.limit ?? 25;
  const bindings = c.env as unknown as { AI?: Ai; VECTORIZE?: VectorizeIndex };
  const semanticEnv = bindings.AI && bindings.VECTORIZE ? { AI: bindings.AI, VECTORIZE: bindings.VECTORIZE } : undefined;
  const timings = timingsFor(c.req.raw);

  const result = offset === null
    ? { items: [], semantic: false, nextOffset: null, facets: {} }
    : await timings.measure("search", () => rankedSearch(c.env.DB, semanticEnv, {
      q: text, flavor: q.flavor, doctype: q.doctype, status: q.status, year: q.year ?? null,
      availability: q.availability,
      semantic: q.semantic === "1" || q.semantic === "true",
      limit, offset,
    }, timings));

  const nextCursor = result.nextOffset === null ? null : encodeSearchCursor(result.nextOffset);
  const headers: Record<string, string> = { "Cache-Control": SEARCH_CACHE, "X-Relaton-Cache": "miss" };
  const serverTiming = timings.serverTiming();
  if (serverTiming) headers["Server-Timing"] = serverTiming;
  if (nextCursor) {
    const next = new URL(c.req.url);
    next.searchParams.set("cursor", nextCursor);
    next.searchParams.set("limit", String(limit));
    headers.Link = `<${next.pathname}${next.search}>; rel="next"`;
  }
  // Atom discovery (#319): every search answer names the watch feed for its
  // own query, so a client can subscribe to "this query" with no account.
  const searchOrigin = new URL(c.req.url).origin;
  const watchLink = `<${searchOrigin}/v3/updates.atom?q=${encodeURIComponent(text)}>; rel="alternate"; type="application/atom+xml"; title="watch this query"`;
  headers.Link = headers.Link ? `${headers.Link}, ${watchLink}` : watchLink;
  const res = c.json({
    rank_contract: RANK_CONTRACT.version,
    q: text,
    semantic: result.semantic,
    items: result.items.map((h) => ({ ...h, ...documentLinks(h.key) })),
    facets: result.facets,
    next_cursor: nextCursor,
  }, 200, headers);
  try {
    c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
  } catch { /* no execution context — skip caching */ }
  return res;
});

// --- timeline (epic #175, issue #178) -------------------------------------
// The edition / amendment / supersedence history, derived from the stored
// relation edges — no new data model, no ingest change. Classification and
// ordering live in lib/timeline; this handler only resolves the documents
// at both ends of every edge.

type TimelineRoot = { key: string; docid: string | null; year: number | null; title: string | null };
type OutgoingRelation = { type: string; target: string };
type IncomingRelation = { document: string; type: string };

interface TimelineSource {
  root: TimelineRoot;
  outgoing: OutgoingRelation[];
  incoming: IncomingRelation[];
}

async function timelineSourceOf(db: D1Database, key: string, timings: PhaseTimings): Promise<TimelineSource | null> {
  const results = await db.batch([
    db.prepare(
      `SELECT d.key, s.docid, s.year, s.title
       FROM documents_v2 AS d LEFT JOIN documents_search AS s ON s.key = d.key WHERE d.key = ?1`,
    ).bind(key),
    db.prepare("SELECT type, target FROM relations WHERE document = ?1").bind(key),
    db.prepare(
      `SELECT document, type FROM relations
       WHERE target = (SELECT NULLIF(docid, '') FROM documents_search WHERE key = ?1)
         OR target IN (SELECT key FROM doc_keys WHERE document = ?1)`,
    ).bind(key),
  ]);
  timings.d1(results);
  const root = results[0]?.results?.[0] as TimelineRoot | undefined;
  if (!root) return null;
  return {
    root,
    outgoing: (results[1]?.results ?? []) as OutgoingRelation[],
    incoming: (results[2]?.results ?? []) as IncomingRelation[],
  };
}

async function findTimelineSource(db: D1Database, keyText: string, timings: PhaseTimings): Promise<TimelineSource | null> {
  const direct = await timelineSourceOf(db, keyText, timings);
  if (direct) return direct;
  const record = await resolveFallbackDocumentKey(db, keyText, normKey(keyText), timings);
  return record ? timelineSourceOf(db, record.key, timings) : null;
}

const timelineRoute = createRoute({
  method: "get",
  path: "/v3/documents/{key}/timeline",
  request: {
    params: z.object({ key: z.string().min(1) }),
  },
  responses: {
    200: { description: "Ordered events: the publication plus every stored relation edge around the document, date-ordered", content: { "application/json": { schema: z.any() } } },
    404: { description: "Unknown key", content: { "application/problem+json": { schema: z.any() } } },
  },
});

v3Routes.openapi(timelineRoute, async (c) => {
  const { key } = c.req.valid("param");
  const keyText = decodeURIComponent(key);
  const edge = (caches as unknown as { default: Cache }).default;
  const cacheKey = edgeCacheKey(c.req.url);
  try {
    const hit = await edge.match(cacheKey);
    if (hit) {
      const served = new Response(hit.body, hit);
      served.headers.set("X-Relaton-Cache", "hit");
      served.headers.set("Server-Timing", EDGE_HIT_TIMING);
      return served;
    }
  } catch { /* cache unavailable in this runtime — answer from D1 */ }

  const timings = timingsFor(c.req.raw);
  const source = await timings.measure("document", () => findTimelineSource(c.env.DB, keyText, timings));
  if (!source) return problem(c, 404, "Not Found", `unknown key ${keyText}`);

  const { root, outgoing, incoming } = source;
  const targets = outgoing.map((relation) => relation.target);
  const references = [...targets, ...incoming.map((relation) => relation.document)];
  const nodes = await timings.measure("nodes", () => resolveDocids(c.env.DB, references, targets, timings));
  const rootNode: TimelineNode = { key: root.key, docid: root.docid ?? "", year: root.year, title: root.title };
  const events = buildTimeline(rootNode, outgoing, incoming, nodes);
  const res = c.json({ root: { key: root.key }, count: events.length, events }, 200, {
    "Cache-Control": LIST_CACHE,
    "X-Relaton-Cache": "miss",
    "Server-Timing": timings.serverTiming(),
  });
  try {
    c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
  } catch { /* no execution context — skip caching */ }
  return res;
});

// --- edition diff (#318) ----------------------------------------------------
// A structured metadata delta between two records — the field changes an
// edition carries (title per type, abstract, dates, status, edition, pages,
// contributors, identifiers, relations, language/script, keywords, ICS) plus
// a human summary. With no `against=` the other side is the previous
// edition, resolved through the edition chain (lib/edition_diff).

const diffRoute = createRoute({
  method: "get",
  path: "/v3/documents/{key}/diff",
  request: {
    params: z.object({ key: z.string().min(1) }),
    query: z.object({
      against: z.string().min(1).optional().openapi({
        description: "The other record to diff against — any key / identifier the document route resolves, in this or any other flavour. An explicit pair is always diffed, related or not. Without it the other side is the previous edition of this document (resolved through the edition chain), and the answer is 404 when there is none",
      }),
    }),
  },
  responses: {
    200: { description: "The structured metadata delta: both sides (key, flavour, docid, year), the stored relation edges between them, a field-sorted `changes` list (scalar fields as before/after, list fields as added/removed) and a human `summary` in the same order", content: { "application/json": { schema: z.any() } } },
    404: { description: "Unknown key on either side, or no previous edition when `against` is omitted", content: { "application/problem+json": { schema: z.any() } } },
    422: { description: "`against` names the same document as the path key — there is nothing to diff", content: { "application/problem+json": { schema: z.any() } } },
  },
});

async function diffSideOf(db: D1Database, doc: StorageV2Doc): Promise<DiffSide> {
  const row = await db.prepare("SELECT docid, year FROM documents_search WHERE key = ?")
    .bind(doc.key).first<{ docid: string | null; year: number | null }>();
  return { key: doc.key, flavor: doc.flavor, docid: row?.docid ?? null, year: row?.year ?? null };
}

v3Routes.openapi(diffRoute, async (c) => {
  const { key } = c.req.valid("param");
  const { against } = c.req.valid("query");
  const keyText = decodeURIComponent(key);
  const doc = await resolveDocumentByKey(c.env.DB, keyText, normKey(keyText), parseSlugRender(keyText), c.env.BUCKET);
  if (!doc) return problem(c, 404, "Not Found", `unknown key ${keyText}`);

  const edge = (caches as unknown as { default: Cache }).default;
  const cacheKey = edgeCacheKey(c.req.url);
  try {
    const hit = await edge.match(cacheKey);
    if (hit) {
      const served = new Response(hit.body, hit);
      served.headers.set("X-Relaton-Cache", "hit");
      served.headers.set("Server-Timing", EDGE_HIT_TIMING);
      return served;
    }
  } catch { /* cache unavailable in this runtime — answer from D1 */ }

  const from = await diffSideOf(c.env.DB, doc);
  let toKey: string;
  if (against !== undefined) {
    const againstText = decodeURIComponent(against);
    const other = await resolveDocumentByKey(c.env.DB, againstText, normKey(againstText), parseSlugRender(againstText), c.env.BUCKET);
    if (!other) return problem(c, 404, "Not Found", `unknown key ${againstText}`);
    if (other.key === doc.key) {
      return problem(c, 422, "Unprocessable Content", `against names the same document: ${doc.key}`);
    }
    toKey = other.key;
  } else {
    const previous = await previousEdition(c.env.DB, from);
    if (!previous) return problem(c, 404, "Not Found", `no previous edition of ${doc.key}`);
    toKey = previous;
  }

  const other = await getDocument(c.env.DB, toKey, c.env.BUCKET);
  if (!other) return problem(c, 404, "Not Found", `unknown key ${toKey}`);
  const to = await diffSideOf(c.env.DB, other);
  const diff = diffRecords(
    { ...from, data: doc.data },
    { ...to, data: other.data },
    await relationBetween(c.env.DB, from, to),
  );
  const res = c.json(diff, 200, { "Cache-Control": LIST_CACHE, "X-Relaton-Cache": "miss" });
  try {
    c.executionCtx.waitUntil(edge.put(cacheKey, res.clone()));
  } catch { /* no execution context — skip caching */ }
  return res;
}, (result, c) => {
  if (!result.success) {
    return problem(c, 400, "Bad Request", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
});

// --- cite (epic #175, issue #177) ------------------------------------------
// Any record (by key or inline) + style → the correct citation string.
// The rendering lives entirely in the relaton-ts renderers — the worker
// adds no rendering logic of its own (the parity laws live there).

const citeRoute = createRoute({
  method: "post",
  path: "/v3/cite",
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            key: z.string().optional(),
            record: z.any().optional(),
            style: z.string().optional(),
            lang: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "The formatted citation", content: { "application/json": { schema: z.any() } } },
    404: { description: "Unknown key", content: { "application/problem+json": { schema: z.any() } } },
    422: { description: "Provide key or record; unknown style", content: { "application/problem+json": { schema: z.any() } } },
  },
});

v3Routes.openapi(citeRoute, async (c) => {
  const { key, record, style: styleRaw, lang } = c.req.valid("json") as {
    key?: string; record?: Record<string, unknown>; style?: string; lang?: string;
  };
  const style = styleRaw ?? "iso690";
  if (!isCiteStyle(style)) {
    return problem(c, 422, "Unprocessable Content", `unsupported style ${style}; expected one of ${CITE_STYLES.join(", ")}`);
  }

  let data: Record<string, unknown> | undefined = record;
  if (!data && key) {
    const keyText = decodeURIComponent(key);
    const doc = await resolveDocumentByKey(c.env.DB, keyText, normKey(keyText), null, c.env.BUCKET);
    if (!doc) return problem(c, 404, "Not Found", `unknown key ${keyText}`);
    data = doc.data;
  }
  if (!data) return problem(c, 422, "Unprocessable Content", "provide a key or an inline record");

  const citation = renderCitation(data, style, lang);
  return c.json({ key: key ?? null, style, lang: lang ?? null, citation });
});

// --- validate (epic #175, issue #182) --------------------------------------
// A draft's references (a list, or a bibliography text with one reference
// per line) → one verdict per reference: parsed, resolved, current,
// superseded, correctly cited. The checks live in lib/validate.

const validateRoute = createRoute({
  method: "post",
  path: "/v3/validate",
  request: {
    query: z.object({ format: z.enum(["json", "markdown"]).optional() }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            references: z.array(z.string()).optional(),
            text: z.string().optional(),
            style: z.string().optional(),
            lang: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "One verdict per reference (parsed, resolved, current, superseded, cited), plus a summary",
      content: {
        "application/json": { schema: z.any() },
        "text/markdown": { schema: z.string() },
      },
    },
    422: { description: "No references; too many references; unknown style", content: { "application/problem+json": { schema: z.any() } } },
  },
});

v3Routes.openapi(validateRoute, async (c) => {
  const { references: list, text, style, lang } = c.req.valid("json") as {
    references?: string[]; text?: string; style?: string; lang?: string;
  };
  const { format } = c.req.valid("query");
  if (style !== undefined && !isCiteStyle(style)) {
    return problem(c, 422, "Unprocessable Content", `unsupported style ${style}; expected one of ${CITE_STYLES.join(", ")}`);
  }
  const references = (list?.length ? list : splitReferences(text ?? ""))
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
  if (references.length === 0) {
    return problem(c, 422, "Unprocessable Content", "provide references (a list) or text (one reference per line)");
  }
  if (references.length > MAX_REFERENCES) {
    return problem(c, 422, "Unprocessable Content", `at most ${MAX_REFERENCES} references per request (got ${references.length})`);
  }

  const report = await validateReferences(c.env.DB, references, c.env.BUCKET, {
    ...(style ? { style } : {}),
    ...(lang ? { lang } : {}),
  });
  const wantsMarkdown = format === "markdown"
    || (format === undefined && /text\/markdown/i.test(c.req.header("accept") ?? ""));
  if (wantsMarkdown) {
    return c.body(reportMarkdown(report), 200, { "content-type": "text/markdown; charset=utf-8" });
  }
  return c.json(report);
});
