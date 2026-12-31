// Query shapes of the v3 document endpoint that mirror the Ruby relaton
// gem's model-level transforms (relaton-api-js#300):
//
//   - all parts: the synthesized "(all parts)" aggregate record built from
//     every part-bearing member of a family (HitCollection#to_all_parts,
//     Iso::ItemData#to_all_parts, Iso::Docidentifier#to_all_parts!).
//   - publication date ranges: edition selection and the post-selection
//     filter_item_by_date (Iso::Bibliography).
//   - undated keys: the "most recent reference" form (ItemData#
//     to_most_recent_reference).
//
// The stored documents are the dataset JSON: the transforms clone that JSON
// and edit it; they never touch the stored row. Identifier rewrites go
// through the pubid model's own toHash/fromHash (never string surgery).
import { getDocument, scalarText, type StorageV2Doc } from "./storage2.ts";
import { docBodyOf } from "./doc_bodies.ts";
import { componentsOf, editionYearOf, parseId, parseIdUrn } from "../pubid/engine.ts";
import { lanesFor, placeholders } from "../pubid/lanes.ts";
import type { PhaseTimings } from "./timing";

export interface DateRange {
  before: string | null;
  after: string | null;
}

// --- shapes ---------------------------------------------------------------

function arrayOf(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  return arrayOf(value).map(recordOf).filter((v): v is Record<string, unknown> => v !== null);
}

function scalar(value: unknown): string | null {
  return scalarText(value);
}

function langsOf(value: unknown): string[] {
  return arrayOf(value)
    .map((entry) => scalar(entry))
    .filter((entry): entry is string => entry !== null && entry !== "");
}

function docidContent(entry: Record<string, unknown>): string | null {
  const raw = entry.content !== undefined ? entry.content : entry.id;
  return scalar(raw);
}

function setDocidContent(entry: Record<string, unknown>, content: string): void {
  if (entry.content !== undefined || entry.id === undefined) entry.content = content;
  else entry.id = content;
}

// --- dates ----------------------------------------------------------------

const DATE_BOUND = /^(\d{4})-(\d{2})-(\d{2})$/;
// A stored date may be partial ("2014", "2014-04", "2014-04-19").
const DATE_PREFIX = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?(?![0-9])/;

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

/** A publication_date_before/after query value as a valid YYYY-MM-DD, or null. */
export function parseDateBound(input: string): string | null {
  const match = DATE_BOUND.exec(input.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!validCalendarDate(year, month, day)) return null;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** A stored date value normalized to YYYY-MM-DD at its earliest day (the
 * gem's Date.strptime: "2014-04" reads as 2014-04-01). Null when unparseable. */
function dateValue(value: unknown): string | null {
  const text = scalar(value);
  if (text === null) return null;
  const match = DATE_PREFIX.exec(text.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = match[2] === undefined ? 1 : Number(match[2]);
  const day = match[3] === undefined ? 1 : Number(match[3]);
  if (!validCalendarDate(year, month, day)) return null;
  return `${match[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Ruby year_in_range?: a range excludes yearless rows and compares years only. */
export function yearInRange(year: number, range: DateRange): boolean {
  if (!year) return false;
  if (range.before && year > Number(range.before.slice(0, 4))) return false;
  if (range.after && year < Number(range.after.slice(0, 4))) return false;
  return true;
}

function publishedAtOf(data: Record<string, unknown>): string | null {
  const published = recordsOf(data.date).find((entry) => scalar(entry.type) === "published");
  if (!published) return null;
  if (published.at !== undefined && published.at !== null) return dateValue(published.at);
  return dateValue(published.on);
}

/** Ruby publication_date_in_range?: an absent published date passes. */
export function publicationDateInRange(data: Record<string, unknown>, range: DateRange): boolean {
  const at = publishedAtOf(data);
  if (at === null) return true;
  if (range.before && at >= range.before) return false;
  if (range.after && at < range.after) return false;
  return true;
}

// --- filter_item_by_date (Iso::Bibliography) -------------------------------

function relationDate(rel: Record<string, unknown>): string | null {
  const bib = recordOf(rel.bibitem);
  if (!bib) return null;
  const dates = recordsOf(bib.date);
  const entry = dates.find((date) => scalar(date.type) === "circulated")
    ?? dates.find((date) => scalar(date.type) === "published");
  if (entry && entry.at !== undefined && entry.at !== null) {
    // Ruby returns date_entry.at.to_date directly (nil stays nil).
    return dateValue(entry.at);
  }
  if (entry && entry.on !== undefined && entry.on !== null) return dateValue(entry.on);
  const primary = recordsOf(bib.docidentifier ?? bib.docid).find((docid) => docid.primary === true);
  const raw = (primary ? docidContent(primary) : null) ?? scalar(bib.formattedref);
  if (raw === null) return null;
  const match = /:(\d{4})/.exec(raw);
  return match ? `${match[1]}-01-01` : null;
}

function relationOutsideDateRange(rel: Record<string, unknown>, range: DateRange): boolean {
  const date = relationDate(rel);
  if (date === null) return false;
  if (range.before && date >= range.before) return true;
  if (range.after && date < range.after) return true;
  return false;
}

// A standard withdrawn by a successor published after the cut-off was still
// current as of the cut-off: rewind 95.99 -> 60.60 (metanorma-standoc#941).
function rewindWithdrawnStatus(data: Record<string, unknown>, range: DateRange): void {
  const cutoff = range.before;
  if (!cutoff) return;
  const status = recordOf(data.status);
  if (!status) return;
  const stage = recordOf(status.stage);
  const substage = recordOf(status.substage);
  if (scalar(stage?.content) !== "95" || scalar(substage?.content) !== "99") return;
  const obsoletedBy = recordsOf(data.relation).filter((rel) => scalar(rel.type) === "obsoletedBy");
  if (!obsoletedBy.length) return;
  if (!obsoletedBy.every((rel) => {
    const date = relationDate(rel);
    return date !== null && date >= cutoff;
  })) return;
  stage!.content = "60";
  substage!.content = "60";
}

/** The post-selection filter_item_by_date: relation filtering, the withdrawn
 * status rewind and non-published dates at/after the before cut-off. Returns
 * a clone; the stored record is never mutated. */
export function applyPublicationDateFilter(
  data: Record<string, unknown>,
  range: DateRange,
): Record<string, unknown> {
  const me = structuredClone(data);
  const relations = recordsOf(me.relation);
  if (relations.length) {
    rewindWithdrawnStatus(me, range);
    me.relation = relations.filter((rel) => !relationOutsideDateRange(rel, range));
  }
  const dates = recordsOf(me.date);
  if (dates.length && range.before) {
    const before = range.before;
    me.date = dates.filter((date) => {
      if (scalar(date.type) === "published") return true;
      const value = dateValue(date.at) ?? dateValue(date.on) ?? dateValue(date.from);
      return !(value !== null && value >= before);
    });
  }
  return me;
}

// --- pubid identifier rewrites --------------------------------------------

const DATE_HASH_KEYS = ["year", "date", "month", "day", "undated"];
const PART_HASH_KEYS = ["part", "subpart", "parts"];

async function rewriteDocid(
  content: string,
  flavor: string,
  mode: "allParts" | "undated",
  urn: boolean,
): Promise<string | null> {
  const parsed = urn ? await parseIdUrn(content, flavor) : await parseId(content, flavor);
  if (!parsed.ok) return null;
  const hash: Record<string, unknown> = { ...parsed.id.toHash() };
  if (mode === "allParts") {
    for (const key of [...PART_HASH_KEYS, ...DATE_HASH_KEYS]) delete hash[key];
    hash.all_parts = true;
  } else {
    for (const key of DATE_HASH_KEYS) delete hash[key];
  }
  try {
    const rebuilt = parsed.id.constructor.fromHash?.(hash);
    if (!rebuilt) return null;
    if (urn && typeof rebuilt.toUrn === "function") return rebuilt.toUrn();
    const human = rebuilt.toHuman();
    if (mode === "allParts" && !/\s*\(all parts\)$/i.test(human)) {
      // A flavour whose all-parts form is a wrapper class rather than a
      // flag on the identifier — GB's GbAllPartsIdentifier — rebuilds to
      // the bare document; take the suffix form through the grammar's
      // own parse of it (relaton-api-js#349).
      const allParts = await parseId(`${human} (all parts)`, flavor);
      if (allParts.ok) return allParts.id.toHuman();
    }
    return human;
  } catch {
    return null;
  }
}

function primaryDocidEntry(entries: Record<string, unknown>[]): Record<string, unknown> | null {
  const primaries = entries.filter((entry) => entry.primary === true);
  if (primaries.length === 1) return primaries[0]!;
  const pool = primaries.length ? primaries : entries;
  return pool.find((entry) => langsOf(entry.language).length === 0)
    ?? pool.find((entry) => langsOf(entry.language).includes("en"))
    ?? pool[0]
    ?? null;
}

function dropRedundantUndated(entries: Record<string, unknown>[]): Record<string, unknown>[] {
  const primary = entries.find((entry) => entry.primary === true);
  if (!primary) return entries;
  const primaryContent = docidContent(primary);
  return entries.filter((entry) => !(
    entry.primary !== true
    && scalar(entry.type) === "iso-undated"
    && docidContent(entry) === primaryContent
  ));
}

function docidFieldOf(data: Record<string, unknown>): string {
  return data.docidentifier !== undefined ? "docidentifier" : "docid";
}

function isUrnType(entry: Record<string, unknown>): boolean {
  return (scalar(entry.type) ?? "").toUpperCase() === "URN";
}

async function rewriteDocidentifiers(
  data: Record<string, unknown>,
  flavor: string,
  mode: "allParts" | "undated",
): Promise<Record<string, unknown>[]> {
  const field = docidFieldOf(data);
  const entries = recordsOf(data[field]);
  for (const entry of entries) {
    const content = docidContent(entry);
    if (content === null) continue;
    const rewritten = await rewriteDocid(content, flavor, mode, isUrnType(entry));
    if (rewritten !== null) setDocidContent(entry, rewritten);
  }
  const kept = dropRedundantUndated(entries);
  data[field] = kept;
  return kept;
}

// --- shared item transforms -----------------------------------------------

// The nested instanceOf bibitem: the original record without the item-level
// attributes the gem's to_relation_item clears.
function relationItemOf(data: Record<string, unknown>): Record<string, unknown> {
  const orig = structuredClone(data);
  delete orig.id;
  delete orig.schema_version;
  delete orig.fetched;
  const ext = recordOf(orig.ext);
  if (ext) delete ext.schema_version;
  return orig;
}

function appendInstanceOf(data: Record<string, unknown>, bibitem: Record<string, unknown>): void {
  const relations = arrayOf(data.relation);
  relations.push({ type: "instanceOf", bibitem });
  data.relation = relations;
}

function structuredProjectNumbers(data: Record<string, unknown>): Record<string, unknown>[] {
  const ext = recordOf(data.ext);
  if (!ext) return [];
  return recordsOf(ext.structuredidentifier)
    .flatMap((si) => recordsOf(si.project_number));
}

function extAllParts(data: Record<string, unknown>): void {
  for (const projectNumber of structuredProjectNumbers(data)) {
    delete projectNumber.part;
    delete projectNumber.origyr;
  }
}

function extRemoveDate(data: Record<string, unknown>): void {
  for (const projectNumber of structuredProjectNumbers(data)) {
    delete projectNumber.origyr;
  }
}

function idOf(content: string): string {
  return content.replace(/\W+/g, "");
}

function titleLangs(entry: Record<string, unknown>): string[] {
  return langsOf(entry.language);
}

function titleText(entry: Record<string, unknown>): string {
  return scalar(entry.content) ?? "";
}

// --- all parts -------------------------------------------------------------

export interface AllPartsResult {
  data: Record<string, unknown>;
  key: string;
}

/** The all-parts aggregate of one base record plus its other part members. */
export async function allPartsData(
  baseData: Record<string, unknown>,
  flavor: string,
  otherMemberDocids: string[],
): Promise<AllPartsResult | null> {
  const me = structuredClone(baseData);
  const orig = relationItemOf(baseData);

  // Titles: delete the part titles, then re-join each language's main title
  // from the remaining non-main titles.
  if (me.title !== undefined) {
    let titles = recordsOf(me.title).filter((title) => scalar(title.type) !== "title-part");
    for (const lang of langsOf(me.language)) {
      const others = titles.filter((title) => scalar(title.type) !== "main" && titleLangs(title).includes(lang));
      if (!others.length) continue;
      const main = titles.find((title) => scalar(title.type) === "main" && titleLangs(title).includes(lang));
      if (main) main.content = others.map(titleText).filter((text) => text !== "").join(" - ");
    }
    me.title = titles;
  }
  delete me.abstract;
  delete me.status;
  delete me.date;
  extAllParts(me);

  // Docidentifiers: every identifier becomes its all-parts form.
  const field = docidFieldOf(me);
  const entries = recordsOf(me[field]);
  const primaryBefore = primaryDocidEntry(entries);
  if (!primaryBefore) return null;
  let primaryRewritten = false;
  for (const entry of entries) {
    const content = docidContent(entry);
    if (content === null) continue;
    const rewritten = await rewriteDocid(content, flavor, "allParts", isUrnType(entry));
    if (rewritten !== null) {
      setDocidContent(entry, rewritten);
      if (entry === primaryBefore) primaryRewritten = true;
    }
  }
  if (!primaryRewritten) return null;
  const kept = dropRedundantUndated(entries);
  me[field] = kept;
  const primary = primaryDocidEntry(kept);
  const key = primary ? docidContent(primary) : null;
  if (key === null) return null;

  // Relation: the base record itself, then every other part (docid descending).
  appendInstanceOf(me, orig);
  const primaryType = scalar(primaryBefore.type) ?? flavor.toUpperCase();
  const others = [...otherMemberDocids].sort(compareTextDesc);
  for (const docid of others) {
    appendInstanceOf(me, {
      formattedref: { content: docid },
      docidentifier: [{ content: docid, type: primaryType, primary: true }],
    });
  }

  me.id = idOf(key);
  return { data: me, key };
}

// --- most recent reference (undated query) --------------------------------

/** The undated "most recent reference" form of one record. */
export async function mostRecentReferenceData(
  baseData: Record<string, unknown>,
  flavor: string,
): Promise<Record<string, unknown>> {
  const me = structuredClone(baseData);
  const orig = relationItemOf(baseData);
  delete me.abstract;
  delete me.date;
  const kept = await rewriteDocidentifiers(me, flavor, "undated");
  extRemoveDate(me);
  appendInstanceOf(me, orig);
  const primary = primaryDocidEntry(kept);
  const content = primary ? docidContent(primary) : null;
  if (content !== null) me.id = idOf(content.replace(/:\d{4}$/, ""));
  return me;
}

/** True when `keyText` is an undated identifier query and `doc` answers with
 * a dated edition: the gem's rule for serving the most-recent-reference form. */
export async function isUndatedQuery(keyText: string, doc: StorageV2Doc): Promise<boolean> {
  const query = await parseId(keyText, doc.flavor);
  if (!query.ok || editionYearOf(query.id) != null) return false;
  const entries = recordsOf(doc.data.docidentifier ?? doc.data.docid);
  const primary = primaryDocidEntry(entries);
  const content = primary ? docidContent(primary) : null;
  if (content === null) return false;
  const parsedDocid = await parseId(content, doc.flavor);
  return parsedDocid.ok && editionYearOf(parsedDocid.id) != null;
}

// --- all-parts resolution --------------------------------------------------

// The all-parts suffix: the gem's rendering "(all parts)" and the Chinese
// citation form "（所有部分）" (full-width parentheses) / "(所有部分)"
// (relaton-api-js#349).
const ALL_PARTS_SUFFIX = /\s*(?:\(all parts\)|（所有部分）|\(所有部分\))\s*$/i;

export function allPartsBaseOf(keyText: string): string | null {
  const match = ALL_PARTS_SUFFIX.exec(keyText);
  if (!match) return null;
  const base = keyText.slice(0, match.index).trim();
  return base.length ? base : null;
}

/** The newest edition a bare (undated) key names, from the undated lane, or
 * null. A flavour whose records carry no undated identifier (GB) has its
 * undated editions in `documents_search.undated_norm` only; the route then
 * serves the most-recent-reference form through isUndatedQuery (the same
 * shape ISO 9001 answers with, relaton-api-js#349). */
export async function resolveUndatedDocument(
  db: D1Database,
  keyText: string,
  flavorHint: string | null,
  bucket: R2Bucket,
  timings?: PhaseTimings,
): Promise<StorageV2Doc | null> {
  const query = await parseId(keyText, flavorHint ?? undefined);
  // Only a key that names no edition of its own: a dated key is an exact
  // lookup (a 404 there is a real miss).
  if (!query.ok || editionYearOf(query.id) != null) return null;
  const lanes = await lanesFor(keyText, flavorHint);
  if (!lanes.undated.length) return null;
  const flavorClause = flavorHint ? ` AND flavor = ?${lanes.undated.length + 1}` : "";
  const binds = flavorHint ? [...lanes.undated, flavorHint] : lanes.undated;
  const res = await db.prepare(
    `SELECT key FROM documents_search WHERE undated_norm IN (${placeholders(lanes.undated)})${flavorClause}
     ORDER BY year DESC, key ASC LIMIT 1`,
  ).bind(...binds).all<{ key: string }>();
  timings?.d1(res);
  const row = res.results?.[0];
  return row ? getDocument(db, row.key, bucket, timings) : null;
}

interface FamilyRow {
  key: string;
  flavor: string;
  file: string;
  docid: string | null;
  year: number | null;
  indexed_at?: string;
}

interface PartMember {
  row: FamilyRow;
  docid: string;
  part: string;
  year: number;
}

function compareTextDesc(a: string, b: string): number {
  return a === b ? 0 : a > b ? -1 : 1;
}

function numericPartOf(part: string): number {
  const parsed = Number.parseInt(part, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** The synthesized "(all parts)" document of a family, or null. */
export async function resolveAllPartsDocument(
  db: D1Database,
  base: string,
  bucket: R2Bucket,
  opts: { flavorHint?: string | null; range?: DateRange | null; timings?: PhaseTimings } = {},
): Promise<StorageV2Doc | null> {
  const lanes = await lanesFor(base, opts.flavorHint ?? null);
  if (!lanes.allParts.length) return null;
  const families = await db.prepare(
    `SELECT s.key, s.flavor, s.file, s.docid, s.year, d.indexed_at
     FROM documents_search AS s JOIN documents_v2 AS d ON d.key = s.key
     WHERE s.allparts_norm IN (${placeholders(lanes.allParts)})
     ORDER BY s.key`,
  ).bind(...lanes.allParts).all<FamilyRow>();
  opts.timings?.d1(families);
  const results = families.results;
  const rows = results ?? [];
  if (!rows.length) return null;

  const members: PartMember[] = [];
  const seenDocids = new Set<string>();
  for (const row of rows) {
    if (!row.docid || seenDocids.has(row.docid)) continue;
    const parsed = await parseId(row.docid, row.flavor);
    if (!parsed.ok) continue;
    const part = componentsOf(parsed.id).part;
    if (part === null || part === "") continue;
    const parsedYear = editionYearOf(parsed.id);
    const rawYear = parsedYear !== null && parsedYear !== undefined && parsedYear !== ""
      ? Number(parsedYear)
      : row.year;
    members.push({
      row,
      docid: row.docid,
      part,
      year: rawYear !== null && rawYear !== undefined && Number.isFinite(rawYear) ? Number(rawYear) : 0,
    });
    seenDocids.add(row.docid);
  }
  if (!members.length) return null;

  const candidates = opts.range ? members.filter((member) => yearInRange(member.year, opts.range!)) : members;
  if (!candidates.length) return null;
  const basePool = [...candidates].sort((a, b) => compareTextDesc(a.docid, b.docid));
  const minPart = Math.min(...basePool.map((member) => numericPartOf(member.part)));
  const baseMember = basePool.find((member) => numericPartOf(member.part) === minPart);
  if (!baseMember) return null;

  const others = members
    .filter((member) => member.part !== baseMember.part)
    .sort((a, b) => compareTextDesc(a.docid, b.docid));
  const baseDoc = await getDocument(db, baseMember.row.key, bucket, opts.timings);
  if (!baseDoc) return null;
  const transformed = await allPartsData(baseDoc.data, baseMember.row.flavor, others.map((member) => member.docid));
  if (!transformed) return null;
  const indexedAt = rows.reduce(
    (latest, row) => (row.indexed_at && row.indexed_at > latest ? row.indexed_at : latest),
    baseDoc.indexedAt,
  );
  return {
    key: transformed.key,
    flavor: baseMember.row.flavor,
    file: baseDoc.file,
    data: transformed.data,
    indexedAt,
  };
}

// --- publication date range resolution -------------------------------------

interface RangeRow extends FamilyRow {
  data: string | null;
  digest: string | null;
}

async function rowMatchesYear(row: FamilyRow, queryYear: string): Promise<boolean> {
  if (row.docid) {
    const parsed = await parseId(row.docid, row.flavor);
    if (parsed.ok) {
      const year = editionYearOf(parsed.id);
      if (year !== null && year !== undefined) return String(year) === queryYear;
    }
  }
  return row.year !== null && row.year !== undefined && String(row.year) === queryYear;
}

/** Select the edition of `keyText` whose publication date falls in `range`. */
export async function resolveDocumentByDateRange(
  db: D1Database,
  keyText: string,
  range: DateRange,
  flavorHint: string | null,
  bucket: R2Bucket,
): Promise<StorageV2Doc | null> {
  const lanes = await lanesFor(keyText, flavorHint ?? null);
  if (!lanes.undated.length) return null;
  const parsedKey = await parseId(keyText, flavorHint ?? null);
  const queryYear = parsedKey.ok ? editionYearOf(parsedKey.id) : null;
  const { results } = await db.prepare(
    `SELECT s.key, s.flavor, s.file, s.docid, s.year, d.data, d.digest, d.indexed_at
     FROM documents_search AS s JOIN documents_v2 AS d ON d.key = s.key
     WHERE s.undated_norm IN (${placeholders(lanes.undated)})`,
  ).bind(...lanes.undated).all<RangeRow>();
  const rows = results ?? [];

  const candidates: RangeRow[] = [];
  for (const row of rows) {
    if (queryYear !== null && queryYear !== undefined && !(await rowMatchesYear(row, String(queryYear)))) continue;
    if (row.year === null || row.year === undefined || !yearInRange(row.year, range)) continue;
    candidates.push(row);
  }
  candidates.sort((a, b) =>
    (b.year ?? 0) - (a.year ?? 0)
    || compareTextDesc(a.docid ?? a.key, b.docid ?? b.key)
    || compareTextDesc(a.key, b.key));

  for (const row of candidates) {
    let data: Record<string, unknown>;
    try {
      const body = await docBodyOf(bucket, row);
      const parsed = body === null ? null : JSON.parse(body) as unknown;
      const record = recordOf(parsed);
      if (!record) continue;
      data = record;
    } catch {
      continue;
    }
    if (!publicationDateInRange(data, range)) continue;
    return {
      key: row.key,
      flavor: row.flavor,
      file: row.file,
      data,
      indexedAt: row.indexed_at ?? "",
    };
  }
  return null;
}
