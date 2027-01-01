// GET /v3/resolve (epic #175, issue #176): an identifier string -> the
// pubid parse and the candidate records it names. Discovery, never
// authority (relaton#535): candidates are ranked pointers into the index.
//
// Two families of lanes, merged at each document's best tier:
//   - identity lanes (from the wave-1 resolver, #185): the stored key, the
//     lookup keys, the pubid slug and the primary docid - cheap index
//     lookups that answer for any flavor, the PARG ones included;
//   - engine lanes: the input is parsed by a worker @pubid/pubid grammar
//     (pubid/engine.ts), D1 prefilters over narrow index lanes, and each
//     row is parsed by the same grammar.
// Only when both come up empty do the text lanes run: the docid substring
// and the trigram phrase.
//
// Cost: a warm grammar parse is a few ms of CPU, so the rows parsed per
// request are capped (confirmMax) and cached per isolate - the lanes put
// the likeliest rows first, so the cap trims the tail, never the exact
// record.
import { exactMatch, subsetMatch } from "@pubid/pubid/dist/model/subset-match.js";
import { normKey } from "../pubid/keys.ts";
import { encodeCursor } from "./cursor";
import { lanesFromParse, placeholders, type LaneProbe } from "../pubid/lanes.ts";
import { LANE_CANDIDATES } from "./rank";
import {
  componentsOf,
  editionYearOf,
  emptyParseStats,
  parseId,
  rootDocument,
  undatedHuman,
  type ParseReason,
  type ParseResult,
  type ParseStats,
  type PubidId,
} from "../pubid/engine";
import { PARSE_COUNTERS, PhaseTimings } from "./timing";
import { getDocument, getDocumentByDocid, getDocumentByLookupKey, type StorageV2Doc } from "./storage2";
import { multiRealizationFlavorsByKey, isResellerRealization, realizationFlavorsColumn } from "./realizations";
// The pubid-scheme slug resolver: the flavor-type registrations (worker-safe
// set) and the fs-free pubid-urn module. Deep import: the package root drags
// the corpus loader, which statically imports node:fs.
import { fromSlug } from "@pubid/pubid/dist/pubid-urn/index.js";
import "./slug_registry";
import type { ResolveCandidate, ResolveResponse as ResolveResult } from "../routes/resolve_schema";

export type { ResolveCandidate, ResolveResponse as ResolveResult } from "../routes/resolve_schema";
export type MatchTier = ResolveCandidate["match"];
/** The tier names the search rank contract and validate use (lib/rank). */
export type ResolveTier = MatchTier;

export interface ResolveRow {
  key: string;
  flavor: string;
  docid: string | null;
  title: string | null;
  year: number | null;
  /** The stored realization flavours, when the query carried them (#359). */
  realization_flavors?: string | null;
}

type Row = ResolveRow;

// The tier order is the ranking. Each tier has a base score; within a
// tier each later candidate steps down a little, never crossing tiers.
export const TIER_ORDER: MatchTier[] = [
  "exact", "lookup", "slug", "docid", "dated", "undated", "subset", "supplement", "substring", "fuzzy",
];
const TIER_BASE: Record<MatchTier, number> = {
  exact: 1, lookup: 0.95, slug: 0.95, docid: 0.95,
  dated: 0.9, undated: 0.8, subset: 0.75, supplement: 0.7,
  substring: 0.6, fuzzy: 0.5,
};
const STEP = 0.01;
const FUZZY_STEP = 0.02;
const LANE_LIMIT = 25;
// Rows a normalized lookup key may yield: one document in the ordinary
// case, the publisher's row plus a reseller's realization for a resold
// designation (relaton-api-js#333). The identifiers index lane stays at
// one row: ISO records carry the generated "iso-undated" identifier on
// every edition, so a raw-id match can list all of them, and dedupe would
// keep those rows as "docid" over the engine's "undated" tier.
const LOOKUP_ROWS = 10;
const MIN_FUZZY = 4;
// Rows parsed per request: about 6 ms of CPU each for the iso grammar.
function confirmMax(limit: number): number {
  return Math.min(30, Math.max(12, limit * 2));
}

// Row parses repeat across requests (popular documents, their editions),
// so the isolate keeps a small LRU of docid -> parse. A Map keeps
// insertion order: re-inserting on a hit moves the entry to the end.
const PARSE_CACHE_MAX = 2000;
const parseCache = new Map<string, PubidId | null>();
async function parseRow(docid: string, flavor: string, stats: ParseStats): Promise<PubidId | null> {
  const key = `${flavor}\u0000${docid}`;
  if (parseCache.has(key)) {
    stats.cacheHits++;
    const hit = parseCache.get(key)!;
    parseCache.delete(key);
    parseCache.set(key, hit);
    return hit;
  }
  const parsed = await parseId(docid, flavor, stats);
  if (!parsed.ok && parsed.reason === "engine_unavailable") return null;
  const id = parsed.ok ? parsed.id : null;
  parseCache.set(key, id);
  if (parseCache.size > PARSE_CACHE_MAX) parseCache.delete(parseCache.keys().next().value!);
  return id;
}

function stepped(base: number, i: number, step: number): number {
  return Math.round(Math.max(base - step * i, base - 0.04) * 1000) / 1000;
}

const COLS = "key, flavor, docid, title, year";
const ORDER = `ORDER BY year DESC, key ASC LIMIT ${LANE_LIMIT}`;

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

// One document per key at its best tier, ranked by tier then key.
export function dedupeCandidates<T extends { key: string; match: MatchTier }>(candidates: T[]): T[] {
  const best = new Map<string, T>();
  for (const c of candidates) {
    const seen = best.get(c.key);
    if (!seen || TIER_ORDER.indexOf(c.match) < TIER_ORDER.indexOf(seen.match)) best.set(c.key, c);
  }
  return [...best.values()].sort(
    (a, b) => TIER_ORDER.indexOf(a.match) - TIER_ORDER.indexOf(b.match) || a.key.localeCompare(b.key),
  );
}

// --- identity lanes ---------------------------------------------------------

export function parseSlugRender(keyText: string): string | null {
  if (!keyText.includes("/")) return null;
  try {
    return fromSlug(keyText).render();
  } catch {
    return null;
  }
}

/** A pubid slug (`iso/9001/2015`) -> the document it names, through the
 * same chain the key route walks for a rendered identifier. */
export async function getDocumentBySlug(db: D1Database, keyText: string, bucket: R2Bucket): Promise<StorageV2Doc | null> {
  const render = parseSlugRender(keyText);
  if (!render) return null;
  return (await getDocument(db, render, bucket))
    ?? (await getDocumentByLookupKey(db, normKey(render), bucket))
    ?? (await getDocumentByLookupKey(db, normKey(render).replace(/-/g, ""), bucket))
    ?? (await getDocumentByDocid(db, render, bucket));
}

/** Lightweight batched identity lanes over documents_search (relaton-api-js#214):
 * reads only the summary columns in one D1 batch, avoiding full documents_v2 JSON
 * blob reads and follow-up hydration round-trips. */
export async function identifierCandidateRows(
  db: D1Database,
  q: string,
  timings?: PhaseTimings,
  opts: { realizations?: boolean } = {},
): Promise<{ row: ResolveRow; tier: ResolveTier }[]> {
  // /v3/search reads the stored realization flavours in the same statement as
  // the row (relaton-api-js#359): the lane is folded into its first wave.
  const cols = opts.realizations ? `${COLS}, ${realizationFlavorsColumn("documents_search")}` : COLS;
  const aliasCols = opts.realizations
    ? `s.key, s.flavor, s.docid, s.title, s.year, ${realizationFlavorsColumn("s")}`
    : "s.key, s.flavor, s.docid, s.title, s.year";
  const norm = normKey(q);
  const noHyphen = norm.replace(/-/g, "");
  const slugRender = parseSlugRender(q);
  const stmts: D1PreparedStatement[] = [];
  const tiers: ResolveTier[] = [];

  const push = (tier: ResolveTier, stmt: D1PreparedStatement) => {
    tiers.push(tier);
    stmts.push(stmt);
  };

  push("exact", db.prepare(`SELECT ${cols} FROM documents_search WHERE key = ?1`).bind(q));
  // A normalized lookup key can name more than one record: a reseller
  // (BSI) prints the publisher's designation in its own spacing, so
  // "ASTM D4175 - 20a" and "ASTM D4175-20A" share the lookup key. Every
  // record under the key is a candidate; rank() puts the primary
  // publisher's row ahead of a resold realization (relaton-api-js#333).
  push(
    "lookup",
    db.prepare(
      `SELECT ${aliasCols}
       FROM doc_keys AS k JOIN documents_search AS s ON s.key = k.document
       WHERE k.key = ?1 ORDER BY s.key LIMIT ${LOOKUP_ROWS}`,
    ).bind(norm),
  );
  if (noHyphen !== norm) {
    push(
      "lookup",
      db.prepare(
        `SELECT ${aliasCols}
         FROM doc_keys AS k JOIN documents_search AS s ON s.key = k.document
         WHERE k.key = ?1 ORDER BY s.key LIMIT ${LOOKUP_ROWS}`,
      ).bind(noHyphen),
    );
  }
  if (slugRender) {
    const slugNorm = normKey(slugRender);
    const slugNoHyphen = slugNorm.replace(/-/g, "");
    push("slug", db.prepare(`SELECT ${cols} FROM documents_search WHERE key = ?1`).bind(slugRender));
    push(
      "slug",
      db.prepare(
        `SELECT ${aliasCols}
         FROM doc_keys AS k JOIN documents_search AS s ON s.key = k.document
         WHERE k.key = ?1 ORDER BY s.key LIMIT 1`,
      ).bind(slugNorm),
    );
    if (slugNoHyphen !== slugNorm) {
      push(
        "slug",
        db.prepare(
          `SELECT ${aliasCols}
           FROM doc_keys AS k JOIN documents_search AS s ON s.key = k.document
           WHERE k.key = ?1 ORDER BY s.key LIMIT 1`,
        ).bind(slugNoHyphen),
      );
    }
    push(
      "slug",
      db.prepare(
        `SELECT ${aliasCols}
         FROM identifiers AS i JOIN documents_search AS s ON s.key = i.document
         WHERE i.raw = ?1 ORDER BY i.is_primary DESC, s.key DESC LIMIT 1`,
      ).bind(slugRender),
    );
  }
  push(
    "docid",
    db.prepare(
      `SELECT ${aliasCols}
       FROM identifiers AS i JOIN documents_search AS s ON s.key = i.document
       WHERE i.raw = ?1 ORDER BY i.is_primary DESC, s.key DESC LIMIT 1`,
    ).bind(q),
  );

  const results = await db.batch<ResolveRow>(stmts);
  timings?.d1(results);
  const out: { row: ResolveRow; tier: ResolveTier }[] = [];
  let slugAdded = false;
  for (let i = 0; i < results.length; i++) {
    const tier = tiers[i]!;
    const rows = results[i]?.results ?? [];
    if (!rows.length) continue;
    if (tier === "slug") {
      // The slug chain stops at its first hit (a slug names one document).
      if (slugAdded) continue;
      out.push({ row: rows[0]!, tier });
      slugAdded = true;
      continue;
    }
    for (const row of rows) out.push({ row, tier });
  }
  return out;
}

/** The identifier tiers of the resolve chain (exact key, normalized lookup
 * keys, pubid slug, docid index), in tier order, shared by /v3/resolve and
 * the identifier pin of /v3/search. */
export async function identifierCandidates(
  db: D1Database,
  q: string,
): Promise<{ key: string; flavor: string; tier: ResolveTier }[]> {
  const rows = await identifierCandidateRows(db, q);
  return rows.map(({ row, tier }) => ({ key: row.key, flavor: row.flavor, tier }));
}

// --- engine lanes -----------------------------------------------------------

async function prefilter(
  db: D1Database,
  ref: PubidId,
  refDated: boolean,
  max: number,
  probe: LaneProbe,
  timings: PhaseTimings,
): Promise<Row[]> {
  const dated = safe(() => normKey(ref.toHuman())) ?? "";
  const undatedRender = safe(() => undatedHuman(ref));
  const undated = undatedRender ? normKey(undatedRender) : "";
  const datedKeys = [...new Set([dated, ...probe.dated].filter(Boolean))];
  const probeUndatedKeys = probe.undated.filter((key) => key !== undated);
  const root = safe(() => componentsOf(rootDocument(ref)));
  const stmts: D1PreparedStatement[] = [];
  if (datedKeys.length) {
    stmts.push(db.prepare(`SELECT ${COLS} FROM documents_search WHERE norm IN (${placeholders(datedKeys)}) ${ORDER}`)
      .bind(...datedKeys));
  }
  if (undated) stmts.push(db.prepare(`SELECT ${COLS} FROM documents_search WHERE undated_norm = ? ${ORDER}`).bind(undated));
  // "/" + 1 = "0", ":" + 1 = ";": the half-open range is exactly the keys
  // that continue the render with that separator.
  const [base, sep, next] = refDated ? [dated, "/", "0"] : [undated, ":", ";"];
  if (base) {
    stmts.push(db.prepare(`SELECT ${COLS} FROM documents_search WHERE norm >= ? AND norm < ? ${ORDER}`)
      .bind(base + sep, base + next));
  }
  if (root?.publisher && root.number) {
    stmts.push(db.prepare(`SELECT ${COLS} FROM documents_search WHERE publisher = ? AND number = ? ${ORDER}`)
      .bind(root.publisher, root.number));
  }
  if (probeUndatedKeys.length) {
    stmts.push(db.prepare(
      `SELECT ${COLS} FROM documents_search WHERE undated_norm IN (${placeholders(probeUndatedKeys)}) ${ORDER}`,
    ).bind(...probeUndatedKeys));
  }
  if (!stmts.length) return [];
  const lanes = await db.batch<Row>(stmts);
  timings.d1(lanes);
  const seen = new Set<string>();
  const rows: Row[] = [];
  for (const lane of lanes) {
    for (const row of lane.results ?? []) {
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      rows.push(row);
      if (rows.length >= max) return rows;
    }
  }
  return rows;
}

function sameIdentity(a: PubidId, b: PubidId): boolean {
  const x = componentsOf(a);
  const y = componentsOf(b);
  return x.publisher === y.publisher && x.part === y.part;
}

function differsOnlyInLetterCase(a: PubidId, b: PubidId): boolean {
  const x = JSON.stringify(a.toHash());
  const y = JSON.stringify(b.toHash());
  return x !== y && x.toLowerCase() === y.toLowerCase();
}

function tierOf(ref: PubidId, refDated: boolean, candidate: PubidId): MatchTier | null {
  if (exactMatch(ref, candidate) || differsOnlyInLetterCase(ref, candidate)) return "exact";
  if (subsetMatch(ref as never, candidate)) {
    // An unset field is a wildcard in the subset match, so `ISO 9001`
    // also accepts `ISO 9001-1` and `ISO/IEC 9001`: those rank below the
    // editions of the document itself.
    if (!sameIdentity(ref, candidate)) return "subset";
    return refDated ? "dated" : "undated";
  }
  const root = rootDocument(candidate);
  if (root !== candidate && subsetMatch(ref as never, root)) return "supplement";
  return null;
}

async function confirm(
  ref: PubidId,
  refDated: boolean,
  flavor: string,
  rows: Row[],
  timings: PhaseTimings,
): Promise<{ row: Row; match: MatchTier }[]> {
  // The row's own id, read by the grammar that read the input. A row
  // of another family is never a subset match of it.
  const stats = emptyParseStats();
  const ids = await Promise.all(rows.map((row) => (row.docid ? parseRow(row.docid, flavor, stats) : null)));
  timings.add("row_parses", stats.grammarsTried);
  timings.add("row_cache_hits", stats.cacheHits);
  timings.add("row_engines", stats.enginesLoaded);
  const out: { row: Row; match: MatchTier }[] = [];
  rows.forEach((row, i) => {
    const id = ids[i];
    if (!id) return;
    const tier = safe(() => tierOf(ref, refDated, id));
    if (tier) out.push({ row, match: tier });
  });
  return out;
}

// --- text lanes -------------------------------------------------------------

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// The docid substring lane, then the trigram lane (#165) as a phrase
// query: an id string carries FTS5 syntax characters (":" reads as a
// column filter), so it is matched as one quoted substring. Multi-word
// plain-text phrases ("quality management systems") use word-tokenized
// documents_search_fts first (~45ms vs ~330ms on 24-trigram intersection,
// relaton-api-js#246) and fall back to trigram only when FTS yields no rows.
// FTS5's ORDER BY bm25()/rank scores every match before LIMIT, so the FTS
// lane scores at most LANE_CANDIDATES matches and the trigram lane takes
// its matches in FTS match order (relaton-api-js#402, #295).
export function ftsTextLaneSql(): string {
  return `SELECT s.key, s.flavor, s.docid, s.title, s.year
    FROM (
      SELECT rid, score FROM (
        SELECT rowid AS rid, bm25(documents_search_fts) AS score
        FROM documents_search_fts
        WHERE documents_search_fts MATCH ?
        LIMIT ${LANE_CANDIDATES}
      ) ORDER BY score LIMIT ?
    ) f JOIN documents_search s ON s.rowid = f.rid
    ORDER BY f.score`;
}

async function textLanes(
  db: D1Database,
  input: string,
  limit: number,
  timings: PhaseTimings,
): Promise<{ row: Row; match: MatchTier }[]> {
  if (input.length >= MIN_FUZZY) {
    const quoted = `"${input.replace(/"/g, '""')}"`;
    if (/\s/.test(input) && !/[:/]/.test(input)) {
      try {
        const ftsLanes = await db.batch<Row>([
          db.prepare(ftsTextLaneSql()).bind(`{docid}: ${quoted}`, limit),
          db.prepare(ftsTextLaneSql()).bind(quoted, limit),
        ]);
        timings.d1(ftsLanes);
        const [subFts, fuzzyFts] = ftsLanes;
        const ftsHits = [
          ...(subFts?.results ?? []).map((row) => ({ row, match: "substring" as const })),
          ...(fuzzyFts?.results ?? []).map((row) => ({ row, match: "fuzzy" as const })),
        ];
        if (ftsHits.length) return ftsHits;
      } catch {
        // Minimal test schemas may omit documents_search_fts — fall through to trigram.
      }
    }
    const trigramLanes = await db.batch<Row>([
      db.prepare(
        `SELECT s.key, s.flavor, s.docid, s.title, s.year
         FROM documents_search_trigram t
         JOIN documents_search s ON s.rowid = t.rowid
         WHERE documents_search_trigram MATCH ?
         LIMIT ?`,
      ).bind(`{docid}: ${quoted}`, limit),
      db.prepare(
        `SELECT s.key, s.flavor, s.docid, s.title, s.year
         FROM documents_search_trigram t
         JOIN documents_search s ON s.rowid = t.rowid
         WHERE documents_search_trigram MATCH ?
         LIMIT ?`,
      ).bind(quoted, limit),
    ]);
    timings.d1(trigramLanes);
    const [substring, fuzzy] = trigramLanes;
    return [
      ...(substring?.results ?? []).map((row) => ({ row, match: "substring" as const })),
      ...(fuzzy?.results ?? []).map((row) => ({ row, match: "fuzzy" as const })),
    ];
  }
  const substringLane = await db
    .prepare(`SELECT ${COLS} FROM documents_search WHERE docid LIKE ? ESCAPE '\\' LIMIT ?`)
    .bind(`%${likeEscape(input)}%`, limit)
    .all<Row>();
  timings.d1(substringLane);
  const { results } = substringLane;
  return (results ?? []).map((row) => ({ row, match: "substring" as const }));
}

// --- ranking ----------------------------------------------------------------

// Text-lane queries have no grammar lane to bound the candidate pool, so
// each lane reads up to this many rows; the ranked list pages past the
// first page up to what the lanes returned.
const TEXT_LANE_POOL = 50;

// A resold designation (e.g. BSI printing an ASTM standard, #334) is a
// secondary realization: the primary publisher's own row is the
// authoritative data of the Work and ranks ahead of the resale inside the
// same tier (relaton-api-js#333). Both stay in the candidate list.
function resellerRank(row: Row): number {
  return safe(() => isResellerRealization(row.docid ?? row.key, row.flavor)) ? 1 : 0;
}

function rank(hits: { row: Row; match: MatchTier }[]): ResolveCandidate[] {
  const best = dedupeCandidates(hits.map((h) => ({ key: h.row.key, match: h.match, row: h.row })));
  const byTier = new Map<MatchTier, Row[]>(TIER_ORDER.map((t) => [t, []]));
  for (const b of best) byTier.get(b.match)!.push(b.row);
  const out: ResolveCandidate[] = [];
  for (const tier of TIER_ORDER) {
    const list = byTier.get(tier)!;
    // Text lanes keep their lane order (FTS match order); the others go
    // primary publisher first, then newest first.
    if (tier !== "substring" && tier !== "fuzzy") {
      list.sort((a, b) => resellerRank(a) - resellerRank(b)
        || (b.year ?? 0) - (a.year ?? 0) || a.key.localeCompare(b.key));
    }
    const step = tier === "fuzzy" ? FUZZY_STEP : STEP;
    list.forEach((row, i) => out.push({
      key: row.key, docid: row.docid, title: row.title, flavor: row.flavor, year: row.year,
      match: tier, score: stepped(TIER_BASE[tier], i, step),
    }));
  }
  return out;
}

async function parseInputOrSlug(
  input: string,
  flavor: string | null | undefined,
  stats: ParseStats,
): Promise<{ parsed: ParseResult; parsedText: string }> {
  const parsed = await parseId(input, flavor, stats);
  if (parsed.ok || parsed.reason !== "no_grammar") return { parsed, parsedText: input };
  const slugRender = parseSlugRender(input);
  if (!slugRender) return { parsed, parsedText: input };
  const slugParsed = await parseId(slugRender, flavor, stats);
  return slugParsed.ok ? { parsed: slugParsed, parsedText: slugRender } : { parsed, parsedText: input };
}

export async function resolveId(
  db: D1Database,
  input: string,
  opts: { flavor?: string | null; limit: number; offset?: number; timings?: PhaseTimings },
): Promise<ResolveResult> {
  const timings = opts.timings ?? new PhaseTimings();
  // Identity lookup runs concurrently with grammar parsing, and the engine
  // lanes start as soon as the parse is in — the two D1 batches overlap
  // instead of queueing behind each other (relaton-api-js#295).
  const idHitsPromise = timings.measure("identity", () => identifierCandidateRows(db, input, timings));
  // If the parse throws before the Promise.all below observes it, the
  // identity batch must not surface as an unhandled rejection.
  idHitsPromise.catch(() => undefined);
  const parseStats = emptyParseStats();
  const parsePromise = timings.measure("parse", () => parseInputOrSlug(input, opts.flavor, parseStats));
  parsePromise.catch(() => undefined);
  let parseDone = false;
  parsePromise.then(() => { parseDone = true; }, () => { parseDone = true; });

  // When the identity batch comes back empty while the parse is still
  // running (a grammar miss loading its engines), the text lanes are
  // already the fallback; start them now so they overlap the parse instead
  // of queueing after it.
  let textPromise: Promise<{ row: Row; match: MatchTier }[]> | undefined;
  idHitsPromise.then((rows) => {
    if (rows.length === 0 && !parseDone && !textPromise) {
      textPromise = timings.measure("text", () => textLanes(db, input, TEXT_LANE_POOL, timings));
      textPromise.catch(() => undefined);
    }
  }, () => undefined);

  const { parsed, parsedText } = await parsePromise;
  timings.add(PARSE_COUNTERS.grammars, parseStats.grammarsTried);
  timings.add(PARSE_COUNTERS.engines, parseStats.enginesLoaded);
  const view = parsed.ok ? safe(() => ({ hash: parsed.id.toHash(), human: parsed.id.toHuman() })) : null;

  const engineHitsPromise: Promise<{ row: Row; match: MatchTier }[]> = parsed.ok && view
    ? (async () => {
        const refDated = editionYearOf(parsed.id) != null;
        const rows = await timings.measure("prefilter", () =>
          prefilter(db, parsed.id, refDated, confirmMax(opts.limit), lanesFromParse(parsedText, parsed), timings));
        return timings.measure("confirm", () => confirm(parsed.id, refDated, parsed.flavor, rows, timings));
      })()
    : Promise.resolve([]);

  const [idHits, engineHits] = await Promise.all([idHitsPromise, engineHitsPromise]);

  const hits = [
    ...engineHits,
    ...idHits.map(({ row, tier }) => ({ row, match: tier })),
  ];
  if (!hits.length) {
    hits.push(...(textPromise
      ? await textPromise
      : await timings.measure("text", () => textLanes(db, input, TEXT_LANE_POOL, timings))));
  }
  const ranked = rank(hits);
  const offset = opts.offset ?? 0;
  const candidates = ranked.slice(offset, offset + opts.limit);
  const nextOffset = offset + opts.limit < ranked.length ? offset + opts.limit : null;
  const next_cursor = nextOffset === null ? null : encodeCursor(String(nextOffset));
  const realizationsByKey = await timings.measure("realizations", () => multiRealizationFlavorsByKey(
    db,
    candidates.map((c) => ({ key: c.key, flavor: c.flavor })),
    timings,
  ));
  for (const c of candidates) {
    const r = realizationsByKey.get(c.key);
    if (r) c.realizations = r;
  }

  if (!parsed.ok || !view) {
    // engine_unavailable stays in the wire contract (a wasm failure would
    // surface there at runtime) but the grammars themselves cover every
    // flavor since #187, so a miss is a grammar miss.
    const reason: ParseReason = (!parsed.ok && parsed.reason === "engine_unavailable") ? "engine_unavailable" : "no_grammar";
    return { input, parse_ok: false, flavor: opts.flavor ?? null, parsed: null, canonical: null, reason, candidates, next_cursor };
  }
  return {
    input,
    parse_ok: true,
    flavor: parsed.flavor,
    parsed: view.hash,
    canonical: view.human,
    reason: null,
    candidates,
    next_cursor,
  };
}
