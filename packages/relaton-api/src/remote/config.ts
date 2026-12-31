// The remote cache's flags and per-namespace TTL policy (relaton-api-js#308).
//
// Three Worker vars gate the whole surface:
//
//   REMOTE_CACHE_NAMESPACES  the namespace allowlist, comma-separated
//                            (`doi,isbn`). Absent or empty = the feature is
//                            off: every key answers from the dataset alone,
//                            as before this cache existed. The deployed
//                            configuration enables the namespaces it serves
//                            in wrangler.jsonc.
//   REMOTE_CACHE_DISABLED    the kill switch. Any truthy value turns the
//                            cache off — reads and writes — without touching
//                            the allowlist, so an upstream outage or an
//                            unexpected D1/R2 growth is one deploy away.
//   REMOTE_CACHE_READ_ONLY   serve-only mode (`1`): cached entries answer,
//                            nothing is fetched and nothing is written. The
//                            way to drain upstream traffic while keeping the
//                            fleet's cache warm.
//
// The TTL policy is per namespace because the namespaces age differently:
// DOI metadata is mutable (a correction, a relation, a withdrawal) but not
// minute-to-minute, so a positive entry is fresh for hours and servable
// with a warning for far longer; a negative entry is much shorter, because a
// DOI that answers 404 today may be registered tomorrow. ISBN bibliographic
// metadata is far more stable, so its positive window is a week.

import type { Env } from "../env";

export interface RemoteTtlPolicy {
  /** How long a positive entry answers as fresh. */
  positiveMs: number;
  /** How long past `positiveMs` a positive entry is still servable (stale). */
  staleWindowMs: number;
  /** How long a source-confirmed miss is repeated without asking again. */
  negativeMs: number;
  /** The ceiling on an upstream `Cache-Control: max-age` we are willing to honor. */
  maxUpstreamMaxAgeMs: number;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const DOI_TTL_POLICY: RemoteTtlPolicy = {
  positiveMs: 6 * HOUR,
  staleWindowMs: 30 * DAY,
  negativeMs: HOUR,
  maxUpstreamMaxAgeMs: 7 * DAY,
};

export const ISBN_TTL_POLICY: RemoteTtlPolicy = {
  positiveMs: 7 * DAY,
  staleWindowMs: 30 * DAY,
  negativeMs: 6 * HOUR,
  maxUpstreamMaxAgeMs: 7 * DAY,
};

/** Every namespace this build can serve, with its TTL policy. */
export const REMOTE_TTL_POLICIES: Readonly<Record<string, RemoteTtlPolicy>> = {
  doi: DOI_TTL_POLICY,
  isbn: ISBN_TTL_POLICY,
};

export interface RemoteCachePolicy {
  /** The namespaces the read and write paths may use. Empty = off. */
  namespaces: Set<string>;
  /** Serve cached entries only: no upstream fetch, no write. */
  readOnly: boolean;
}

export const REMOTE_CACHE_OFF: RemoteCachePolicy = { namespaces: new Set(), readOnly: false };

function truthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}

/**
 * The effective policy of a deployment: the allowlist intersected with the
 * namespaces this build knows, with the kill switch and the read-only mode
 * applied. An unknown namespace in the allowlist is ignored rather than a
 * deploy-time error — a typo must not take the read path down.
 */
export function remoteCachePolicy(env: Env): RemoteCachePolicy {
  if (truthy(env.REMOTE_CACHE_DISABLED)) return REMOTE_CACHE_OFF;
  const allowlist = (env.REMOTE_CACHE_NAMESPACES ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0 && name in REMOTE_TTL_POLICIES);
  if (!allowlist.length) return REMOTE_CACHE_OFF;
  return { namespaces: new Set(allowlist), readOnly: truthy(env.REMOTE_CACHE_READ_ONLY) };
}

/** The TTL policy of a namespace, or null when this build has no adapter for it. */
export function ttlPolicyOf(namespace: string): RemoteTtlPolicy | null {
  return REMOTE_TTL_POLICIES[namespace] ?? null;
}

/**
 * The freshness window of a positive entry: the namespace default, shortened
 * or lengthened by an upstream `Cache-Control: max-age` within the policy's
 * ceiling. A `no-store` is ignored — this cache is a shared read-through
 * tier, not a browser, and its own floor is what protects the upstream.
 */
export function positiveTtlMs(policy: RemoteTtlPolicy, upstreamMaxAgeSeconds: number | null): number {
  if (upstreamMaxAgeSeconds === null) return policy.positiveMs;
  const upstream = upstreamMaxAgeSeconds * 1000;
  if (!Number.isFinite(upstream) || upstream <= 0) return policy.positiveMs;
  return Math.min(Math.max(Math.round(upstream), 60_000), policy.maxUpstreamMaxAgeMs);
}

/** The `max-age` of an upstream `Cache-Control` header, or null. */
export function upstreamMaxAgeSeconds(cacheControl: string | null | undefined): number | null {
  const match = /(?:^|,)\s*max-age\s*=\s*"?(0|[1-9]\d*)/i.exec(cacheControl ?? "");
  return match ? Number(match[1]) : null;
}

/** The `Cache-Control` of a remote answer: fresh for what is left, then stale. */
export function remoteCacheControl(maxAgeSeconds: number, staleSeconds: number): string {
  const parts = [`public`, `max-age=${Math.max(0, Math.round(maxAgeSeconds))}`];
  if (staleSeconds > 0) parts.push(`stale-while-revalidate=${Math.round(staleSeconds)}`);
  return parts.join(", ");
}
