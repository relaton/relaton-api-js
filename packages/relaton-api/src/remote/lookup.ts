// Remote-cache lookups for the batch and GraphQL surfaces (relaton-api-js#308).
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

import type { Env } from "../env";
import type { PhaseTimings } from "../lib/timing";
import { canonicalizeRemoteKey } from "./keys";
import { readRemoteItem, type RemoteItemDocument } from "./read";

/** At most this many cold remote keys of one fan-out request reach the upstream. */
export const REMOTE_BATCH_FETCH_MAX = 8;

export interface RemoteLookupOptions {
  /** How many cold keys may be fetched from the upstream (default REMOTE_BATCH_FETCH_MAX). */
  maxFetch?: number;
  now?: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
  timings?: PhaseTimings;
}

/**
 * Resolve the remote-cache queries among `queries`: a map from the query (as
 * given, trimmed) to its item. Queries that are not remote keys are skipped;
 * several spellings of one identity resolve once.
 */
export async function lookupRemoteDocuments(
  env: Env,
  queries: string[],
  opts: RemoteLookupOptions = {},
): Promise<Map<string, RemoteItemDocument>> {
  const out = new Map<string, RemoteItemDocument>();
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
  if (!order.length) return out;

  const base = {
    now: opts.now ?? (() => Date.now()),
    ...(opts.waitUntil ? { waitUntil: opts.waitUntil } : {}),
    ...(opts.timings ? { timings: opts.timings } : {}),
  };
  // Pass 1: the stored entries only (no upstream, no write).
  const stored = await Promise.all(order.map((remoteKey) => readRemoteItem(env, remoteKey, { ...base, fetchOnMiss: false })));
  const docs = new Map<string, RemoteItemDocument | null>(order.map((remoteKey, i) => [remoteKey, stored[i] ?? null] as const));
  // Pass 2: the first cold keys, in request order, within the fetch budget.
  const cold = order.filter((remoteKey) => docs.get(remoteKey) === null).slice(0, Math.max(0, maxFetch));
  if (cold.length) {
    const fetched = await Promise.all(cold.map((remoteKey) => readRemoteItem(env, remoteKey, { ...base, fetchOnMiss: true })));
    cold.forEach((remoteKey, i) => docs.set(remoteKey, fetched[i] ?? null));
  }
  for (const remoteKey of order) {
    const doc = docs.get(remoteKey);
    if (!doc) continue;
    for (const query of spellings.get(remoteKey) ?? []) out.set(query, doc);
  }
  return out;
}
