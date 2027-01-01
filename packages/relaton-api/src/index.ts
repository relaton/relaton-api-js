import { createApp } from "./app";
import { parseConfig, type RelatonApiConfig } from "./config";

export { createApp } from "./app";
export { parseConfig, RelatonApiConfigSchema } from "./config";
export type { RelatonApiConfig } from "./config";
export type { AppEnv, Env } from "./env";
export { runIngestion } from "./ingest/sync";
// The pubid key derivation ships with the API: consumers deriving lookup
// keys (cloud store clients, the corpus harness) use the same semantics
// the worker does, corpus-pinned against pubid ruby.
export {
  applyUpdateCodes,
  canonicalize,
  detectFlavor,
  parse,
  yearOf,
} from "./pubid/index.ts";
export {
  allPartsKey,
  deriveKeys,
  lastPublisherKey,
  normKey,
  normalizeCode,
  undatedKey,
} from "./pubid/keys.ts";
export type { Identifier, Supplement } from "./pubid/types.ts";
// GET /v3/resolve wire types, inferred from the route's zod schemas (the
// same schemas the OpenAPI document is generated from).
export {
  ResolveCandidateSchema,
  ResolveQuerySchema,
  ResolveResponseSchema,
} from "./routes/resolve_schema.ts";
export type { ResolveCandidate, ResolveQuery, ResolveResponse } from "./routes/resolve_schema.ts";
// POST /v3/documents/batch wire types, inferred from the route's zod schemas.
export {
  BATCH_MAX_QUERIES,
  BatchAccessLinkSchema,
  BatchDocumentResultSchema,
  BatchDocumentsRequestSchema,
  BatchDocumentsResponseSchema,
  BatchMatchKindSchema,
  BatchQueryItemSchema,
  BatchQueryOptionsSchema,
  BatchQuerySchema,
} from "./routes/batch_schema.ts";
export type {
  BatchDocumentResult,
  BatchDocumentsRequest,
  BatchDocumentsResponse,
  BatchMatchKind,
  BatchQueryOptions,
} from "./routes/batch_schema.ts";
// The remote cache's key contract (relaton-api-js#308): a consumer that keeps
// its own cache derives the same canonical key the API stores an entry under,
// so `doi:…`, a doi.org URL and a bare DOI are one entry on both sides.
export { canonicalizeRemoteKey, doiOf, type RemoteKey } from "./remote/keys.ts";
export { remoteCachePolicy, type RemoteCachePolicy, type RemoteTtlPolicy } from "./remote/config.ts";

export interface RelatonApi {
  app: ReturnType<typeof createApp>;
  config: RelatonApiConfig;
}

export function createRelatonApi(configInput: unknown = {}): RelatonApi {
  const config = parseConfig(configInput);
  return { app: createApp(config), config };
}
