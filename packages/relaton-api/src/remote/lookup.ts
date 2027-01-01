// Remote-cache lookups for the batch and GraphQL surfaces (relaton-api-js#308,
// #407).
//
// POST /v3/documents/batch and the GraphQL document loader resolve dataset
// documents through the PUBID-aware batch lookup; a query the dataset misses
// that names a remote identity (`doi:…`, `isbn:…`) is answered from the
// remote cache here. Stored entries answer freely (fresh, stale or a
// negative answer). A cold key is fetched from the upstream only for the
// first REMOTE_BATCH_FETCH_MAX cold remote keys of a request, in request
// order — the upstream is paced (lib/remote/upstream) and one fan-out
// request must not turn into a burst against it. A cached key never spends
// that budget.
//
// The cold keys past the budget are DEFERRED, not misses: the result names
// their spellings so the caller can mark them retryable — a retry finds the
// fetched keys stored (they answer without spending the budget) and the
// budget reaches the deferred ones. A cold key fetched within the budget
// whose upstream could not answer (a transient failure or a rejected
// payload — what GET answers 503 remote-unavailable for) was not checked
// either, so it is unavailable, never not found. Only a stored negative
// entry, an upstream-confirmed miss or a key no enabled namespace claims is
// a settled not-found (relaton-api-js#359).

import type { Env } from "../env";
import type { PhaseTimings } from "../lib/timing";
import { canonicalizeRemoteKey } from "./keys";
import { readRemoteItemState, type RemoteItemDocument } from "./read";

/** At most this many cold remote keys of one fan-out request reach the upstream. */
export const REMOTE_BATCH_FETCH_MAX = 8;

export interface RemoteLookupOptions {
  /** How many cold keys may be fetched from the upstream (default REMOTE_BATCH_FETCH_MAX). */
  maxFetch?: number;
  now?: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
  timings?: PhaseTimings;
}

export interface RemoteLookupResult {
  /** The query spellings (trimmed, as given) that answered: stored entries and the keys fetched within the budget. */
  docs: Map<string, RemoteItemDocument>;
  /**
   * The query spellings (trimmed, as given) whose remote key is cold and was
   * left for a later request by the fetch budget: the upstream was not asked,
   * so the answer is unknown rather than not found.
   */
  deferred: Set<string>;
  /**
   * The query spellings (trimmed, as given) whose cold remote key was fetched
   * within the budget but whose upstream could not answer (a transient
   * failure or a rejected payload — the GET 503 remote-unavailable cases):
   * the lookup was not checked, so the answer is unknown rather than not
   * found.
   */
  unavailable: Set<string>;
}

/**
 * Resolve the remote-cache queries among `queries`: a map from the query (as
 * given, trimmed) to its item, and the spellings the fetch budget deferred.
 * Queries that are not remote keys are skipped; several spellings of one
 * identity resolve once.
 */
export async function lookupRemoteDocuments(
  env: Env,
  queries: string[],
  opts: RemoteLookupOptions = {},
): Promise<RemoteLookupResult> {
  const out = new Map<string, RemoteItemDocument>();
  const deferred = new Set<string>();
  const unavailable = new Set<string>();
  const maxFetch = opts.maxFetch ?? REMOTE_BATCH_FETCH_MAX;
  const spellings = new Map<string, string[]>();
  const order: string[] = [];
  for (const query of queries) {
    const trimmed = query.trim();
    if (!trimmed) continue;
    const remote = canonicalizeRemoteKey(trimmed);
    if (!remote) continue;
    const existing = spellings.get(remote.key);
    if (existing) {
      if (!existing.includes(trimmed)) existing.push(trimmed);
    } else {
      spellings.set(remote.key, [trimmed]);
      order.push(remote.key);
    }
  }
  if (!order.length) return { docs: out, deferred, unavailable };

  const base = {
    now: opts.now ?? (() => Date.now()),
    ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}),
    ...(opts.timings ? { timings: opts.timings } : {}),
  };
  // Pass 1: the stored entries only (no upstream, no write). A key with no
  // current stored answer is cold; a stored negative or an unresolvable key is
  // settled (not_found) and never reaches pass 2.
  const stored = await Promise.all(order.map((remoteKey) => readRemoteItemState(env, remoteKey, { ...base, fetchOnMiss: false })));
  const docs = new Map<string, RemoteItemDocument | null>();
  const coldCandidates: string[] = [];
  order.forEach((remoteKey, i) => {
    const state = stored[i]!;
    if (state.kind === "item") {
      docs.set(remoteKey, state.item);
      return;
    }
    docs.set(remoteKey, null);
    if (state.kind === "cold") coldCandidates.push(remoteKey);
  });
  // Pass 2: the first cold keys, in request order, within the fetch budget;
  // the cold keys past it are deferred.
  const cold = coldCandidates.slice(0, Math.max(0, maxFetch));
  const deferredKeys = new Set(coldCandidates.slice(cold.length));
  const unavailableKeys = new Set<string>();
  if (cold.length) {
    const fetched = await Promise.all(cold.map((remoteKey) => readRemoteItemState(env, remoteKey, { ...base, fetchOnMiss: true })));
    cold.forEach((remoteKey, i) => {
      const state = fetched[i]!;
      docs.set(remoteKey, state.kind === "item" ? state.item : null);
      if (state.kind === "unavailable") unavailableKeys.add(remoteKey);
    });
  }
  for (const remoteKey of order) {
    const doc = docs.get(remoteKey);
    if (doc) {
      for (const query of spellings.get(remoteKey) ?? []) out.set(query, doc);
    } else if (deferredKeys.has(remoteKey)) {
      for (const query of spellings.get(remoteKey) ?? []) deferred.add(query);
    } else if (unavailableKeys.has(remoteKey)) {
      for (const query of spellings.get(remoteKey) ?? []) unavailable.add(query);
    }
  }
  return { docs: out, deferred, unavailable };
}
