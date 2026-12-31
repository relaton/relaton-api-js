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
// undated lane. A batch lookup never fetches remote-cache entries, all-parts
// aggregates or publication-date ranges — those stay GET-only.
import { normKey } from "../pubid/keys.ts";
import { lanesFor } from "../pubid/lanes.ts";
import { editionYearOf, parseId } from "../pubid/engine.ts";
import { docBodyOf, parseDocBody } from "./doc_bodies.ts";
import { isUndatedQuery, mostRecentReferenceData } from "./document_transforms.ts";
import { PRIMARY_REALIZATION_DATA } from "./realizations.ts";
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

const DOC_COLUMNS = "key, flavor, file, data, digest, indexed_at";

export interface BatchLookupOptions {
  /** R2 body reads in flight at once (default 32). */
  concurrency?: number;
}

/** How a batch query found its record. */
export type BatchMatchKind = "key" | "lookup" | "slug" | "docid" | "undated";

export type BatchDocumentMatch =
  | { status: "found"; query: string; matchedBy: BatchMatchKind; doc: StorageV2Doc }
  | { status: "not_found"; query: string };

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

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function marks(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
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

/**
 * Resolve many queries to stored records, in input order, one result per
 * query. Each query walks the identity lanes of GET /v3/documents/{key}:
 * exact key, unique realization docid, normalised lookup keys, recorded
 * identifiers, the pubid slug form, then the undated lane.
 */
export async function lookupDocumentsBatch(
  db: D1Database,
  bucket: R2Bucket,
  queries: string[],
  opts: BatchLookupOptions = {},
): Promise<BatchDocumentMatch[]> {
  const trimmed = queries.map((query) => query.trim());
  const nonEmpty = [...new Set(trimmed.filter((query) => query.length > 0))];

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

  const picked: (Picked | undefined)[] = trimmed.map(() => undefined);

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
    const results = await db.batch<Record<string, unknown>>(stmts);
    let at = 0;
    const exactHits = new Map<string, DocRow>();
    for (let i = 0; i < exactStmts.length; i++, at++) {
      for (const row of (results[at]?.results ?? []) as unknown as DocRow[]) exactHits.set(row.key, row);
    }
    const lookupHits = new Map<string, DocRow>();
    for (let i = 0; i < lookupStmts.length; i++, at++) {
      for (const row of (results[at]?.results ?? []) as unknown as LookupRow[]) {
        const existing = lookupHits.get(row.lookup);
        if (!existing || row.key < existing.key) lookupHits.set(row.lookup, row);
      }
    }
    const identifierHits = new Map<string, IdentifierRow>();
    for (let i = 0; i < identifierStmts.length; i++, at++) {
      for (const row of (results[at]?.results ?? []) as unknown as IdentifierRow[]) {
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
      for (const row of (results[at]?.results ?? []) as unknown as LookupRow[]) {
        const list = realizationHits.get(row.lookup);
        if (list) list.push(row);
        else realizationHits.set(row.lookup, [row]);
      }
    }

    for (let i = 0; i < trimmed.length; i++) {
      const query = trimmed[i]!;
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
  const missed = trimmed.map((query, i) => (picked[i] || !query ? -1 : i)).filter((i) => i >= 0);
  if (missed.length) {
    const candidates: { index: number; lanes: string[] }[] = [];
    for (const index of missed) {
      const query = trimmed[index]!;
      let lanes: string[] = [];
      try {
        const parsed = await parseId(query, undefined);
        if (!parsed.ok || editionYearOf(parsed.id) != null) continue;
        lanes = (await lanesFor(query, null)).undated;
      } catch {
        continue;
      }
      if (lanes.length) candidates.push({ index, lanes });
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

  const results: BatchDocumentMatch[] = [];
  for (let i = 0; i < queries.length; i++) {
    const query = queries[i] ?? "";
    const match = picked[i];
    const doc = match ? docs.get(docKeyOf(match.row)) : undefined;
    if (!match || !doc) {
      results.push({ status: "not_found", query });
      continue;
    }
    let found = doc;
    let matchedBy: BatchMatchKind = match.kind;
    // Undated query: the most-recent-reference form of the newest edition,
    // exactly as GET /v3/documents/{key} serves it — whatever lane found the
    // edition (a stored undated key, an alias, or the undated lane itself).
    try {
      if (await isUndatedQuery(trimmed[i]!, doc)) {
        found = { ...doc, data: await mostRecentReferenceData(doc.data, doc.flavor) };
        matchedBy = "undated";
      }
    } catch {
      // Keep the stored edition when the transform cannot run.
    }
    results.push({ status: "found", query, matchedBy, doc: found });
  }
  return results;
}
