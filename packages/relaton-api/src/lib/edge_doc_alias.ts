// relaton-api-js#388: an edge-cache alias for GET /v3/documents/{key}.
//
// The version-stamped document cache key carries the record's `indexed_at`,
// which is only known after a D1 lookup (and an R2 body read). A short-lived
// pointer keyed by the request URL + negotiated representation holds the
// version-stamped key, so a warm hit answers with zero D1 queries.
//
// Invalidation: the pointer records the flavour's epoch as read from a
// per-flavour edge-cache marker; an ingest bumps the marker (bumpFlavorEpoch)
// so a pointer minted before it no longer matches. Edge cache is per-colo, so
// a colo that did not run the ingest keeps its old pointer until the pointer's
// TTL (DOC_ALIAS_CACHE) expires — the staleness window is bounded by that TTL.
// All keys carry `a=1`, a parameter no version-stamped key has.

const edgeOf = () => (caches as unknown as { default: Cache }).default;

export const DOC_ALIAS_CACHE = "public, max-age=300";

export function docAliasCacheKey(url: string, type: string): Request {
  const canonical = new URL(url);
  canonical.searchParams.sort();
  canonical.searchParams.set("f", type);
  canonical.searchParams.set("a", "1");
  return new Request(canonical.toString(), { method: "GET" });
}

export interface DocAliasPointer {
  target: string;
  flavor: string;
  epoch: string;
}

const FLAVOR_EPOCH_PREFIX = "https://edge.relaton.invalid/__flavor-epoch/";

function flavorEpochKey(flavor: string): Request {
  return new Request(`${FLAVOR_EPOCH_PREFIX}${encodeURIComponent(flavor)}`, { method: "GET" });
}

/** The flavour's edge-cached epoch, "" when none was stored in this colo. */
export async function currentFlavorEpoch(flavor: string, edge: Cache = edgeOf()): Promise<string> {
  try {
    const hit = await edge.match(flavorEpochKey(flavor));
    return hit ? (await hit.text()).trim() : "";
  } catch {
    return "";
  }
}

/** Bump the flavour's epoch after an ingest: every pointer of the flavour minted before it is stale. */
export async function bumpFlavorEpoch(flavor: string, edge: Cache = edgeOf()): Promise<void> {
  try {
    await edge.put(flavorEpochKey(flavor), new Response(String(Date.now()), {
      headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=31536000" },
    }));
  } catch { /* cache unavailable — the pointer TTL bounds the staleness */ }
}

export async function readDocAliasPointer(edge: Cache, key: Request): Promise<DocAliasPointer | null> {
  try {
    const hit = await edge.match(key);
    if (!hit) return null;
    const parsed = JSON.parse(await hit.text()) as Partial<DocAliasPointer>;
    if (typeof parsed.target !== "string" || typeof parsed.flavor !== "string" || typeof parsed.epoch !== "string") return null;
    return { target: parsed.target, flavor: parsed.flavor, epoch: parsed.epoch };
  } catch {
    return null;
  }
}
