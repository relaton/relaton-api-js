// The remote cache (relaton-api-js#308): a shared read-through cache for
// fetch results that are not dataset documents — DOI (Crossref) and ISBN
// (OpenLibrary) today.
//
// One namespace per upstream, each behind the same surface:
//
//   keys.ts       the canonical key every spelling of one identity shares
//   config.ts     the flags (allowlist, kill switch, serve-only) and TTLs
//   adapters/     the upstream adapters — `doi`, `isbn`; a new upstream is a
//                 new entry in REMOTE_ADAPTERS and no route change
//   upstream.ts   bounded upstream HTTP: timeouts, retries with Retry-After,
//                 per-host limits and a circuit breaker
//   store.ts      the D1 metadata row and the R2 blob pair
//   read.ts       the decision: fresh, stale-while-revalidate, negative, miss
//   lookup.ts     the item view the batch and GraphQL lookups consume
//   warm.ts       the operator-side write path (there is no public one)
//   observe.ts    the metrics
//
// The document route reaches all of it through `readRemoteDocument` alone.

export { canonicalizeRemoteKey, doiOf, isbnOf, remoteKeyPath, type RemoteKey } from "./keys";
export {
  DOI_TTL_POLICY,
  ISBN_TTL_POLICY,
  REMOTE_TTL_POLICIES,
  remoteCachePolicy,
  remoteCacheControl,
  ttlPolicyOf,
  type RemoteCachePolicy,
  type RemoteTtlPolicy,
} from "./config";
export { REMOTE_ADAPTERS, doiAdapter, doiFlavorOf, type AdapterContext, type AdapterResult, type RemoteAdapter } from "./adapters/doi";
export { ISBN_GRAMMAR_VERSION, isbnAdapter, isbnFlavorOf, openLibraryItemOf } from "./adapters/isbn";
export { REMOTE_BATCH_FETCH_MAX, lookupRemoteDocuments, type RemoteLookupOptions, type RemoteLookupResult } from "./lookup";
export { crossrefItemOf, CROSSREF_TYPES, CROSSREF_RELATION_TYPES } from "./adapters/crossref_item";
export {
  REMOTE_MODEL_VERSION,
  grammarHashOf,
  lookupRemoteEntry,
  remoteBlobKeysOf,
  remoteCacheSizes,
  remoteEntryIsCurrent,
  writeRemoteEntry,
  type RemoteEntry,
  type RemoteStatus,
} from "./store";
export {
  JSON_TYPE as REMOTE_JSON_TYPE,
  REMOTE_RETRY_AFTER_SECONDS,
  REMOTE_UNAVAILABLE_PROBLEM_TYPE,
  readRemoteDocument,
  readRemoteItem,
  readRemoteItemState,
  refreshRemoteEntry,
  resolveRemoteKey,
  XML_TYPE as REMOTE_XML_TYPE,
  YAML_TYPE as REMOTE_YAML_TYPE,
  type RemoteItemDocument,
  type RemoteItemState,
  type RemoteReadOutcome,
  type RemoteReadRequest,
  type ResolvedRemoteKey,
} from "./read";
export { warmRemoteEntries, remoteCacheStatus, WARM_MAX_IDENTIFIERS, type WarmReport } from "./warm";
export { recordRemoteCache, REMOTE_METRIC_INDEX, type RemoteEvent, type RemoteObservation } from "./observe";
export { resetUpstreamState, UpstreamClient } from "./upstream";
