// The remote cache's read path (relaton-api-js#308).
//
// This is the whole decision the document route delegates to when the dataset
// has no document for a key, in this order:
//
// 1. a current `ok` entry inside its fresh window answers from the cache;
// 2. a current `ok` entry inside its stale window answers from the cache with
//    a warning, and a revalidation runs in the background — so a slow or a
//    failing upstream never turns a cached document into a 503;
// 3. a current `not_found` entry inside its (short) window answers 404 without
//    asking the upstream again;
// 4. anything else is a miss: the Worker fetches the upstream itself, stores
//    the validated item, and answers it;
// 5. an upstream that cannot answer leaves a stale entry serving (with the
//    warning) and, with nothing stored at all, a 503 with `Retry-After`.
//
// An entry produced under another model version or grammar hash is not
// current: it answers nothing and is refetched, which is how a schema or
// mapping change invalidates the namespace without deleting it.
//
// Concurrent misses of one key share a single upstream fetch, so a burst of
// clients compiling the same reference costs the upstream one request.

import { dump as dumpYaml } from "js-yaml";
import type { Env } from "../env";
import type { PhaseTimings } from "../lib/timing";
import { canonicalizeRemoteKey, type RemoteKey } from "./keys";
import {
  positiveTtlMs,
  remoteCacheControl,
  remoteCachePolicy,
  ttlPolicyOf,
  type RemoteCachePolicy,
  type RemoteTtlPolicy,
} from "./config";
import { ENRICHMENT_GRACE_MS, REMOTE_ADAPTERS, type AdapterContext, type RemoteAdapter } from "./adapters/doi";
import {
  grammarHashOf,
  lookupRemoteEntry,
  readRemoteBlob,
  remoteBlobKeysOf,
  remoteEntryIsCurrent,
  sha256Hex,
  writeRemoteEntry,
  type RemoteEntry,
  type RemoteWrite,
} from "./store";
import { UpstreamClient } from "./upstream";
import { recordRemoteCache, type RemoteEvent } from "./observe";
import { RELATON_TS_VERSION } from "./version";

export const JSON_TYPE = "application/json";
export const XML_TYPE = "application/relaton+xml";
export const YAML_TYPE = "application/yaml";

/** The wall-clock budget of one adapter fetch, across every upstream call it makes. */
export const REMOTE_FETCH_BUDGET_MS = 15_000;
/** What an answer that cannot be served tells the client to wait. */
export const REMOTE_RETRY_AFTER_SECONDS = 60;

export const REMOTE_UNAVAILABLE_PROBLEM_TYPE = "https://api.relaton.org/problems/remote-unavailable";
/** RFC 7234 §5.5 warning code 110: the most widely understood "stale" signal. */
export const STALE_WARNING = '110 - "Response is stale"';

export interface RemoteReadRequest {
  env: Env;
  keyText: string;
  /** The negotiated representation, or null when the Accept header names nothing servable. */
  representation: string | null;
  ifNoneMatch?: string;
  method: "GET" | "HEAD";
  /** The `flavor=` query of the document route: a remote entry must match it. */
  flavorHint: string | null;
  /** Where a background revalidation is parked, when there is an execution context. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Fetch and store from the upstream on a miss (default true). `false`
   * serves the stored entries only — fresh or stale — and never reaches an
   * upstream: the batch and GraphQL lookups use it so one fan-out request
   * cannot drive a burst against an upstream.
   */
  fetchOnMiss?: boolean;
  now?: () => number;
  timings?: PhaseTimings;
}

export type RemoteReadOutcome =
  | {
      kind: "document";
      status: 200 | 304;
      body: string | null;
      headers: Record<string, string>;
      etag: string;
      cache: "hit" | "stale" | "miss";
    }
  | { kind: "not_found"; detail: string; headers: Record<string, string> }
  | { kind: "not_acceptable"; detail: string }
  | { kind: "unavailable"; detail: string }
  | { kind: "not_applicable" };

const NOT_APPLICABLE: RemoteReadOutcome = { kind: "not_applicable" };

type CacheLabel = "hit" | "stale" | "miss";

function etagMatches(header: string | undefined, etag: string): boolean {
  const opaque = (tag: string) => tag.replace(/^W\//, "");
  return (header ?? "").split(",").map((t) => t.trim()).some((t) => t === "*" || opaque(t) === opaque(etag));
}

async function etagOf(body: string): Promise<string> {
  return `"${await sha256Hex(body)}"`;
}

function yamlOf(data: unknown): string {
  return dumpYaml(data, { lineWidth: -1 });
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function observe(env: Env, key: RemoteKey, event: RemoteEvent, extra: Record<string, unknown> = {}): void {
  recordRemoteCache(env, {
    event,
    namespace: key.namespace,
    key: key.key,
    ...(extra as Record<string, never>),
  });
}

/** Everything a read or a warm of one remote key needs before it decides anything. */
export interface ResolvedRemoteKey {
  key: RemoteKey;
  adapter: RemoteAdapter;
  ttl: RemoteTtlPolicy;
  grammarHash: string;
  policy: RemoteCachePolicy;
}

/** The write path's inputs: the bindings and the clock it stamps an entry with. */
export interface RemoteWriteContext {
  env: Env;
  now?: () => number;
  timings?: PhaseTimings;
  /** Where a background revalidation is parked, when there is an execution context. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** How a refresh treats the adapter's optional enrichments (relaton-api-js#393). */
export interface RefreshOptions {
  /**
   * Bound the optional enrichments to this grace window: past it the entry is
   * stored with the item as far as they got, and the enrichments that are
   * still running rewrite the stored entry in the background. Absent, the
   * refresh waits for every enrichment (the warm path).
   */
  enrichmentGraceMs?: number;
}

/**
 * The remote identity of a document key, for a deployment whose allowlist
 * names its namespace — or null when the cache is off, no adapter claims the
 * namespace, or the key is not a remote key at all.
 */
export async function resolveRemoteKey(env: Env, keyText: string): Promise<ResolvedRemoteKey | null> {
  const policy = remoteCachePolicy(env);
  if (!policy.namespaces.size) return null;
  const key = canonicalizeRemoteKey(keyText);
  if (!key || !policy.namespaces.has(key.namespace)) return null;
  const adapter = REMOTE_ADAPTERS[key.namespace];
  const ttl = ttlPolicyOf(key.namespace);
  if (!adapter || !ttl) return null;
  const grammarHash = await grammarHashOf(RELATON_TS_VERSION, key.namespace, adapter.grammarVersion);
  return { key, adapter, ttl, grammarHash, policy };
}

/**
 * The remote answer to a document request, or `not_applicable` when no remote
 * namespace claims the key or the cache is off — the route then answers from
 * the dataset alone, exactly as it did before this cache existed.
 */
export async function readRemoteDocument(req: RemoteReadRequest): Promise<RemoteReadOutcome> {
  const resolved = await resolveRemoteKey(req.env, req.keyText);
  if (!resolved) return NOT_APPLICABLE;
  const { key, adapter, ttl, grammarHash, policy } = resolved;
  if (req.flavorHint && req.flavorHint !== adapter.flavorOf(key.identifier)) return NOT_APPLICABLE;
  const now = req.now ?? (() => Date.now());
  const at = now();
  const entry = await lookupRemoteEntry(req.env.DB, key);
  const current = entry && remoteEntryIsCurrent(entry, grammarHash) ? entry : null;

  if (req.representation === null) {
    // The request names no representation this route can serve. Answer
    // whether the key would be a remote answer at all, so the route says 406
    // for a cached identity instead of a misleading 404 — and never reaches an
    // upstream for a client it cannot answer.
    return current?.status === "ok" && at < Date.parse(current.staleUntil)
      ? { kind: "not_acceptable", detail: `cannot serve the requested representation of ${key.key}` }
      : NOT_APPLICABLE;
  }

  if (current?.status === "ok") {
    const validUntil = Date.parse(current.validUntil);
    const staleUntil = Date.parse(current.staleUntil);
    if (at < validUntil) {
      const served = await storedDocumentOf(req, key, current, at, "hit");
      if (served) {
        if (served.kind === "document" && served.status === 200) {
          observe(req.env, key, "hit", { cacheAgeSeconds: ageSeconds(current, at) });
        }
        return served;
      }
    } else if (at < staleUntil) {
      // Stale-while-revalidate: answer now, refresh in the background, and
      // never let the upstream's failure reach this response.
      revalidateInBackground(
        { env: req.env, now: req.now, ...(req.waitUntil ? { waitUntil: req.waitUntil } : {}) },
        key,
        adapter,
        ttl,
        grammarHash,
      );
      const served = await storedDocumentOf(req, key, current, at, "stale");
      if (served) {
        if (served.kind === "document" && served.status === 200) {
          observe(req.env, key, "stale", { cacheAgeSeconds: ageSeconds(current, at) });
        }
        return served;
      }
    }
  } else if (current?.status === "not_found" && at < Date.parse(current.validUntil)) {
    observe(req.env, key, "negative", { reason: current.reason, cacheAgeSeconds: ageSeconds(current, at) });
    return negativeOutcome(current, at);
  } else if (current?.status === "not_found") {
    observe(req.env, key, "negative_expired", { reason: current.reason, cacheAgeSeconds: ageSeconds(current, at) });
  }

  if (req.fetchOnMiss === false) {
    // Serve-only for this call: a miss or an entry past its stale window
    // answers nothing, without asking the upstream and without writing.
    return NOT_APPLICABLE;
  }

  if (policy.readOnly) {
    // Serve-only mode: an entry past its window answers nothing rather than
    // reaching the upstream, and nothing is written.
    return current?.status === "ok" ? unavailable("the remote cache is in read-only mode") : NOT_APPLICABLE;
  }

  const refreshed = await refreshDeduped(
    { env: req.env, now: req.now, timings: req.timings, ...(req.waitUntil ? { waitUntil: req.waitUntil } : {}) },
    key,
    adapter,
    ttl,
    grammarHash,
    { enrichmentGraceMs: ENRICHMENT_GRACE_MS },
  );
  const fetched = await lookupRemoteEntry(req.env.DB, key);

  switch (refreshed.kind) {
    case "item": {
      if (!fetched || fetched.status !== "ok") return unavailable("the fetched item did not store");
      const served = await storedDocumentOf(req, key, fetched, now(), "miss");
      return served ?? unavailable("the fetched item has no stored blob");
    }
    case "not_found": {
      if (!fetched || fetched.status !== "not_found") return unavailable("the negative answer did not store");
      return negativeOutcome(fetched, now());
    }
    case "unsupported": {
      observe(req.env, key, "unsupported", { reason: refreshed.reason, upstreamCalls: refreshed.calls, upstreamMs: refreshed.ms });
      // A DOI this deployment cannot parse is a miss, never a cached one.
      return NOT_APPLICABLE;
    }
    case "rejected":
    case "transient": {
      const event: RemoteEvent = refreshed.kind === "rejected" ? "identity_rejected" : "upstream_error";
      observe(req.env, key, event, {
        reason: refreshed.reason,
        upstreamCalls: refreshed.calls,
        upstreamMs: refreshed.ms,
        retries: refreshed.retries,
      });
      // A stored-but-not-current entry of a past grammar is not servable: it
      // was invalidated, and serving it would undo the invalidation.
      const stale = current?.status === "ok" && at < Date.parse(current.staleUntil) ? current : null;
      if (stale) {
        observe(req.env, key, "stale", {
          reason: refreshed.reason,
          cacheAgeSeconds: ageSeconds(stale, at),
          upstreamCalls: refreshed.calls,
          upstreamMs: refreshed.ms,
        });
        const served = await storedDocumentOf(req, key, stale, at, "stale", refreshed.reason);
        if (served) return served;
      }
      return unavailable(refreshed.detail);
    }
  }
}

/** A source-confirmed miss, as the route's ordinary 404 problem. */
function negativeOutcome(entry: RemoteEntry, at: number): RemoteReadOutcome {
  return {
    kind: "not_found",
    detail: entry.reason ? `no ${entry.namespace} record for ${entry.key} (${entry.reason})` : `no record for ${entry.key}`,
    headers: {
      "X-Relaton-Cache": "negative",
      "X-Relaton-Remote-Namespace": entry.namespace,
      "Cache-Control": remoteCacheControl((Date.parse(entry.validUntil) - at) / 1000, 0),
    },
  };
}

function unavailable(detail: string): RemoteReadOutcome {
  return { kind: "unavailable", detail };
}

function ageSeconds(entry: RemoteEntry, at: number): number {
  const fetched = Date.parse(entry.fetchedAt);
  return Number.isFinite(fetched) ? Math.max(0, Math.round((at - fetched) / 1000)) : 0;
}

/**
 * The stored entry as the requested representation, with its strong ETag, or
 * null when its blob is gone (the read then falls through to a refetch, as the
 * dataset path does on an R2 miss).
 */
async function storedDocumentOf(
  req: RemoteReadRequest,
  key: RemoteKey,
  entry: RemoteEntry,
  at: number,
  cache: CacheLabel,
  staleReason?: string,
): Promise<RemoteReadOutcome | null> {
  const blobs = await remoteBlobKeysOf(key);
  const json = await readRemoteBlob(req.env.BUCKET, blobs.json);
  if (json === null) {
    observe(req.env, key, "r2_miss");
    return null;
  }

  let body: string;
  let etag: string;
  if (req.representation === YAML_TYPE) {
    body = yamlOf(JSON.parse(json));
    etag = await etagOf(body);
  } else if (req.representation === XML_TYPE) {
    const xml = await readRemoteBlob(req.env.BUCKET, blobs.xml);
    if (xml === null) {
      observe(req.env, key, "r2_miss");
      return { kind: "not_acceptable", detail: `no stored XML for ${key.key}` };
    }
    body = xml;
    etag = await etagOf(body);
  } else {
    // The stored JSON blob *is* the JSON representation, so its digest is
    // already the ETag — no rehash, and a 304 costs no body.
    body = json;
    etag = entry.contentHash ? `"${entry.contentHash}"` : await etagOf(json);
  }

  const freshSeconds = (Date.parse(entry.validUntil) - at) / 1000;
  const staleSeconds = (Date.parse(entry.staleUntil) - Math.max(at, Date.parse(entry.validUntil))) / 1000;
  const headers: Record<string, string> = {
    ETag: etag,
    "Cache-Control": remoteCacheControl(freshSeconds, staleSeconds),
    Vary: "Accept",
    "X-Relaton-Cache": cache,
    "X-Relaton-Remote-Namespace": key.namespace,
    "X-Relaton-Remote-Age": String(ageSeconds(entry, at)),
    ...(entry.flavor ? { "X-Relaton-Flavor": entry.flavor } : {}),
  };
  if (cache === "stale") {
    headers.Warning = STALE_WARNING;
    if (staleReason) headers["X-Relaton-Remote-Stale-Reason"] = staleReason;
  }

  if (etagMatches(req.ifNoneMatch, etag)) {
    observe(req.env, key, "not_modified", { cacheAgeSeconds: ageSeconds(entry, at), notModified: true });
    return { kind: "document", status: 304, body: null, headers, etag, cache };
  }
  return {
    kind: "document",
    status: 200,
    body: req.method === "HEAD" ? null : body,
    headers,
    etag,
    cache,
  };
}

// --- the write path -------------------------------------------------------

export type RefreshOutcome =
  | { kind: "item"; calls: number; ms: number; retries: number }
  | { kind: "not_found"; reason: string; calls: number; ms: number; retries: number }
  | { kind: "unsupported"; reason: string; calls: number; ms: number; retries: number }
  | { kind: "rejected"; reason: string; detail: string; calls: number; ms: number; retries: number }
  | { kind: "transient"; reason: string; detail: string; calls: number; ms: number; retries: number };

// One fetch per key per isolate: a burst of cold requests for the same
// identifier waits on one upstream call instead of each running its own.
const inFlight = new Map<string, Promise<RefreshOutcome>>();

/** Test seam: forget the in-flight dedupe. */
export function resetRemoteReadState(): void {
  inFlight.clear();
}

function refreshDeduped(
  ctx: RemoteWriteContext,
  key: RemoteKey,
  adapter: RemoteAdapter,
  ttl: RemoteTtlPolicy,
  grammarHash: string,
  options: RefreshOptions = {},
): Promise<RefreshOutcome> {
  const running = inFlight.get(key.key);
  if (running) return running;
  const started = Date.now();
  const outcome = refreshRemoteEntry(ctx, key, adapter, ttl, grammarHash, options).then((result) => ({
    ...result,
    ms: Date.now() - started,
  })).finally(() => {
    inFlight.delete(key.key);
  });
  inFlight.set(key.key, outcome);
  return outcome;
}

export async function refreshRemoteEntry(
  ctx: RemoteWriteContext,
  key: RemoteKey,
  adapter: RemoteAdapter,
  ttl: RemoteTtlPolicy,
  grammarHash: string,
  options: RefreshOptions = {},
): Promise<RefreshOutcome> {
  const now = ctx.now ?? (() => Date.now());
  const at = now();
  const adapterCtx: AdapterContext = {
    client: new UpstreamClient(),
    budget: { deadlineAt: at + REMOTE_FETCH_BUDGET_MS },
    fetchedOn: new Date(at).toISOString().slice(0, 10),
    ...(options.enrichmentGraceMs !== undefined ? { enrichmentGraceMs: options.enrichmentGraceMs } : {}),
  };
  ctx.timings?.add("remote_fetch");
  const result = await adapter.fetch(adapterCtx, key);
  const base = { calls: result.calls, retries: Math.max(0, result.calls - 1), ms: 0 };

  if (result.kind === "item") {
    const validMs = positiveTtlMs(ttl, result.upstream.maxAgeSeconds);
    const write: RemoteWrite = {
      key,
      status: "ok",
      flavor: result.flavor,
      reason: null,
      grammarHash,
      upstreamEtag: result.upstream.etag,
      upstreamLastModified: result.upstream.lastModified,
      fetchedAt: isoAt(at),
      validUntil: isoAt(at + validMs),
      staleUntil: isoAt(at + validMs + ttl.staleWindowMs),
      sourceUrl: result.sourceUrl,
      json: result.json,
      xml: result.xml,
    };
    await writeRemoteEntry(ctx.env.DB, ctx.env.BUCKET, write);
    observe(ctx.env, key, "miss", {
      host: hostOf(result.sourceUrl),
      upstreamCalls: base.calls,
      retries: base.retries,
      payloadBytes: result.json.length,
    });
    if (result.hydration) hydrateInBackground(ctx, write, result.hydration, result.json, base.calls);
    return { kind: "item", ...base };
  }

  if (result.kind === "not_found") {
    // The only negative write in the system: an upstream that said, in so many
    // words, that this identifier does not exist.
    await writeRemoteEntry(ctx.env.DB, ctx.env.BUCKET, {
      key,
      status: "not_found",
      flavor: null,
      reason: result.reason,
      grammarHash,
      upstreamEtag: null,
      upstreamLastModified: null,
      fetchedAt: isoAt(at),
      validUntil: isoAt(at + ttl.negativeMs),
      // A negative entry has no stale window: an expired miss is asked about
      // again, never repeated.
      staleUntil: isoAt(at + ttl.negativeMs),
      sourceUrl: result.sourceUrl,
      json: null,
      xml: null,
    });
    observe(ctx.env, key, "negative", { reason: result.reason, upstreamCalls: base.calls });
    return { kind: "not_found", reason: result.reason, ...base };
  }

  if (result.kind === "unsupported") {
    return { kind: "unsupported", reason: result.reason, ...base };
  }
  if (result.kind === "rejected") {
    return { kind: "rejected", reason: result.reason, detail: result.detail, ...base };
  }
  return { kind: "transient", reason: "upstream", detail: result.detail, ...base };
}

/**
 * Rewrite a stored entry with the enrichments that missed the grace window
 * (relaton-api-js#393). The base item is already a complete, valid answer: a
 * hydration that adds nothing (or fails) leaves the stored entry as it is, and
 * one whose entry was replaced by another fetch in the meantime stands down.
 */
function hydrateInBackground(
  ctx: RemoteWriteContext,
  write: RemoteWrite,
  hydration: () => Promise<{ json: string; xml: string } | null>,
  baseJson: string,
  calls: number,
): void {
  if (!ctx.waitUntil) return;
  ctx.waitUntil((async () => {
    try {
      const hydrated = await hydration();
      if (!hydrated || hydrated.json === baseJson) return;
      const current = await lookupRemoteEntry(ctx.env.DB, write.key);
      if (!current || current.status !== "ok" || current.grammarHash !== write.grammarHash
        || current.fetchedAt !== write.fetchedAt) return;
      await writeRemoteEntry(ctx.env.DB, ctx.env.BUCKET, { ...write, json: hydrated.json, xml: hydrated.xml });
      observe(ctx.env, write.key, "hydrated", { upstreamCalls: calls, payloadBytes: hydrated.json.length });
    } catch {
      // The stored base item stays the answer.
    }
  })());
}

function revalidateInBackground(
  ctx: RemoteWriteContext,
  key: RemoteKey,
  adapter: RemoteAdapter,
  ttl: RemoteTtlPolicy,
  grammarHash: string,
): void {
  if (!ctx.waitUntil) return;
  ctx.waitUntil(
    refreshDeduped(ctx, key, adapter, ttl, grammarHash).then((outcome) => {
      if (outcome.kind === "transient" || outcome.kind === "rejected") {
        observe(ctx.env, key, "revalidate_failed", { reason: outcome.reason, upstreamCalls: outcome.calls });
      }
    }),
  );
}

function hostOf(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// --- the item view (batch, GraphQL) ----------------------------------------

/** A remote item as the batch and GraphQL lookups consume it. */
export interface RemoteItemDocument {
  /** The canonical remote key (`doi:…`, `isbn:…`). */
  key: string;
  /** The publishing flavor (`doi`, `isbn`). */
  flavor: string;
  /** The stored model JSON. */
  data: Record<string, unknown>;
  /** The instant the item answered (the fetched/stored generation). */
  indexedAt: string;
  /** Where it answered from: a fresh entry, a stale entry, or the miss fetch. */
  cache: "hit" | "stale" | "miss";
}

/**
 * The state of one remote key for a fan-out lookup (lib/remote/lookup):
 * - item: answered from a stored entry or a miss fetch;
 * - miss: a settled not-found — a stored negative entry, the upstream
 *   confirming no such record, or a key no enabled remote namespace claims;
 * - cold: a remote key of an enabled namespace with no current stored entry
 *   on a serve-only call (`fetchOnMiss: false`) — the key an upstream fetch
 *   would answer;
 * - unavailable: the upstream could not answer and nothing was stored.
 */
export type RemoteItemState =
  | { kind: "item"; item: RemoteItemDocument }
  | { kind: "miss" }
  | { kind: "cold" }
  | { kind: "unavailable" };

export async function readRemoteItemState(
  env: Env,
  keyText: string,
  opts: { fetchOnMiss?: boolean; now?: () => number; waitUntil?: (promise: Promise<unknown>) => void; timings?: PhaseTimings } = {},
): Promise<RemoteItemState> {
  const resolved = await resolveRemoteKey(env, keyText);
  if (!resolved) return { kind: "miss" };
  const now = opts.now ?? (() => Date.now());
  const outcome = await readRemoteDocument({
    env,
    keyText,
    representation: JSON_TYPE,
    method: "GET",
    flavorHint: null,
    now,
    ...(opts.fetchOnMiss !== undefined ? { fetchOnMiss: opts.fetchOnMiss } : {}),
    ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}),
    ...(opts.timings ? { timings: opts.timings } : {}),
  });
  if (outcome.kind === "document") {
    if (outcome.status !== 200 || outcome.body === null) return { kind: "miss" };
    let data: unknown;
    try {
      data = JSON.parse(outcome.body);
    } catch {
      return { kind: "miss" };
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) return { kind: "miss" };
    return {
      kind: "item",
      item: {
        key: resolved.key.key,
        flavor: resolved.adapter.flavorOf(resolved.key.identifier),
        data: data as Record<string, unknown>,
        indexedAt: new Date(now()).toISOString(),
        cache: outcome.cache,
      },
    };
  }
  if (outcome.kind === "not_applicable") {
    // The key resolved (an enabled namespace), the representation is JSON and
    // no flavor is asked, so the only not_applicable left is a serve-only
    // call with no current stored answer: the key is cold.
    return opts.fetchOnMiss === false ? { kind: "cold" } : { kind: "miss" };
  }
  if (outcome.kind === "unavailable") return { kind: "unavailable" };
  return { kind: "miss" };
}

/**
 * Resolve a remote key to its item JSON — the JSON representation the
 * document route serves — or null when it is not answered (see
 * readRemoteItemState).
 */
export async function readRemoteItem(
  env: Env,
  keyText: string,
  opts: { fetchOnMiss?: boolean; now?: () => number; waitUntil?: (promise: Promise<unknown>) => void; timings?: PhaseTimings } = {},
): Promise<RemoteItemDocument | null> {
  const state = await readRemoteItemState(env, keyText, opts);
  return state.kind === "item" ? state.item : null;
}
