// Observability of the remote cache (relaton-api-js#308).
//
// One Analytics Engine datapoint per remote-cache event, under the index
// `remote_cache` — the same dataset every other request writes
// (`relaton_api_requests`), so the existing SQL habits apply. Blobs carry the
// low-cardinality labels (event, namespace, upstream host, outcome) and the
// capped key; doubles carry the measurements: upstream wall time, payload
// bytes, cache age, upstream calls, retries, the 304 flag and the stale-serve
// flag. New fields go at the end only.
//
// The two alert-worthy events are also structured log lines: a sustained
// `upstream_error` rate means an upstream (or our budget for it) is in
// trouble, and a growing `negative` write count is a negative cache filling
// up — either is a signal to flip `REMOTE_CACHE_DISABLED`, not to wait.

import type { Env } from "../env";
import { logEvent } from "../lib/obs";

export type RemoteEvent =
  | "hit"
  | "stale"
  | "miss"
  | "negative"
  | "negative_expired"
  | "not_modified"
  | "unsupported"
  | "upstream_error"
  | "identity_rejected"
  | "revalidate_failed"
  | "hydrated"
  | "r2_miss";

export interface RemoteObservation {
  event: RemoteEvent;
  namespace: string;
  key: string;
  /** The upstream host that answered, when one was called. */
  host?: string | null;
  /** A short, low-cardinality reason (`crossref_404`, `timeout`, …). */
  reason?: string | null;
  cacheAgeSeconds?: number;
  payloadBytes?: number;
  upstreamMs?: number;
  upstreamCalls?: number;
  retries?: number;
  notModified?: boolean;
}

export const REMOTE_METRIC_INDEX = "remote_cache";
export const REMOTE_METRIC_KEY_MAX = 128;

/** The events worth a log line as well as a datapoint. */
const LOGGED: ReadonlySet<RemoteEvent> = new Set(["upstream_error", "revalidate_failed", "r2_miss", "unsupported"]);

export function recordRemoteCache(env: Env, obs: RemoteObservation): void {
  if (LOGGED.has(obs.event)) {
    logEvent("remote_cache", {
      event: obs.event,
      namespace: obs.namespace,
      key: obs.key.slice(0, REMOTE_METRIC_KEY_MAX),
      ...(obs.reason ? { reason: obs.reason } : {}),
      ...(obs.upstreamMs === undefined ? {} : { upstream_ms: Math.round(obs.upstreamMs) }),
    });
  }
  const dataset = (env as { AE?: AnalyticsEngineDataset }).AE;
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: [REMOTE_METRIC_INDEX],
      blobs: [
        obs.event,
        obs.namespace,
        obs.host ?? "",
        obs.reason ?? "",
        obs.key.slice(0, REMOTE_METRIC_KEY_MAX),
      ],
      doubles: [
        1,
        Math.round(obs.upstreamMs ?? 0),
        obs.payloadBytes ?? 0,
        Math.round(obs.cacheAgeSeconds ?? 0),
        obs.upstreamCalls ?? 0,
        obs.retries ?? 0,
        obs.notModified ? 1 : 0,
        obs.event === "stale" ? 1 : 0,
      ],
    });
  } catch (e) {
    console.error(JSON.stringify({ event: "ae_write_failed", route: REMOTE_METRIC_INDEX, error: String(e) }));
  }
}
