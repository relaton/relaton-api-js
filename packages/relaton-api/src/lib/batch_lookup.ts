// Batched document lookup: resolves many keys or identifier strings against
// storage v2 in a fixed number of round trips — one D1 batch of index
// lookups for every query, a second batch for the undated ("most recent
// reference") lane only when a query missed the identity lanes, and the body
// reads in parallel.
//
// The lanes and their precedence mirror GET /v3/documents/{key}'s identity
// path (getRealizationByDocid, resolveDocumentByKey, parseSlugRender): the
// stored key, a publisher-qualified realization docid, the normalised lookup
// keys (doc_keys), the record's identifiers, the pubid slug form, then the
// undated lane. Per-query options (relaton-api-js#406) carry the rest of the
// GET selection: `flavor` selects the publisher realization after the
// identity lane matched, `publication_date_before`/`after` select the edition
// through resolveDocumentByDateRange and filter it as GET does, and
// `all_parts` (or a `… (all parts)` query) synthesizes the family aggregate
// through resolveAllPartsDocument. A bare family code of an all-parts flavour
// (GB/T 15843) resolves its aggregate in the miss fallback, as GET does. A
// batch lookup never fetches remote-cache entries — the route does, after
// these matches.
import { normKey } from "../pubid/keys.ts";
import { lanesFor } from "../pubid/lanes.ts";
import { editionYearOf, parseId } from "../pubid/engine.ts";
import { docBodyOf, parseDocBody } from "./doc_bodies.ts";
import {
  allPartsBaseOf,
  applyPublicationDateFilter,
  isUndatedQuery,
  mostRecentReferenceData,
  parseDateBound,
  resolveAllPartsDocument,
  resolveDocumentByDateRange,
  type DateRange,
} from "./document_transforms.ts";
import { getRealization, PRIMARY_REALIZATION_DATA } from "./realizations.ts";
import { parseSlugRender } from "./resolve.ts";
import type { StorageV2Doc } from "./storage2.ts";

/** D1 caps a statement at 100 bound parameters; stay under it. */
const IN_CHUNK = 80;
/**
 * R2 body reads in flight at once. Measured on a 100-query batch: ~11 ms per
 * body either way, and 100 in flight was ~5% slower than 32 — the runtime
 * does not widen R2 read throughput with more concurrent gets, so stay at
 * the moderate bound.
 */
const BODY_CONCURRENCY = 32;
/** Option-driven selections (all-parts, date ranges, flavor swaps) in flight at once. */
const OPTION_CONCURRENCY = 16;

const DOC_COLUMNS = "key, flavor, file, data, digest, indexed_at";

export interface BatchLookupOptions {
  /** R2 body reads in flight at once (default 32). */
  concurrency?: number;
}

/**
 * The per-query options of a batch lookup (relaton-api-js#406). A bare string
 * query is the shorthand of `{ query }`.
 */
export interface BatchQueryOptions {
  query: string;
  /** Select a specific publisher realization, as GET's `?flavor=`. */
  flavor?: string;
  /** Publication date upper bound (exclusive, YYYY-MM-DD), as GET's `publication_date_before`. */
  publication_date_before?: string;
  /** Publication date lower bound (inclusive, YYYY-MM-DD), as GET's `publication_date_after`. */
  publication_date_after?: string;
  /** Resolve the synthesized all-parts aggregate of the query's family. */
  all_parts?: boolean;
}

export type BatchQueryInput = string | BatchQueryOptions;

/** How a batch query found its record. */
export type BatchMatchKind = "key" | "lookup" | "slug" | "docid" | "undated" | "all_parts" | "range";

export type BatchDocumentMatch =
  | {
    status: "found";
    query: string;
    matchedBy: BatchMatchKind;
    doc: StorageV2Doc;
    /** The Work's primary flavour for the access links (the matched record's flavour before a `flavor` selection). */
    primaryFlavor?: string;
    /** An all-parts aggregate: the answer carries no realization list. */
    allParts?: boolean;
  }
  | {
    status: "not_found";
    query: string;
    /** False when the query was an option selection (all-parts / date range): a miss there must not reach the remote cache. */
    remoteEligible?: boolean;
  }
  | { status: "error"; query: string; error: string };

interface DocRow {
  key: string;
  flavor: string;
  file: string;
  data: string | null;
  digest: string | null;
  indexed_at: string;
}

interface LookupRow extends DocRow {
  lookup: string;
}

interface IdentifierRow extends LookupRow {
  is_primary: number | null;
}

interface UndatedRow extends DocRow {
  year: number | null;
  undated_norm: string;
}

interface Picked {
  kind: BatchMatchKind;
  row: DocRow;
}

interface NormalizedQuery {
  /** The query as sent (the result's `query` field). */
  query: string;
  trimmed: string;
  flavor: string | null;
  range: DateRange | null;
  allParts: boolean;
  error?: string;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function marks(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** The options of a batch query item (a bare string is `{ query }`). */
export function batchQueryOf(input: BatchQueryInput): BatchQueryOptions {
  return typeof input === "string" ? { query: input } : input;
}

/**
 * Normalize one query input: trim the query, validate the publication-date
 * bounds (the same messages GET's 400 carries), and note the all-parts
 * selection (`all_parts: true` or the `… (all parts)` query form).
 */
function normalizeQuery(input: BatchQueryInput): NormalizedQuery {
  const options = batchQueryOf(input);
  const query = options.query;
  const trimmed = query.trim();
  let range: DateRange | null = null;
  let error: string | undefined;
  const beforeRaw = options.publication_date_before;
  const afterRaw = options.publication_date_after;
  if (beforeRaw !== undefined || afterRaw !== undefined) {
    const before = beforeRaw === undefined ? null : parseDateBound(beforeRaw);
    if (beforeRaw !== undefined && before === null) {
      error = `publication_date_before is not a valid YYYY-MM-DD date: ${beforeRaw}`;
    }
    const after = afterRaw === undefined ? null : parseDateBound(afterRaw);
    if (!error && afterRaw !== undefined && after === null) {
      error = `publication_date_after is not a valid YYYY-MM-DD date: ${afterRaw}`;
    }
    if (!error) range = { before, after };
  }
  const allParts = options.all_parts === true || allPartsBaseOf(trimmed) !== null;
  return { query, trimmed, flavor: options.flavor ?? null, range, allParts, ...(error ? { error } : {}) };
}

/** Run `work` over `items` with at most `limit` calls in flight, in input order. */
export async function mapPool<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return out;
}

/** A body is identified by the realization it belongs to, not by its work key. */
function docKeyOf(row: { key: string; flavor: string }): string {
  return `${row.flavor}\u0000${row.key}`;
}

/** The normalised lookup-key forms of a query, in the order the key route tries them. */
function lookupForms(query: string): string[] {
  const norm = normKey(query);
  const bare = norm.replace(/-/g, "");
  return bare === norm ? [norm] : [norm, bare];
}

// Parse the bodies of `rows` (inline or R2 content-addressed), bounded.
async function loadBodies(
  bucket: R2Bucket,
  rows: DocRow[],
  concurrency: number,
): Promise<Map<string, StorageV2Doc>> {
  const unique = new Map<string, DocRow>();
  for (const row of rows) {
    const id = docKeyOf(row);
    if (!unique.has(id)) unique.set(id, row);
  }
  const pending = [...unique.values()];
  const docs = new Map<string, StorageV2Doc>();
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
    while (next < pending.length) {
      const row = pending[next++]!;
      const data = parseDocBody(await docBodyOf(bucket, row));
      if (data) {
        docs.set(docKeyOf(row), { key: row.key, flavor: row.flavor, file: row.file, data, indexedAt: row.indexed_at });
      }
    }
  });
  await Promise.all(workers);
  return docs;
}

/**
 * Fetch a set of stored document keys in one D1 batch, bodies in parallel.
 * Keys that are not stored are absent from the result map.
 */
export async function getDocumentsByKeys(
  db: D1Database,
  bucket: R2Bucket,
  keys: string[],
  opts: BatchLookupOptions = {},
): Promise<Map<string, StorageV2Doc>> {
  const out = new Map<string, StorageV2Doc>();
  const unique = [...new Set(keys.filter((key) => key.length > 0))];
  if (!unique.length) return out;
  const stmts = chunks(unique, IN_CHUNK).map((chunk) =>
    db.prepare(`SELECT ${DOC_COLUMNS} FROM documents_v2 WHERE key IN (${marks(chunk.length)})`).bind(...chunk));
  const results = await db.batch<DocRow>(stmts);
  const rows = results.flatMap((res) => res.results ?? []);
  const docs = await loadBodies(bucket, rows, opts.concurrency ?? BODY_CONCURRENCY);
  for (const doc of docs.values()) out.set(doc.key, doc);
  return out;
}

/** The all-parts aggregate of a query: GET's all-parts branch (suffix or `all_parts: true`). */
async function resolveAllPartsQuery(
  db: D1Database,
  bucket: R2Bucket,
  item: NormalizedQuery,
): Promise<BatchDocumentMatch> {
  const base = allPartsBaseOf(item.trimmed) ?? item.trimmed;
  const aggregate = await resolveAllPartsDocument(db, base, bucket, {
    flavorHint: item.flavor,
    range: item.range,
  });
  const miss = { status: "not_found" as const, query: item.query, remoteEligible: false };
  if (!aggregate) return miss;
  if (item.flavor && item.flavor !== aggregate.flavor) return miss;
  let doc = aggregate;
  if (item.range) doc = { ...doc, data: applyPublicationDateFilter(doc.data, item.range) };
  return { status: "found", query: item.query, matchedBy: "all_parts", doc, allParts: true };
}

/** The edition a publication-date range selects, filtered as GET does. */
async function resolveRangeQuery(
  db: D1Database,
  bucket: R2Bucket,
  item: NormalizedQuery,
  range: DateRange,
): Promise<BatchDocumentMatch> {
  const miss = { status: "not_found" as const, query: item.query, remoteEligible: false };
  const selected = await resolveDocumentByDateRange(db, item.trimmed, range, item.flavor, bucket);
  if (!selected) return miss;
  const primaryFlavor = selected.flavor;
  let doc = selected;
  if (item.flavor && selected.flavor !== item.flavor) {
    const realization = await getRealization(db, selected.key, item.flavor, bucket);
    if (!realization) return miss;
    doc = realization;
  }
  doc = { ...doc, data: applyPublicationDateFilter(doc.data, range) };
  try {
    if (await isUndatedQuery(item.trimmed, doc)) {
      doc = { ...doc, data: await mostRecentReferenceData(doc.data, doc.flavor) };
    }
  } catch {
    // Keep the selected edition when the transform cannot run.
  }
  return { status: "found", query: item.query, matchedBy: "range", doc, primaryFlavor };
}

/**
 * Resolve many queries to stored records, in input order, one result per
 * query. A query is a string or an options object (relaton-api-js#406).
 *
 * Each bare query walks the identity lanes of GET /v3/documents/{key}: exact
 * key, unique realization docid, normalised lookup keys, recorded
 * identifiers, the pubid slug form, then the undated lane; a lane miss tries
 * the all-parts aggregate of a bare family code, as GET's miss fallback does.
 * Options run GET's other selections for that query: `flavor` swaps to the
 * requested realization (and fails the item when the Work has none),
 * `publication_date_before`/`after` select the edition in the range, and
 * `all_parts` resolves the aggregate; an invalid date is a per-query `error`
 * result and never fails the rest of the batch.
 */
export async function lookupDocumentsBatch(
  db: D1Database,
  bucket: R2Bucket,
  queries: BatchQueryInput[],
  opts: BatchLookupOptions = {},
): Promise<BatchDocumentMatch[]> {
  const items = queries.map(normalizeQuery);
  const results: (BatchDocumentMatch | undefined)[] = new Array(items.length).fill(undefined);
  const laneIndexes: number[] = [];
  const optionIndexes: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.error) {
      results[i] = { status: "error", query: item.query, error: item.error };
    } else if (!item.trimmed) {
      results[i] = { status: "not_found", query: item.query };
    } else if (item.allParts || item.range) {
      optionIndexes.push(i);
    } else {
      laneIndexes.push(i);
    }
  }

  // All-parts aggregates and publication-date ranges run GET's selection
  // helpers, bounded in flight.
  await mapPool(optionIndexes, OPTION_CONCURRENCY, async (index) => {
    const item = items[index]!;
    results[index] = item.allParts
      ? await resolveAllPartsQuery(db, bucket, item)
      : await resolveRangeQuery(db, bucket, item, item.range!);
  });

  if (!laneIndexes.length) return results as BatchDocumentMatch[];

  const laneQueries = laneIndexes.map((index) => items[index]!.trimmed);
  const nonEmpty = [...new Set(laneQueries.filter((query) => query.length > 0))];

  const exactKeys = new Set<string>();
  const lookupKeys = new Set<string>();
  const identifierKeys = new Set<string>();
  const realizationDocids = new Set<string>();
  const slugOf = new Map<string, string | null>();
  for (const query of nonEmpty) {
    exactKeys.add(query);
    for (const form of lookupForms(query)) lookupKeys.add(form);
    identifierKeys.add(query);
    realizationDocids.add(query);
    const slug = parseSlugRender(query);
    slugOf.set(query, slug);
    if (slug) {
      exactKeys.add(slug);
      for (const form of lookupForms(slug)) lookupKeys.add(form);
      identifierKeys.add(slug);
    }
  }

  const picked: (Picked | undefined)[] = laneQueries.map(() => undefined);

  // Stage 1: every identity-lane candidate in one D1 batch.
  const exactList = [...exactKeys];
  const lookupList = [...lookupKeys];
  const identifierList = [...identifierKeys];
  const realizationList = [...realizationDocids];
  const exactStmts = chunks(exactList, IN_CHUNK).map((chunk) =>
    db.prepare(`SELECT ${DOC_COLUMNS} FROM documents_v2 WHERE key IN (${marks(chunk.length)})`).bind(...chunk));
  const lookupStmts = chunks(lookupList, IN_CHUNK).map((chunk) =>
    db.prepare(
      `SELECT k.key AS lookup, d.key, d.flavor, d.file, d.data, d.digest, d.indexed_at
       FROM doc_keys k JOIN documents_v2 d ON d.key = k.document
       WHERE k.key IN (${marks(chunk.length)})`,
    ).bind(...chunk));
  const identifierStmts = chunks(identifierList, IN_CHUNK).map((chunk) =>
    db.prepare(
      `SELECT i.raw AS lookup, i.is_primary AS is_primary, d.key, d.flavor, d.file, d.data, d.digest, d.indexed_at
       FROM identifiers i JOIN documents_v2 d ON d.key = i.document
       WHERE i.raw IN (${marks(chunk.length)})`,
    ).bind(...chunk));
  const realizationStmts = chunks(realizationList, IN_CHUNK).map((chunk) =>
    db.prepare(
      `SELECT r.docid AS lookup, r.key, r.flavor, r.file,
              CASE WHEN r.data = ? THEN d.data ELSE r.data END AS data,
              COALESCE(r.digest, d.digest) AS digest, r.indexed_at
       FROM document_realizations r
       LEFT JOIN documents_v2 d ON r.data = ? AND d.key = r.key AND d.flavor = r.flavor
       WHERE r.docid IN (${marks(chunk.length)})`,
    ).bind(PRIMARY_REALIZATION_DATA, PRIMARY_REALIZATION_DATA, ...chunk));

  const stmts = [...exactStmts, ...lookupStmts, ...identifierStmts, ...realizationStmts];
  if (stmts.length) {
    const resultsBatch = await db.batch<Record<string, unknown>>(stmts);
    let at = 0;
    const exactHits = new Map<string, DocRow>();
    for (let i = 0; i < exactStmts.length; i++, at++) {
      for (const row of (resultsBatch[at]?.results ?? []) as unknown as DocRow[]) exactHits.set(row.key, row);
    }
    const lookupHits = new Map<string, DocRow>();
    for (let i = 0; i < lookupStmts.length; i++, at++) {
      for (const row of (resultsBatch[at]?.results ?? []) as unknown as LookupRow[]) {
        const existing = lookupHits.get(row.lookup);
        if (!existing || row.key < existing.key) lookupHits.set(row.lookup, row);
      }
    }
    const identifierHits = new Map<string, IdentifierRow>();
    for (let i = 0; i < identifierStmts.length; i++, at++) {
      for (const row of (resultsBatch[at]?.results ?? []) as unknown as IdentifierRow[]) {
        const existing = identifierHits.get(row.lookup);
        const primary = Number(row.is_primary ?? 0);
        const existingPrimary = Number(existing?.is_primary ?? 0);
        if (!existing || primary > existingPrimary || (primary === existingPrimary && row.key > existing.key)) {
          identifierHits.set(row.lookup, row);
        }
      }
    }
    const realizationHits = new Map<string, LookupRow[]>();
    for (let i = 0; i < realizationStmts.length; i++, at++) {
      for (const row of (resultsBatch[at]?.results ?? []) as unknown as LookupRow[]) {
        const list = realizationHits.get(row.lookup);
        if (list) list.push(row);
        else realizationHits.set(row.lookup, [row]);
      }
    }

    for (let i = 0; i < laneQueries.length; i++) {
      const query = laneQueries[i]!;
      if (!query) continue;
      const exact = exactHits.get(query);
      if (exact) {
        picked[i] = { kind: "key", row: exact };
        continue;
      }
      const realizationRows = realizationHits.get(query);
      if (realizationRows?.length === 1) {
        picked[i] = { kind: "docid", row: realizationRows[0]! };
        continue;
      }
      const lookup = lookupForms(query).map((form) => lookupHits.get(form)).find(Boolean);
      if (lookup) {
        picked[i] = { kind: "lookup", row: lookup };
        continue;
      }
      const identifier = identifierHits.get(query);
      if (identifier) {
        picked[i] = { kind: "docid", row: identifier };
        continue;
      }
      const slug = slugOf.get(query);
      if (slug) {
        const slugExact = exactHits.get(slug);
        if (slugExact) {
          picked[i] = { kind: "slug", row: slugExact };
          continue;
        }
        const slugLookup = lookupForms(slug).map((form) => lookupHits.get(form)).find(Boolean);
        if (slugLookup) {
          picked[i] = { kind: "slug", row: slugLookup };
          continue;
        }
        const slugIdentifier = identifierHits.get(slug);
        if (slugIdentifier) {
          picked[i] = { kind: "slug", row: slugIdentifier };
          continue;
        }
      }
    }
  }

  // Stage 2: the undated lane for the queries the identity lanes missed —
  // only an identifier with no edition year of its own enters it.
  const missed = laneQueries.map((query, i) => (picked[i] || !query ? -1 : i)).filter((i) => i >= 0);
  // The lane positions of the misses whose all-parts lane token has rows in
  // the projection (GET's miss fallback: a bare family code answers its
  // aggregate). One batch of probes for every miss replaces a query per miss.
  const familyPositions = new Set<number>();
  if (missed.length) {
    const candidates: { index: number; lanes: string[] }[] = [];
    const allPartsByIndex = new Map<number, string[]>();
    const allPartsTokens = new Set<string>();
    for (const index of missed) {
      const query = laneQueries[index]!;
      let probe;
      try {
        probe = await lanesFor(query, null);
      } catch {
        continue;
      }
      if (probe.allParts.length) {
        allPartsByIndex.set(index, probe.allParts);
        for (const token of probe.allParts) allPartsTokens.add(token);
      }
      let undatedEligible = false;
      try {
        const parsed = await parseId(query, undefined);
        undatedEligible = parsed.ok && editionYearOf(parsed.id) == null;
      } catch {
        // Not an undated identifier query.
      }
      if (undatedEligible && probe.undated.length) candidates.push({ index, lanes: probe.undated });
    }
    if (allPartsTokens.size) {
      const probeStmts = chunks([...allPartsTokens], IN_CHUNK).map((chunk) =>
        db.prepare(`SELECT DISTINCT allparts_norm AS lane FROM documents_search WHERE allparts_norm IN (${marks(chunk.length)})`)
          .bind(...chunk));
      const probeRes = await db.batch<{ lane: string }>(probeStmts);
      const present = new Set(probeRes.flatMap((res) => res.results ?? []).map((row) => row.lane));
      if (present.size) {
        for (const [index, tokens] of allPartsByIndex) {
          if (tokens.some((token) => present.has(token))) familyPositions.add(index);
        }
      }
    }
    if (candidates.length) {
      const laneTokens = [...new Set(candidates.flatMap((candidate) => candidate.lanes))];
      const undatedStmts = chunks(laneTokens, IN_CHUNK).map((chunk) =>
        db.prepare(
          `SELECT s.key, s.flavor, s.year, s.undated_norm, d.file, d.data, d.digest, d.indexed_at
           FROM documents_search s JOIN documents_v2 d ON d.key = s.key
           WHERE s.undated_norm IN (${marks(chunk.length)})`,
        ).bind(...chunk));
      const undatedRes = await db.batch<Record<string, unknown>>(undatedStmts);
      const rows = undatedRes.flatMap((res) => res.results ?? []) as unknown as UndatedRow[];
      const byLane = new Map<string, UndatedRow[]>();
      for (const row of rows) {
        const list = byLane.get(row.undated_norm);
        if (list) list.push(row);
        else byLane.set(row.undated_norm, [row]);
      }
      for (const candidate of candidates) {
        let best: UndatedRow | undefined;
        for (const lane of candidate.lanes) {
          for (const row of byLane.get(lane) ?? []) {
            const year = row.year ?? -Infinity;
            const bestYear = best ? (best.year ?? -Infinity) : -Infinity;
            if (!best || year > bestYear || (year === bestYear && row.key < best.key)) best = row;
          }
        }
        if (best) picked[candidate.index] = { kind: "undated", row: best };
      }
    }
  }

  const selectedRows = picked.filter((entry): entry is Picked => entry !== undefined).map((entry) => entry.row);
  const docs = selectedRows.length
    ? await loadBodies(bucket, selectedRows, opts.concurrency ?? BODY_CONCURRENCY)
    : new Map<string, StorageV2Doc>();

  await mapPool(laneIndexes, OPTION_CONCURRENCY, async (resultIndex, laneIndex) => {
    const item = items[resultIndex]!;
    const query = laneQueries[laneIndex]!;
    const match = picked[laneIndex];
    if (!match) {
      // GET's miss fallback: a bare code of an all-parts family (GB/T 15843)
      // answers as its family aggregate — only for a miss whose all-parts
      // lane token matched a row in the probe above.
      if (familyPositions.has(laneIndex)) {
        const aggregate = await resolveAllPartsDocument(db, query, bucket, { flavorHint: item.flavor });
        if (aggregate) {
          results[resultIndex] = {
            status: "found", query: item.query, matchedBy: "all_parts", doc: aggregate, allParts: true,
          };
          return;
        }
      }
      results[resultIndex] = { status: "not_found", query: item.query };
      return;
    }
    let doc = docs.get(docKeyOf(match.row));
    if (!doc) {
      results[resultIndex] = { status: "not_found", query: item.query };
      return;
    }
    // A `flavor` selection swaps the matched record for the requested
    // realization; a Work without that realization is a miss.
    const primaryFlavor = doc.flavor;
    if (item.flavor && doc.flavor !== item.flavor) {
      const realization = await getRealization(db, doc.key, item.flavor, bucket);
      if (!realization) {
        results[resultIndex] = { status: "not_found", query: item.query };
        return;
      }
      doc = realization;
    }
    let found = doc;
    let matchedBy = match.kind;
    // Undated query: the most-recent-reference form of the newest edition,
    // exactly as GET /v3/documents/{key} serves it — whatever lane found
    // the edition (a stored undated key, an alias, or the undated lane
    // itself).
    try {
      if (await isUndatedQuery(query, doc)) {
        found = { ...doc, data: await mostRecentReferenceData(doc.data, doc.flavor) };
        matchedBy = "undated";
      }
    } catch {
      // Keep the stored edition when the transform cannot run.
    }
    results[resultIndex] = {
      status: "found", query: item.query, matchedBy, doc: found,
      ...(primaryFlavor ? { primaryFlavor } : {}),
    };
  });

  return results as BatchDocumentMatch[];
}
