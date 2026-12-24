// The `doi` adapter (relaton-api-js#308): the Crossref flow of the Ruby gem,
// server-side.
//
// `Relaton::Doi.get` asks `doi.org/ra/<doi>` which registration agency holds
// the DOI, then reads that agency's API (lib/relaton/doi.rb,
// lib/relaton/doi/registration_agency.rb). The same two steps run here, with
// the gem's semantics for what an answer means:
//
// - a 404, or a registration-agency answer naming no agency, is a
//   *source-confirmed* miss — the only thing this adapter reports as
//   `not_found`, and the only thing the cache stores as a negative entry;
// - a DOI of an agency this build has no parser for (DataCite) is
//   `unsupported`: the read path answers 404 without caching anything, so a
//   real DOI is never poisoned as missing;
// - a throttle, a 5xx, a transport failure, an unreadable body, a payload
//   that fails the model or a payload naming another DOI is `transient`:
//   nothing is stored, and the caller serves a stale entry or a 503.
//
// The three enrichments the gem performs per item — the related works' titles,
// the parent book of a book part, the publisher location of a chapter — are
// optional: they run in parallel and each runs inside its own failure, so one
// that fails leaves the item without that field instead of failing the fetch
// (relaton/relaton#907: an enrichment failure must not abort a fetch).
//
// Relation titles are read in batches (`filter=doi:…&select=DOI,title`) where
// the gem spends one request per relation: a book with 25 `has-part`
// relations costs two requests here, not twenty-five.

import { parseItem, toXml, type RelatonItem } from "relaton";
import type { RemoteKey } from "../keys";
import { upstreamMaxAgeSeconds } from "../config";
import { UpstreamClient, type UpstreamBudget, type UpstreamOutcome } from "../upstream";
import {
  crossrefItemOf,
  doisClaimedBy,
  locationQueryOf,
  needsParentItem,
  parentQueryOf,
  relationDoisOf,
  type CrossrefWork,
} from "./crossref_item";

/** Bump when the Crossref → Relaton mapping changes: it invalidates every entry. */
export const DOI_GRAMMAR_VERSION = "crossref-1";

const DOI_ORG_RA_URL = "https://doi.org/ra/";
const CROSSREF_WORKS_URL = "https://api.crossref.org/works";

/** DOIs per batched relation-title request. */
export const RELATION_BATCH = 20;
/** Crossref rows an enrichment search reads before it picks its match. */
const ENRICHMENT_ROWS = 5;

/** The agencies this build can parse. DataCite has its own payload shape. */
const SUPPORTED_AGENCIES = new Set(["Crossref"]);

export interface AdapterContext {
  client: UpstreamClient;
  budget: UpstreamBudget;
  /** The `fetched` date stamped on a stored item, as the gem's `parse_fetched`. */
  fetchedOn: string;
}

export type AdapterResult =
  | {
      kind: "item";
      item: RelatonItem;
      json: string;
      xml: string;
      flavor: string;
      sourceUrl: string;
      upstream: { etag: string | null; lastModified: string | null; maxAgeSeconds: number | null };
      calls: number;
    }
  | { kind: "not_found"; reason: string; detail: string; sourceUrl: string | null; calls: number }
  | { kind: "unsupported"; reason: string; detail: string; calls: number }
  | { kind: "rejected"; reason: string; detail: string; calls: number }
  | { kind: "transient"; detail: string; calls: number };

export interface RemoteAdapter {
  namespace: string;
  grammarVersion: string;
  /** The hosts this adapter may call, for the per-host limits and the metrics. */
  hosts: readonly string[];
  flavorOf(identifier: string): string;
  fetch(ctx: AdapterContext, key: RemoteKey): Promise<AdapterResult>;
}

/**
 * The Relaton flavor of a DOI, as the gem's `Parser#create_bibitem` picks the
 * item class: a NIST, RFC, BIPM or IEEE DOI is that flavor's record.
 */
export function doiFlavorOf(doi: string): string {
  if (/\/nist/i.test(doi)) return "nist";
  if (/\/rfc\d+/i.test(doi)) return "ietf";
  if (/\/0026-1394\//i.test(doi)) return "bipm";
  if (/\/ieee/i.test(doi)) return "ieee";
  return "doi";
}

// `Relaton::Core::Escape.escape`: everything but `A-Za-z0-9_.-~` is
// percent-encoded, so a DOI's `/` reaches Crossref as `%2F` here exactly as it
// does from the gem.
function escape(text: string): string {
  return text.replace(/[^ a-zA-Z0-9_.\-~]+/g, (chunk) =>
    Array.from(new TextEncoder().encode(chunk), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("")
  ).replace(/ /g, "+");
}

function transientOf(outcome: Exclude<UpstreamOutcome, { ok: true }>, calls: number, stage: string): AdapterResult {
  return { kind: "transient", calls, detail: `${stage}: ${outcome.failure.kind} (${outcome.failure.detail})` };
}

/** The titles of every related work, in batched Crossref lookups. */
async function relationTitlesOf(ctx: AdapterContext, work: CrossrefWork): Promise<{ titles: Map<string, string[]>; calls: number }> {
  const dois = relationDoisOf(work);
  const titles = new Map<string, string[]>();
  let calls = 0;
  for (let i = 0; i < dois.length; i += RELATION_BATCH) {
    const batch = dois.slice(i, i + RELATION_BATCH);
    calls++;
    const url = `${CROSSREF_WORKS_URL}?filter=${batch.map((doi) => `doi:${escape(doi)}`).join(",")}`
      + `&select=DOI,title&rows=${RELATION_BATCH}`;
    const outcome = await ctx.client.get(url, ctx.budget);
    if (!outcome.ok || outcome.response.status !== 200) continue;
    for (const item of crossrefItemsOf(outcome.response.text)) {
      const doi = typeof item.DOI === "string" ? item.DOI.toLowerCase() : null;
      const itemTitles = Array.isArray(item.title) ? item.title.filter((t): t is string => typeof t === "string") : [];
      if (doi && itemTitles.length) titles.set(doi, itemTitles);
    }
  }
  return { titles, calls };
}

/** The parent book of a book part, for the authors and editors it carries. */
async function parentItemOf(ctx: AdapterContext, work: CrossrefWork): Promise<{ item: CrossrefWork | null; calls: number }> {
  const query = parentQueryOf(work);
  if (!query) return { item: null, calls: 0 };
  const url = `${CROSSREF_WORKS_URL}?query=${escape(query.query)}&filter=${escape(query.filter)}`
    + `&select=DOI,title,author,editor&rows=${ENRICHMENT_ROWS}`;
  const outcome = await ctx.client.get(url, ctx.budget);
  if (!outcome.ok || outcome.response.status !== 200) return { item: null, calls: 1 };
  const container = (work["container-title"] as string[] | undefined)?.[0];
  const item = crossrefItemsOf(outcome.response.text).find((candidate) =>
    Array.isArray(candidate.title) && typeof container === "string" && candidate.title.includes(container)
  );
  return { item: item ?? null, calls: 1 };
}

/** The `publisher-location` of the container, for a work that carries none. */
async function locationOf(ctx: AdapterContext, work: CrossrefWork): Promise<{ location: string | null; calls: number }> {
  const query = locationQueryOf(work);
  if (!query) return { location: null, calls: 0 };
  const url = `${CROSSREF_WORKS_URL}?query=${escape(query.query)}&filter=${escape(query.filter)}`
    + `&select=DOI,title,container-title,publisher-location&rows=${ENRICHMENT_ROWS}`;
  const outcome = await ctx.client.get(url, ctx.budget);
  if (!outcome.ok || outcome.response.status !== 200) return { location: null, calls: 1 };
  const match = crossrefItemsOf(outcome.response.text).find((candidate) =>
    typeof candidate["publisher-location"] === "string"
    && Array.isArray(candidate["container-title"])
    && candidate["container-title"].includes(query.containerTitle)
  );
  return { location: (match?.["publisher-location"] as string | undefined) ?? null, calls: 1 };
}

async function fetchDoi(ctx: AdapterContext, key: RemoteKey): Promise<AdapterResult> {
  const doi = key.identifier;
  let calls = 0;

  // 1. Which registration agency holds this DOI.
  const raUrl = `${DOI_ORG_RA_URL}${escape(doi)}`;
  const agency = await ctx.client.get(raUrl, ctx.budget);
  calls++;
  if (!agency.ok) {
    if (agency.failure.kind === "status" && agency.failure.status === 404) {
      return { kind: "not_found", reason: "doi_not_registered", detail: `doi.org has no DOI ${doi}`, sourceUrl: raUrl, calls };
    }
    return transientOf(agency, calls, "doi.org/ra");
  }
  if (agency.response.status === 404) {
    return { kind: "not_found", reason: "doi_not_registered", detail: `doi.org has no DOI ${doi}`, sourceUrl: raUrl, calls };
  }
  if (agency.response.status !== 200) {
    return { kind: "transient", calls, detail: `doi.org/ra answered ${agency.response.status} for ${doi}` };
  }
  const named = registrationAgencyOf(agency.response.text);
  if (named === null) {
    return {
      kind: "not_found",
      reason: "doi_not_registered",
      detail: `doi.org names no registration agency for ${doi}`,
      sourceUrl: raUrl,
      calls,
    };
  }
  if (!SUPPORTED_AGENCIES.has(named)) {
    return {
      kind: "unsupported",
      reason: "agency_unsupported",
      detail: `${named} holds ${doi}; this deployment parses ${[...SUPPORTED_AGENCIES].join(", ")} only`,
      calls,
    };
  }

  // 2. The work itself.
  const workUrl = `${CROSSREF_WORKS_URL}/${escape(doi)}`;
  const work = await ctx.client.get(workUrl, ctx.budget);
  calls++;
  if (!work.ok) return transientOf(work, calls, "crossref/works");
  if (work.response.status === 404) {
    return { kind: "not_found", reason: "crossref_404", detail: `Crossref has no work ${doi}`, sourceUrl: workUrl, calls };
  }
  if (work.response.status !== 200) {
    return { kind: "transient", calls, detail: `Crossref answered ${work.response.status} for ${doi}` };
  }
  const message = crossrefMessageOf(work.response.text);
  if (!message) return { kind: "transient", calls, detail: `Crossref's answer for ${doi} is not a work` };
  const messageDoi = typeof message.DOI === "string" ? message.DOI.toLowerCase() : null;
  if (messageDoi !== doi) {
    // A payload naming another DOI is not this document: store nothing.
    return {
      kind: "rejected",
      reason: "identity_mismatch",
      calls,
      detail: `identity mismatch: asked for ${doi}, Crossref answered ${messageDoi ?? "no DOI"}`,
    };
  }

  // 3. Enrichment, in parallel. None of it may fail the fetch.
  const [relations, parent, location] = await Promise.all([
    relationTitlesOf(ctx, message),
    needsParentItem(message) ? parentItemOf(ctx, message) : Promise.resolve({ item: null, calls: 0 }),
    typeof message["publisher-location"] === "string"
      ? Promise.resolve({ location: null, calls: 0 })
      : locationOf(ctx, message),
  ]);
  calls += relations.calls + parent.calls + location.calls;

  // 4. The item, validated against the model and against the requested DOI.
  const built = crossrefItemOf(message, {
    relationTitles: relations.titles,
    parentItem: parent.item,
    location: location.location,
  }, { fetchedOn: ctx.fetchedOn });

  if (!doisClaimedBy(built).includes(doi)) {
    return {
      kind: "rejected",
      reason: "identity_mismatch",
      calls,
      detail: `identity mismatch: the parsed item of ${doi} does not claim that DOI`,
    };
  }
  const parsed = parseItem(built);
  if (!parsed.ok) {
    return {
      kind: "rejected",
      reason: "model_invalid",
      calls,
      detail: `the parsed item of ${doi} fails the model: ${
        parsed.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ")}`,
    };
  }

  return {
    kind: "item",
    item: parsed.item,
    json: JSON.stringify(parsed.item),
    xml: toXml(parsed.item),
    flavor: doiFlavorOf(doi),
    sourceUrl: workUrl,
    upstream: {
      etag: work.response.headers.get("etag"),
      lastModified: work.response.headers.get("last-modified"),
      maxAgeSeconds: upstreamMaxAgeSeconds(work.response.headers.get("cache-control")),
    },
    calls,
  };
}

export const doiAdapter: RemoteAdapter = {
  namespace: "doi",
  grammarVersion: DOI_GRAMMAR_VERSION,
  hosts: ["doi.org", "api.crossref.org"],
  flavorOf: doiFlavorOf,
  fetch: fetchDoi,
};

/** Every adapter of this build, by namespace: a new upstream adds an entry here and no route change. */
export const REMOTE_ADAPTERS: Readonly<Record<string, RemoteAdapter>> = {
  doi: doiAdapter,
};

/** The `message.items` array of a Crossref search answer. */
function crossrefItemsOf(text: string): CrossrefWork[] {
  const parsed = parseJson(text);
  const items = (parsed as { message?: { items?: unknown } } | null)?.message?.items;
  return Array.isArray(items) ? items.filter((item): item is CrossrefWork => !!item && typeof item === "object") : [];
}

/** The `message` object of a Crossref work answer (`status: "ok"`). */
function crossrefMessageOf(text: string): CrossrefWork | null {
  const body = parseJson(text) as { status?: string; message?: unknown } | null;
  if (body?.status !== "ok" || !body.message || typeof body.message !== "object") return null;
  return body.message as CrossrefWork;
}

/**
 * The registration agency doi.org names for a DOI, or null when it names
 * none (`DOI does not exist`, `Invalid DOI`, an empty answer).
 */
export function registrationAgencyOf(text: string): string | null {
  const parsed = parseJson(text);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  const agency = (first as { RA?: unknown } | null)?.RA;
  return typeof agency === "string" && agency.length > 0 ? agency : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
