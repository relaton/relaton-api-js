// The `isbn` adapter (relaton-api-js#376): OpenLibrary, as
// `Relaton::Isbn::OpenLibrary` reads it in the Ruby gem (lib/relaton/isbn/).
//
// `https://openlibrary.org/api/volumes/brief/isbn/<isbn13>.json` answers a
// single record keyed by the edition id, carrying the title, subtitle,
// authors, publishers, publish places and dates the gem's parser maps onto a
// Relaton item with `ext.flavor = "isbn"` — one request for the whole item.
//
// The classification matches the `doi` adapter's:
// - a 404, or a 200 whose `records` map is empty, is a source-confirmed miss
//   (`not_found`, negative-cached);
// - a throttle, a 5xx or an unreadable body is `transient` (nothing stored);
// - a payload naming another ISBN, with no title, or that fails the model is
//   `rejected` (nothing stored).

import { parseItem, toXml } from "relaton";
import { isbnOf, type RemoteKey } from "../keys";
import { upstreamMaxAgeSeconds } from "../config";
import type { UpstreamOutcome } from "../upstream";
import type { AdapterContext, AdapterResult, RemoteAdapter } from "./types";

/** Bump when the OpenLibrary → Relaton mapping changes: it invalidates every entry. */
export const ISBN_GRAMMAR_VERSION = "openlibrary-1";

const OPENLIBRARY_BRIEF_URL = "https://openlibrary.org/api/volumes/brief/isbn";

const ISBN_FLAVOR = "isbn";

/** The item's flavor is always `isbn`; the identifier does not pick another. */
export function isbnFlavorOf(_isbn: string): string {
  return ISBN_FLAVOR;
}

interface OpenLibraryAuthor {
  name?: string;
  url?: string;
}

interface OpenLibraryVolume {
  recordURL?: string;
  data?: {
    title?: string;
    subtitle?: string;
    authors?: OpenLibraryAuthor[];
    publishers?: { name?: string }[];
    publish_places?: { name?: string }[];
  };
  details?: { bib_key?: string };
  publishDates?: string[];
}

interface OpenLibraryBrief {
  records?: Record<string, OpenLibraryVolume>;
}

/**
 * The Relaton item of an OpenLibrary brief-volume record, the fields
 * `Relaton::Isbn::Parser` sets in the same shapes: the title and subtitle,
 * the ISBN the record is filed under, the record URL, the authors (persons,
 * role author) and publishers (organizations, role publisher), the publish
 * dates, the publish places, and `ext.flavor = "isbn"`.
 */
export function openLibraryItemOf(
  volume: OpenLibraryVolume,
  isbn13: string,
  options: { fetchedOn: string },
): Record<string, unknown> {
  const titles: Record<string, unknown>[] = [];
  const title = typeof volume.data?.title === "string" ? volume.data.title.trim() : "";
  if (title) titles.push({ content: title, type: "main" });
  const subtitle = typeof volume.data?.subtitle === "string" ? volume.data.subtitle.trim() : "";
  if (subtitle) titles.push({ content: subtitle, type: "subtitle" });

  const contributors: Record<string, unknown>[] = [];
  for (const author of volume.data?.authors ?? []) {
    const name = typeof author?.name === "string" ? author.name.trim() : "";
    if (!name) continue;
    contributors.push({
      role: [{ type: "author" }],
      person: {
        name: { completename: { content: name } },
        ...(typeof author.url === "string" && author.url ? { uri: [{ content: author.url }] } : {}),
      },
    });
  }
  for (const publisher of volume.data?.publishers ?? []) {
    const name = typeof publisher?.name === "string" ? publisher.name.trim() : "";
    if (!name) continue;
    contributors.push({
      role: [{ type: "publisher" }],
      organization: { name: [{ content: name }] },
    });
  }

  const dates = (volume.publishDates ?? [])
    .filter((date): date is string => typeof date === "string" && date.trim().length > 0)
    .map((date) => ({ type: "published", at: date.trim() }));

  const places = (volume.data?.publish_places ?? [])
    .map((place) => (typeof place?.name === "string" ? place.name.trim() : ""))
    .filter((name) => name.length > 0)
    .map((city) => ({ city }));

  return {
    fetched: options.fetchedOn,
    ...(titles.length ? { title: titles } : {}),
    docidentifier: [{ content: isbn13, type: "ISBN", primary: true }],
    ...(typeof volume.recordURL === "string" && volume.recordURL ? { source: [{ content: volume.recordURL, type: "src" }] } : {}),
    ...(contributors.length ? { contributor: contributors } : {}),
    ...(dates.length ? { date: dates } : {}),
    ...(places.length ? { place: places } : {}),
    ext: { flavor: ISBN_FLAVOR },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function transientOf(outcome: Exclude<UpstreamOutcome, { ok: true }>, stage: string): AdapterResult {
  return { kind: "transient", calls: 1, detail: `${stage}: ${outcome.failure.kind} (${outcome.failure.detail})` };
}

async function fetchIsbn(ctx: AdapterContext, key: RemoteKey): Promise<AdapterResult> {
  const isbn = key.identifier; // canonical ISBN-13
  const url = `${OPENLIBRARY_BRIEF_URL}/${isbn}.json`;
  const answer = await ctx.client.get(url, ctx.budget);
  if (!answer.ok) return transientOf(answer, "openlibrary");
  if (answer.response.status === 404) {
    return { kind: "not_found", reason: "isbn_not_found", detail: `OpenLibrary has no record for ISBN ${isbn}`, sourceUrl: url, calls: 1 };
  }
  if (answer.response.status !== 200) {
    return { kind: "transient", calls: 1, detail: `OpenLibrary answered ${answer.response.status} for ${isbn}` };
  }
  const body = parseJson(answer.response.text) as OpenLibraryBrief | null;
  const records = body && typeof body === "object" && body.records && typeof body.records === "object"
    ? Object.values(body.records).filter((volume): volume is OpenLibraryVolume => !!volume && typeof volume === "object")
    : [];
  if (!records.length) {
    return { kind: "not_found", reason: "isbn_not_found", detail: `OpenLibrary has no record for ISBN ${isbn}`, sourceUrl: url, calls: 1 };
  }
  const volume = records[0]!;
  const bibKey = volume.details?.bib_key;
  const claimed = typeof bibKey === "string" ? isbnOf(bibKey) : null;
  if (claimed !== isbn) {
    return {
      kind: "rejected",
      reason: "identity_mismatch",
      calls: 1,
      detail: `identity mismatch: asked for ${isbn}, OpenLibrary answered ${claimed ?? "no ISBN"}`,
    };
  }
  const title = typeof volume.data?.title === "string" ? volume.data.title.trim() : "";
  if (!title) {
    return { kind: "rejected", reason: "model_invalid", calls: 1, detail: `OpenLibrary record for ${isbn} has no title` };
  }
  const built = openLibraryItemOf(volume, isbn, { fetchedOn: ctx.fetchedOn });
  const parsed = parseItem(built);
  if (!parsed.ok) {
    return {
      kind: "rejected",
      reason: "model_invalid",
      calls: 1,
      detail: `the parsed item of ${isbn} fails the model: ${
        parsed.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ")}`,
    };
  }
  const sourceUrl = typeof volume.recordURL === "string" && volume.recordURL ? volume.recordURL : url;
  return {
    kind: "item",
    item: parsed.item,
    json: JSON.stringify(parsed.item),
    xml: toXml(parsed.item),
    flavor: ISBN_FLAVOR,
    sourceUrl,
    upstream: {
      etag: answer.response.headers.get("etag"),
      lastModified: answer.response.headers.get("last-modified"),
      maxAgeSeconds: upstreamMaxAgeSeconds(answer.response.headers.get("cache-control")),
    },
    calls: 1,
  };
}

export const isbnAdapter: RemoteAdapter = {
  namespace: "isbn",
  grammarVersion: ISBN_GRAMMAR_VERSION,
  hosts: ["openlibrary.org"],
  flavorOf: isbnFlavorOf,
  fetch: fetchIsbn,
};
