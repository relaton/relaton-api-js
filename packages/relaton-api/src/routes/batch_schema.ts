// Wire schemas of POST /v3/documents/batch: many document lookups in one
// request, one result per query in request order. The OpenAPI document is
// generated from these schemas and the exported types are inferred from
// them, as for GET /v3/resolve (/routes/resolve_schema.ts).
import { z } from "@hono/zod-openapi";
import { AVAILABILITY_VALUES } from "../lib/availability";

/** The most queries one batch request may carry. */
export const BATCH_MAX_QUERIES = 100;

export const BatchQuerySchema = z.string().trim().min(1).max(500).openapi({
  description: "A document key or identifier string — the shorthand of `{ \"query\": … }`.",
});

export const BatchQueryOptionsSchema = z.object({
  query: BatchQuerySchema,
  flavor: z.string().min(1).optional().openapi({
    description:
      "Select a specific publisher realization of the Work (e.g. `iso` or `iec`), as `GET /v3/documents/{key}?flavor=` " +
      "does; a Work without that realization answers not_found.",
  }),
  publication_date_before: z.string().optional().openapi({
    description:
      "Publication date upper bound (exclusive, YYYY-MM-DD): selects the newest edition published before it and applies " +
      "the date filter, as `GET /v3/documents/{key}?publication_date_before=` does. An invalid date is a per-query `error` result.",
  }),
  publication_date_after: z.string().optional().openapi({
    description:
      "Publication date lower bound (inclusive, YYYY-MM-DD), as `GET /v3/documents/{key}?publication_date_after=` does.",
  }),
  all_parts: z.boolean().optional().openapi({
    description:
      "Resolve the synthesized all-parts aggregate of the query's family (the `… (all parts)` record of " +
      "`GET /v3/documents/{key}`); composes with `flavor` and the publication-date bounds as the GET all-parts key does.",
  }),
}).strict().openapi("BatchQueryOptions");

export const BatchQueryItemSchema = z.union([BatchQueryOptionsSchema, BatchQuerySchema]).openapi("BatchQueryItem");

export const BatchDocumentsRequestSchema = z.object({
  queries: z.array(BatchQueryItemSchema).min(1).max(BATCH_MAX_QUERIES).openapi({
    description:
      "Document keys or identifier strings, or per-query options objects (1–100, mixed). Each bare query walks the " +
      "identity lanes of `GET /v3/documents/{key}`: the stored key, a unique publisher-qualified realization docid, the " +
      "normalised lookup keys (case, spacing and hyphen forms), the record's identifiers, the pubid slug form " +
      "(`iso/is/9001/year-2015`), then the undated lane (`ISO 9001` → its newest edition in the most-recent-reference " +
      "form); a bare code of an all-parts family (`GB/T 15843`) answers as its family aggregate. An options object " +
      "carries the GET parity selections for that query: `flavor` (publisher realization), `publication_date_before` / " +
      "`publication_date_after` (publication-date range and date filter) and `all_parts` (the synthesized aggregate, as " +
      "the `… (all parts)` query form also does). A query that names a remote-cache identity (a DOI, an ISBN) the " +
      "dataset misses is answered from the remote cache: stored entries answer freely, and the first 8 cold remote " +
      "queries of a request are fetched from the upstream (as `GET /v3/documents/{key}` would).",
    example: [
      "ISO 9001:2015",
      { query: "ISO 9001", publication_date_before: "2010-01-01" },
      { query: "GB/T 15843", all_parts: true },
      { query: "ISO/IEC DIR 1", flavor: "iec" },
    ],
  }),
  format: z.enum(["json", "yaml", "bibtex", "ris", "csl-json"]).optional().openapi({
    description:
      "Representation of each found record: `json` (default) returns `record` (the stored model JSON, optionally " +
      "projected with `select`, plus the item's `access` links); `yaml` and the citation exports (`bibtex`, `ris`, " +
      "`csl-json`) return `content`.",
  }),
  select: z.array(z.string().min(1).max(64)).min(1).max(64).optional().openapi({
    description:
      "Top-level record fields kept in each `json` `record` (a field mask, e.g. `[\"docidentifier\",\"title\",\"date\"]`); " +
      "unlisted fields are omitted. Only valid with `format: json`.",
  }),
  access: z.boolean().optional().openapi({
    description:
      "Include the `access` links in `json` results — the same list `GET /v3/documents/{key}` returns: the record's " +
      "own page and recorded preview link, and the other realizations of the Work (none for an all-parts aggregate). " +
      "Off by default: each found document reads its realization and sibling records, so a hundred-document JSON " +
      "batch skips them unless asked; a follow-up `GET /v3/documents/{key}` carries the links as well.",
  }),
}).openapi("BatchDocumentsRequest");

export const BatchMatchKindSchema = z.enum(["key", "lookup", "slug", "docid", "undated", "all_parts", "range", "remote"]).openapi({
  description:
    "How the query was answered: key (stored key), lookup (normalised doc_keys token), slug (pubid slug render), " +
    "docid (record identifier or unique realization docid), undated (an undated identifier — no edition year of its own — " +
    "answered with the newest edition in the most-recent-reference form, as GET /v3/documents/{key} does), " +
    "all_parts (the synthesized all-parts aggregate: `all_parts`, a `… (all parts)` query, or a bare family code of an " +
    "all-parts flavour), range (a `publication_date_before`/`after` range selected the edition), " +
    "remote (a DOI or ISBN the dataset does not hold, answered from the remote cache as `GET /v3/documents/{key}` does). " +
    "A `flavor` selection keeps the lane that matched (`key`, `docid`, …).",
});

export const BatchAccessLinkSchema = z.object({
  role: z.enum(["publisher", "reseller", "preview"]),
  url: z.string(),
  flavor: z.string(),
  key: z.string(),
}).openapi("BatchAccessLink");

export const BatchDocumentResultSchema = z.object({
  query: z.string().openapi({ description: "The query as sent" }),
  status: z.enum(["found", "not_found", "deferred", "error"]).openapi({
    description:
      "found: the record is in `record` (or `content`); not_found: the lookup was checked and no record answered (a " +
      "dataset miss with no remote-cache entry, or an upstream-confirmed remote miss); deferred: the lookup could not " +
      "answer now and retrying can — a cold remote-cache key (DOI, ISBN) the per-request remote fetch budget of 8 " +
      "left for the next request (`reason: \"remote_fetch_budget\"`), or a cold key whose upstream could not answer the " +
      "fetch (`reason: \"remote_upstream_unavailable\"`, the GET 503 remote-unavailable cases); error: the query's " +
      "options were invalid (see `error`; the rest of the batch still answers)",
  }),
  error: z.string().optional().openapi({ description: "The per-query option error (status error), e.g. an invalid publication_date_before value" }),
  reason: z.enum(["remote_fetch_budget", "remote_upstream_unavailable"]).optional().openapi({
    description:
      "Why the result is deferred (status deferred): `remote_fetch_budget` — the first 8 cold remote keys of the " +
      "request used the upstream fetch budget, retrying after those are stored answers the rest; " +
      "`remote_upstream_unavailable` — the cold key was fetched within the budget but the upstream could not answer " +
      "(a transient failure or a rejected payload), so the lookup was not checked",
  }),
  retryable: z.boolean().optional().openapi({ description: "True on a deferred result: retrying the same request can answer the key" }),
  key: z.string().optional().openapi({ description: "The stored record key (`GET /v3/documents/{key}` serves it)" }),
  flavor: z.string().optional().openapi({ description: "The publishing SDO flavor of the record" }),
  matched_by: BatchMatchKindSchema.optional(),
  indexed_at: z.string().optional().openapi({ description: "The record generation (`documents_v2.indexed_at`)" }),
  availability: z.enum(AVAILABILITY_VALUES).optional().openapi({ description: "The flavour's availability class (open | preview | commercial | unknown)" }),
  access: z.array(BatchAccessLinkSchema).optional().openapi({
    description:
      "JSON only, when the request sets `access: true`: the places the document can be obtained — the record's own " +
      "page, any recorded preview link, and the other realizations of the same Work — the same `access` list " +
      "`GET /v3/documents/{key}` returns",
  }),
  record: z.record(z.string(), z.unknown()).optional().openapi({ description: "The stored model JSON (format=json), projected to `select` when given" }),
  content: z.string().optional().openapi({ description: "The rendered representation (format=yaml | bibtex | ris | csl-json)" }),
}).openapi("BatchDocumentResult");

export const BatchDocumentsResponseSchema = z.object({
  results: z.array(BatchDocumentResultSchema).openapi({ description: "One result per query, in request order" }),
  summary: z.object({
    total: z.number().int(),
    found: z.number().int(),
    not_found: z.number().int(),
    deferred: z.number().int().openapi({ description: "Cold remote-cache keys the per-request fetch budget deferred, or whose upstream could not answer the fetch (status deferred, retryable); not counted in not_found" }),
    errors: z.number().int().openapi({ description: "Queries with invalid options (status error)" }),
  }),
}).openapi("BatchDocumentsResponse");

export type BatchDocumentsRequest = z.infer<typeof BatchDocumentsRequestSchema>;
export type BatchQueryOptions = z.infer<typeof BatchQueryOptionsSchema>;
export type BatchMatchKind = z.infer<typeof BatchMatchKindSchema>;
export type BatchDocumentResult = z.infer<typeof BatchDocumentResultSchema>;
export type BatchDocumentsResponse = z.infer<typeof BatchDocumentsResponseSchema>;
