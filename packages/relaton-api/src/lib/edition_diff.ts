// Edition diff (#318): a structured metadata delta between two records of
// the same work, derived from the two stored records the API already serves
// (documents_v2.data) through the same mechanical projections the search
// index reads (lib/storage2). Every change is keyed by a stable field name
// and the field list is sorted, so equal inputs answer identical output.
//
// The previous-edition shortcut resolves through the edition chain the
// date-range resolution uses (the stored undated lane) and the stored
// supersedence edges (obsoletes / supersedes / supplants) — no new data
// model, no ingest change.

import {
  projectClassifications,
  projectContributors,
  projectDates,
  projectIdentifiers,
  projectRelations,
  projectTitles,
  scalarText,
} from "./storage2";
import { keywordTexts } from "./export_formats";

type Rec = Record<string, unknown>;

export interface DiffSide {
  key: string;
  flavor: string;
  docid: string | null;
  year: number | null;
}

export interface ScalarChange {
  field: string;
  label: string;
  before: string;
  after: string;
}

export interface ListChange {
  field: string;
  label: string;
  added: string[];
  removed: string[];
}

export type EditionChange = ScalarChange | ListChange;

export interface RelationLinks {
  /** Stored relation types on the `from` record naming the `to` record. */
  outgoing: string[];
  /** Stored relation types on the `to` record naming the `from` record. */
  incoming: string[];
}

export interface EditionDiff {
  from: DiffSide;
  to: DiffSide;
  relation: RelationLinks;
  changes: EditionChange[];
  summary: string[];
  count: number;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string => scalarText(value) ?? "";

// A single-text field: English when present, else the first entry.
function preferred(entries: { lang: string; value: string }[]): string {
  const filled = entries.filter((e) => e.value !== "");
  return (filled.find((e) => e.lang === "en") ?? filled[0])?.value ?? "";
}

function langOf(entry: unknown): string {
  if (!isRec(entry)) return "";
  return asArray(entry.language).map(text).find(Boolean) ?? "";
}

function titlesByType(data: Rec): Map<string, string> {
  const grouped = new Map<string, { lang: string; value: string }[]>();
  for (const title of projectTitles(data)) {
    const list = grouped.get(title.type ?? "main") ?? [];
    list.push({ lang: title.lang ?? "", value: title.text });
    grouped.set(title.type ?? "main", list);
  }
  const out = new Map<string, string>();
  for (const [type, entries] of grouped) out.set(`title.${type}`, preferred(entries));
  return out;
}

function abstractOf(data: Rec): string {
  return preferred(asArray(data.abstract).map((entry) => ({ lang: langOf(entry), value: text(entry) })));
}

function statusOf(data: Rec): string {
  const status = data.status;
  if (typeof status === "string") return status;
  if (!isRec(status)) return "";
  const stage = text(status.stage);
  const substage = text(status.substage);
  if (stage && substage) return `${stage}.${substage}`;
  return stage || substage;
}

function pagesOf(data: Rec): string {
  const pages: string[] = [];
  for (const extent of asArray(data.extent).filter(isRec)) {
    for (const locality of asArray(extent.locality).filter(isRec)) {
      if (text(locality.type) !== "page") continue;
      const from = firstOf(locality.reference_from, locality.referenceFrom);
      const to = firstOf(locality.reference_to, locality.referenceTo);
      if (from) pages.push(to ? `${from}--${to}` : from);
    }
  }
  return pages.join(", ");
}

function firstOf(...values: unknown[]): string {
  for (const value of values) {
    const found = text(value);
    if (found) return found;
  }
  return "";
}

function scalarFacts(data: Rec): Map<string, string> {
  const facts = titlesByType(data);
  const set = (field: string, value: string) => {
    if (value) facts.set(field, value);
  };
  set("abstract", abstractOf(data));
  for (const date of projectDates(data)) {
    if (date.onDate) set(`date.${date.type ?? "unknown"}`, date.onDate);
  }
  set("status", statusOf(data));
  set("edition", text(data.edition));
  if (isRec(data.edition)) set("edition.number", text(data.edition.number));
  set("extent.pages", pagesOf(data));
  return facts;
}

const LIST_FIELDS = ["contributor", "docidentifier", "relation", "language", "script", "keyword", "ics"] as const;

function listFacts(data: Rec): Map<string, string[]> {
  const unique = (values: string[]) => [...new Set(values.filter(Boolean))].sort();
  const facts = new Map<string, string[]>();
  facts.set("contributor", unique(projectContributors(data).map((c) => {
    const who = c.name ?? c.orgAbbrev ?? "";
    if (!who) return "";
    return c.role ? `${c.role}: ${who}` : who;
  })));
  facts.set("docidentifier", unique(projectIdentifiers(data).map((d) => (d.type ? `${d.type}: ${d.raw}` : d.raw))));
  facts.set("relation", unique(projectRelations(data).map((r) => {
    if (!r.target) return r.type ?? "";
    return r.type ? `${r.type} ${r.target}` : r.target;
  })));
  facts.set("language", unique(asArray(data.language).map(text)));
  facts.set("script", unique(asArray(data.script).map(text)));
  facts.set("keyword", unique(keywordTexts(data)));
  facts.set("ics", unique(
    projectClassifications(data)
      .filter((c) => (c.type ?? "").toLowerCase() === "ics")
      .map((c) => c.value),
  ));
  return facts;
}

const SCALAR_LABELS: Record<string, string> = {
  abstract: "abstract",
  edition: "edition",
  "edition.number": "edition number",
  "extent.pages": "pages",
  status: "status",
};

const LIST_LABELS: Record<string, string> = {
  contributor: "contributor",
  docidentifier: "docidentifier",
  ics: "ICS",
  keyword: "keyword",
  language: "language",
  relation: "relation",
  script: "script",
};

// Deterministic field order: the fields every edition pair carries first,
// any other per-type title/date after them, alphabetically.
const FIELD_ORDER = [
  "title.title-intro",
  "title.title-main",
  "title.title-part",
  "title.main",
  "abstract",
  "date.published",
  "date.issued",
  "date.updated",
  "date.created",
  "status",
  "edition",
  "edition.number",
  "extent.pages",
  ...LIST_FIELDS,
];

function orderOf(field: string): number {
  const i = FIELD_ORDER.indexOf(field);
  return i === -1 ? FIELD_ORDER.length : i;
}

function scalarLabel(field: string): string {
  if (SCALAR_LABELS[field]) return SCALAR_LABELS[field]!;
  const [kind, ...rest] = field.split(".");
  const name = rest.join(".");
  if (kind === "title") return `title (${name})`;
  if (kind === "date") return `date (${name})`;
  return field;
}

function summaryOf(change: EditionChange): string {
  if ("added" in change) {
    const parts: string[] = [];
    if (change.added.length) parts.push(`added ${change.added.join(", ")}`);
    if (change.removed.length) parts.push(`removed ${change.removed.join(", ")}`);
    return `${change.label}: ${parts.join("; ")}`;
  }
  return `${change.label}: ${change.before || "—"} → ${change.after || "—"}`;
}

export function diffRecords(
  from: DiffSide & { data: Record<string, unknown> },
  to: DiffSide & { data: Record<string, unknown> },
  relation: RelationLinks = { outgoing: [], incoming: [] },
): EditionDiff {
  const fromScalar = scalarFacts(from.data);
  const toScalar = scalarFacts(to.data);
  const fromList = listFacts(from.data);
  const toList = listFacts(to.data);

  const changes: EditionChange[] = [];
  for (const field of new Set([...fromScalar.keys(), ...toScalar.keys()])) {
    const before = fromScalar.get(field) ?? "";
    const after = toScalar.get(field) ?? "";
    if (before !== after) changes.push({ field, label: scalarLabel(field), before, after });
  }
  for (const field of new Set([...fromList.keys(), ...toList.keys()])) {
    const before = fromList.get(field) ?? [];
    const after = toList.get(field) ?? [];
    const added = after.filter((value) => !before.includes(value));
    const removed = before.filter((value) => !after.includes(value));
    if (added.length || removed.length) {
      changes.push({ field, label: LIST_LABELS[field] ?? field, added, removed });
    }
  }
  changes.sort((a, b) => orderOf(a.field) - orderOf(b.field) || a.field.localeCompare(b.field));

  return {
    from: { key: from.key, flavor: from.flavor, docid: from.docid, year: from.year },
    to: { key: to.key, flavor: to.flavor, docid: to.docid, year: to.year },
    relation,
    changes,
    summary: changes.map(summaryOf),
    count: changes.length,
  };
}

// --- the previous-edition shortcut -----------------------------------------

const PREVIOUS_EDITION_RELATIONS = ["obsoletes", "supersedes", "supplants"];

interface LaneRow {
  key: string;
  flavor: string;
  docid: string | null;
  year: number | null;
}

// Resolve a relation target to record keys through the indexed projections
// only: doc_keys (primary key) and identifiers (idx_identifiers_raw). The
// documents_search.docid column is not indexed — a `docid = ?` scan over the
// whole table blows D1's query budget ("Dataset busy").
async function resolveTargetKeys(db: D1Database, target: string): Promise<string[]> {
  const keys = new Set<string>();
  const byLookup = await db.prepare("SELECT document AS key FROM doc_keys WHERE key = ?")
    .bind(target).all<{ key: string }>();
  for (const row of byLookup.results ?? []) keys.add(row.key);
  const byIdentifier = await db.prepare("SELECT DISTINCT document AS key FROM identifiers WHERE raw = ?")
    .bind(target).all<{ key: string }>();
  for (const row of byIdentifier.results ?? []) keys.add(row.key);
  return [...keys];
}

/**
 * The edition published before `doc`: the newest earlier year in the same
 * undated lane (the edition chain the date-range resolution reads), with the
 * record's own supersedence edges narrowing the pick when they resolve to
 * lane members. Null when the record has no earlier edition.
 */
export async function previousEdition(db: D1Database, doc: DiffSide): Promise<string | null> {
  if (doc.year === null) return null;
  const lane = await db.prepare("SELECT undated_norm FROM documents_search WHERE key = ?")
    .bind(doc.key).first<{ undated_norm: string }>();
  if (!lane) return null;
  const laneRows = (await db.prepare(
    "SELECT key, flavor, docid, year FROM documents_search WHERE undated_norm = ?",
  ).bind(lane.undated_norm).all<LaneRow>()).results ?? [];
  const family = new Map(laneRows.filter((row) => row.key !== doc.key).map((row) => [row.key, row]));

  const edges = (await db.prepare(
    `SELECT type, target FROM relations WHERE document = ? AND type IN (${PREVIOUS_EDITION_RELATIONS.map(() => "?").join(", ")})`,
  ).bind(doc.key, ...PREVIOUS_EDITION_RELATIONS).all<{ type: string; target: string | null }>()).results ?? [];
  const named = new Set<string>();
  for (const edge of edges) {
    if (!edge.target) continue;
    for (const key of await resolveTargetKeys(db, edge.target)) {
      if (family.has(key)) named.add(key);
    }
  }

  const pool = named.size ? [...named].map((key) => family.get(key)!) : [...family.values()];
  const earlier = pool
    .filter((row) => row.year !== null && row.year < doc.year!)
    .sort((a, b) =>
      (b.year ?? 0) - (a.year ?? 0)
      || String(b.docid ?? b.key).localeCompare(String(a.docid ?? a.key))
      || String(a.key).localeCompare(String(b.key)));
  return earlier[0]?.key ?? null;
}

/** The stored supersedence/relation edges between two records, both ways. */
export async function relationBetween(db: D1Database, from: DiffSide, to: DiffSide): Promise<RelationLinks> {
  const outgoing = await db.prepare(
    `SELECT DISTINCT type FROM relations
     WHERE document = ?1 AND (target IN (SELECT key FROM doc_keys WHERE document = ?2) OR target = ?3)`,
  ).bind(from.key, to.key, to.docid ?? "").all<{ type: string }>();
  const incoming = await db.prepare(
    `SELECT DISTINCT type FROM relations
     WHERE document = ?1 AND (target IN (SELECT key FROM doc_keys WHERE document = ?2) OR target = ?3)`,
  ).bind(to.key, from.key, from.docid ?? "").all<{ type: string }>();
  const types = (res: { results?: { type: string }[] }) =>
    [...new Set((res.results ?? []).map((r) => r.type).filter(Boolean))].sort();
  return { outgoing: types(outgoing), incoming: types(incoming) };
}
