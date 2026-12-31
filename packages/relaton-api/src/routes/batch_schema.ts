// Wire schemas of POST /v3/documents/batch: many document lookups in one
// request, one result per query in request order. The OpenAPI document is
// generated from these schemas and the exported types are inferred from
// them, as for GET /v3/resolve (/routes/resolve_schema.ts).
import { z } from "@hono/zod-openapi";
import { AVAILABILITY_VALUES } from "../lib/availability";

/** The most queries one batch request may carry. */
export const BATCH_MAX_QUERIES = 100;

export const BatchQuerySchema = z.string().trim().min(1).max(500);

export const BatchDocumentsRequestSchema = z.object({
  queries: z.array(BatchQuerySchema).min(1).max(BATCH_MAX_QUERIES).openapi({
    description:
      "Document keys or identifier strings (1–100). Each query walks the identity lanes of `GET /v3/documents/{key}`: " +
      "the stored key, a unique publisher-qualified realization docid, the normalised lookup keys (case, spacing and " +
      "hyphen forms), the record's identifiers, the pubid slug form (`iso/is/9001/year-2015`), then the undated lane " +
      "(`ISO 9001` → its newest edition in the most-recent-reference form). A query that names a remote-cache identity " +
      "(a DOI, an ISBN) the dataset misses is answered from the remote cache: stored entries answer freely, and the " +
      "first 8 cold remote queries of a request are fetched from the upstream (as `GET /v3/documents/{key}` would). " +
      "All-parts aggregates and publication-date ranges stay GET-only.",
    example: ["ISO 9001:2015", "IEC 60068-1:2013", "RFC 8446"],
  }),
  format: z.enum(["json", "yaml", "bibtex", "ris", "csl-json"]).optional().openapi({
    description:
      "Representation of each found record: `json` (default) returns `record` (the stored model JSON, optionally " +
      "projected with `select`); `yaml` and the citation exports (`bibtex`, `ris`, `csl-json`) return `content`.",
  }),
  select: z.array(z.string().min(1).max(64)).min(1).max(64).optional().openapi({
    description:
      "Top-level record fields kept in each `json` `record` (a field mask, e.g. `[\"docidentifier\",\"title\",\"date\"]`); " +
      "unlisted fields are omitted. Only valid with `format: json`.",
  }),
}).openapi("BatchDocumentsRequest");

export const BatchMatchKindSchema = z.enum(["key", "lookup", "slug", "docid", "undated", "remote"]).openapi({
  description:
    "How the query was answered: key (stored key), lookup (normalised doc_keys token), slug (pubid slug render), " +
    "docid (record identifier or unique realization docid), undated (an undated identifier — no edition year of its own — " +
    "answered with the newest edition in the most-recent-reference form, as GET /v3/documents/{key} does), " +
    "remote (a DOI or ISBN the dataset does not hold, answered from the remote cache as `GET /v3/documents/{key}` does).",
});

export const BatchDocumentResultSchema = z.object({
  query: z.string().openapi({ description: "The query as sent" }),
  status: z.enum(["found", "not_found"]).openapi({ description: "found: the record is in `record` (or `content`); not_found: no stored record answered" }),
  key: z.string().optional().openapi({ description: "The stored record key (`GET /v3/documents/{key}` serves it)" }),
  flavor: z.string().optional().openapi({ description: "The publishing SDO flavor of the record" }),
  matched_by: BatchMatchKindSchema.optional(),
  indexed_at: z.string().optional().openapi({ description: "The record generation (`documents_v2.indexed_at`)" }),
  availability: z.enum(AVAILABILITY_VALUES).optional().openapi({ description: "The flavour's availability class (open | preview | commercial | unknown)" }),
  record: z.record(z.string(), z.unknown()).optional().openapi({ description: "The stored model JSON (format=json), projected to `select` when given" }),
  content: z.string().optional().openapi({ description: "The rendered representation (format=yaml | bibtex | ris | csl-json)" }),
}).openapi("BatchDocumentResult");

export const BatchDocumentsResponseSchema = z.object({
  results: z.array(BatchDocumentResultSchema).openapi({ description: "One result per query, in request order" }),
  summary: z.object({
    total: z.number().int(),
    found: z.number().int(),
    not_found: z.number().int(),
  }),
}).openapi("BatchDocumentsResponse");

export type BatchDocumentsRequest = z.infer<typeof BatchDocumentsRequestSchema>;
export type BatchMatchKind = z.infer<typeof BatchMatchKindSchema>;
export type BatchDocumentResult = z.infer<typeof BatchDocumentResultSchema>;
export type BatchDocumentsResponse = z.infer<typeof BatchDocumentsResponseSchema>;
