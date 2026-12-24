// Warming the remote cache ahead of a read (relaton-api-js#308).
//
// The write path has no public surface: nothing a client sends is ever
// written. This is the other way an entry enters the cache — an operator (or a
// future top-key refresh from compile telemetry) asks for a list of
// identifiers, and each is fetched and stored exactly as a cold read would
// fetch and store it, through the same adapter, the same validation and the
// same guard rails.
//
// Identities are warmed one at a time on purpose: a warm run must not compete
// with public reads for a host's request budget, and the per-host limits would
// queue it anyway.

import type { Env } from "../env";
import { remoteCachePolicy } from "./config";
import { lookupRemoteEntry, remoteCacheSizes, remoteEntryIsCurrent } from "./store";
import { refreshRemoteEntry, resolveRemoteKey, type RefreshOutcome } from "./read";
import { upstreamHostSnapshot } from "./upstream";

export type WarmOutcome = "stored" | "not_found" | "unsupported" | "failed" | "skipped";

export interface WarmReport {
  /** The identifier as given, so the caller can read its own list back. */
  input: string;
  /** The canonical key it resolved to, or null when it is not a remote key. */
  key: string | null;
  outcome: WarmOutcome;
  reason: string | null;
  calls: number;
}

export const WARM_MAX_IDENTIFIERS = 20;

const outcomeOf = (refresh: RefreshOutcome): { outcome: WarmOutcome; reason: string | null } => {
  switch (refresh.kind) {
    case "item": return { outcome: "stored", reason: null };
    case "not_found": return { outcome: "not_found", reason: refresh.reason };
    case "unsupported": return { outcome: "unsupported", reason: refresh.reason };
    default: return { outcome: "failed", reason: refresh.reason };
  }
};

/** Warm a list of identifiers; a key that is not remote, or a disabled namespace, is skipped. */
export async function warmRemoteEntries(env: Env, inputs: string[], now: () => number = () => Date.now()): Promise<WarmReport[]> {
  const policy = remoteCachePolicy(env);
  const reports: WarmReport[] = [];
  for (const input of inputs.slice(0, WARM_MAX_IDENTIFIERS)) {
    const resolved = await resolveRemoteKey(env, input);
    if (!resolved || policy.readOnly) {
      reports.push({ input, key: null, outcome: "skipped", reason: policy.readOnly ? "read_only" : "not_remote", calls: 0 });
      continue;
    }
    const { key, adapter, ttl, grammarHash } = resolved;
    const stored = await lookupRemoteEntry(env.DB, key);
    if (stored && remoteEntryIsCurrent(stored, grammarHash) && now() < Date.parse(stored.validUntil)) {
      reports.push({ input, key: key.key, outcome: "skipped", reason: "fresh", calls: 0 });
      continue;
    }
    const refresh = await refreshRemoteEntry({ env, now }, key, adapter, ttl, grammarHash);
    reports.push({
      input,
      key: key.key,
      ...outcomeOf(refresh),
      calls: refresh.calls,
    });
  }
  return reports;
}

/** The cache's size and per-host load, for the warm endpoint's answer. */
export async function remoteCacheStatus(env: Env): Promise<{
  namespaces: string[];
  readOnly: boolean;
  entries: number;
  ok: number;
  negative: number;
  payloadBytes: number;
  hosts: { host: string; inFlight: number; failures: number; open: boolean }[];
}> {
  const policy = remoteCachePolicy(env);
  const sizes = await remoteCacheSizes(env.DB);
  return {
    namespaces: [...policy.namespaces],
    readOnly: policy.readOnly,
    ...sizes,
    hosts: upstreamHostSnapshot(),
  };
}
