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

import { parseItem, toXml } from "relaton";
import type { RemoteKey } from "../keys";
import { upstreamMaxAgeSeconds } from "../config";
import { UpstreamClient, type UpstreamBudget, type UpstreamOutcome } from "../upstream";
import type { AdapterContext, AdapterResult, RemoteAdapter } from "./types";
import { isbnAdapter } from "./isbn";
import {
  crossrefItemOf,
  doisClaimedBy,
  locationQueryOf,
  needsParentItem,
  parentQueryOf,
  relationDoisOf,
  type CrossrefWork,
} from "./crossref_item";

export type { AdapterContext, AdapterResult, RemoteAdapter } from "./types";

/** Bump when the Crossref → Relaton mapping changes: it invalidates every entry. */
export const DOI_GRAMMAR_VERSION = "crossref-1";

const DOI_ORG_RA_URL = "https://doi.org/ra/";
const CROSSREF_WORKS_URL = "https://api.crossref.org/works";

/** DOIs per batched relation-title request. */
export const RELATION_BATCH = 20;
/** Crossref rows an enrichment search reads before it picks its match. */
const ENRICHMENT_ROWS = 5;
/**
 * How long the optional enrichments (related-work titles, parent item,
 * publisher location) may take, from the moment the work answered
 * (relaton-api-js#381). Crossref's search endpoint answers in ~5-7 s from an
 * APAC colo, while the work lookup answers in ~1 s: the enrichments get this
 * window (long enough for the search to complete) with no retry after a
 * timeout, and never the whole fetch budget — a slow search used to retry
 * until the 15 s budget ran out (~14 s for a single cold DOI).
 */
export const ENRICHMENT_BUDGET_MS = 8_000;
// Enrichment calls: the whole enrichment window as the per-attempt timeout
// (a ~6 s search succeeds), and a second attempt only for a fast failure
// such as a 429 throttle.
const ENRICHMENT_REQUEST = { timeoutMs: ENRICHMENT_BUDGET_MS, maxAttempts: 2 } as const;

/** The agencies this build can parse. DataCite has its own payload shape. */
const SUPPORTED_AGENCIES = new Set(["Crossref"]);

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

/** The titles of every related work, in batched Crossref lookups (all batches at once). */
async function relationTitlesOf(
  ctx: AdapterContext,
  work: CrossrefWork,
  budget: UpstreamBudget,
): Promise<{ titles: Map<string, string[]>; calls: number }> {
  const dois = relationDoisOf(work);
  const titles = new Map<string, string[]>();
  const batches: string[][] = [];
  for (let i = 0; i < dois.length; i += RELATION_BATCH) batches.push(dois.slice(i, i + RELATION_BATCH));
  const outcomes = await Promise.all(batches.map((batch) => {
    const url = `${CROSSREF_WORKS_URL}?filter=${batch.map((doi) => `doi:${escape(doi)}`).join(",")}`
      + `&select=DOI,title&rows=${RELATION_BATCH}`;
    return ctx.client.get(url, budget, {}, ENRICHMENT_REQUEST);
  }));
  for (const outcome of outcomes) {
    if (!outcome.ok || outcome.response.status !== 200) continue;
    for (const item of crossrefItemsOf(outcome.response.text)) {
      const doi = typeof item.DOI === "string" ? item.DOI.toLowerCase() : null;
      const itemTitles = Array.isArray(item.title) ? item.title.filter((t): t is string => typeof t === "string") : [];
      if (doi && itemTitles.length) titles.set(doi, itemTitles);
    }
  }
  return { titles, calls: batches.length };
}

/** The parent book of a book part, for the authors and editors it carries. */
async function parentItemOf(
  ctx: AdapterContext,
  work: CrossrefWork,
  budget: UpstreamBudget,
): Promise<{ item: CrossrefWork | null; calls: number }> {
  const query = parentQueryOf(work);
  if (!query) return { item: null, calls: 0 };
  const url = `${CROSSREF_WORKS_URL}?query=${escape(query.query)}&filter=${escape(query.filter)}`
    + `&select=DOI,title,author,editor&rows=${ENRICHMENT_ROWS}`;
  const outcome = await ctx.client.get(url, budget, {}, ENRICHMENT_REQUEST);
  if (!outcome.ok || outcome.response.status !== 200) return { item: null, calls: 1 };
  const container = (work["container-title"] as string[] | undefined)?.[0];
  const item = crossrefItemsOf(outcome.response.text).find((candidate) =>
    Array.isArray(candidate.title) && typeof container === "string" && candidate.title.includes(container)
  );
  return { item: item ?? null, calls: 1 };
}

/** The `publisher-location` of the container, for a work that carries none. */
async function locationOf(
  ctx: AdapterContext,
  work: CrossrefWork,
  budget: UpstreamBudget,
): Promise<{ location: string | null; calls: number }> {
  const query = locationQueryOf(work);
  if (!query) return { location: null, calls: 0 };
  const url = `${CROSSREF_WORKS_URL}?query=${escape(query.query)}&filter=${escape(query.filter)}`
    + `&select=DOI,title,container-title,publisher-location&rows=${ENRICHMENT_ROWS}`;
  const outcome = await ctx.client.get(url, budget, {}, ENRICHMENT_REQUEST);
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

  // 1. doi.org's registration-agency answer and 2. the work itself, at once:
  // the agency lookup is one more round trip that the Crossref answer rarely
  // needs (it is only the verdict when the work itself has nothing to say),
  // so waiting for it in series added ~0.5-1 s to every cold fetch.
  const raUrl = `${DOI_ORG_RA_URL}${escape(doi)}`;
  const workUrl = `${CROSSREF_WORKS_URL}/${escape(doi)}`;
  const [agency, work] = await Promise.all([
    ctx.client.get(raUrl, ctx.budget),
    ctx.client.get(workUrl, ctx.budget),
  ]);
  calls += 2;

  let named: string | null = null;
  // "missing" = doi.org answers 404 or names no agency (a confirmed miss);
  // "unknown" = doi.org could not be read (the work decides; a 404 there is
  // not cached as a miss, since another agency may hold the DOI).
  let agencyState: "named" | "missing" | "unknown" = "unknown";
  if (agency.ok) {
    if (agency.response.status === 404) {
      agencyState = "missing";
    } else if (agency.response.status === 200) {
      named = registrationAgencyOf(agency.response.text);
      agencyState = named === null ? "missing" : "named";
    }
  }
  if (agencyState === "missing") {
    return { kind: "not_found", reason: "doi_not_registered", detail: `doi.org has no DOI ${doi}`, sourceUrl: raUrl, calls };
  }
  if (agencyState === "named" && !SUPPORTED_AGENCIES.has(named!)) {
    return {
      kind: "unsupported",
      reason: "agency_unsupported",
      detail: `${named} holds ${doi}; this deployment parses ${[...SUPPORTED_AGENCIES].join(", ")} only`,
      calls,
    };
  }

  if (!work.ok) return transientOf(work, calls, "crossref/works");
  if (work.response.status === 404) {
    if (agencyState === "unknown") {
      return {
        kind: "transient",
        calls,
        detail: `Crossref answered 404 for ${doi} while doi.org/ra could not be read`,
      };
    }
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

  // 3. Enrichment, in parallel, inside its own bounded window. None of it
  // may fail the fetch, and none of it may hold the fetch to the whole budget.
  const enrichBudget: UpstreamBudget = {
    deadlineAt: Math.min(ctx.budget.deadlineAt, Date.now() + ENRICHMENT_BUDGET_MS),
  };
  const [relations, parent, location] = await Promise.all([
    relationTitlesOf(ctx, message, enrichBudget),
    needsParentItem(message) ? parentItemOf(ctx, message, enrichBudget) : Promise.resolve({ item: null, calls: 0 }),
    typeof message["publisher-location"] === "string"
      ? Promise.resolve({ location: null, calls: 0 })
      : locationOf(ctx, message, enrichBudget),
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
  isbn: isbnAdapter,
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
