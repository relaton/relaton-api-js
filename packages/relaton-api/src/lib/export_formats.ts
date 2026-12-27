// Export serialisers (#317): BibTeX, RIS and CSL-JSON rendered from the
// stored Relaton JSON record the API already serves (documents_v2.data).
//
// The field mapping is the Ruby gem's — relaton/relaton
// lib/relaton/bib/converter/{bibtex/to_bibtex.rb, ris/to_ris.rb, csl.rb} —
// read against the stored model fields (title entries by type, docidentifier,
// contributor roles, date types, edition, source): nothing here re-parses a
// record into another model, and nothing is re-derived from anything but the
// record itself. Every export surface — /v3/documents/{key}, /v3/cite, the
// record page and the collection downloads — renders through this module, so
// the API has one BibTeX, one RIS and one CSL-JSON answer.
//
// Where the gem's converters crash or print an object inspect on the current
// model (its RIS/CSL read `edition.to_s` on an Edition model, and
// `keyword.content` on a Keyword that carries vocab/taxon), the field is
// read from the model field that carries the value (edition content, keyword
// vocab/taxon) instead of reproducing the defect.

import { scalarText } from "./storage2";

type Rec = Record<string, unknown>;

export const EXPORT_FORMATS = ["bibtex", "ris", "csl-json"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** The media type each export answers with (and negotiates on `Accept`). */
export const EXPORT_MEDIA_TYPES: Record<ExportFormat, string> = {
  bibtex: "application/x-bibtex",
  ris: "text/x-research-info-systems",
  "csl-json": "application/vnd.citationstyles.csl+json",
};

/** The download extension for each export (Content-Disposition filename). */
export const EXPORT_EXTENSIONS: Record<ExportFormat, string> = {
  bibtex: "bib",
  ris: "ris",
  "csl-json": "csl.json",
};

export function isExportFormat(value: string): value is ExportFormat {
  return (EXPORT_FORMATS as readonly string[]).includes(value);
}

/** The export a negotiated media type selects, or null for a document representation. */
export function exportFormatOfMediaType(mediaType: string): ExportFormat | null {
  for (const format of EXPORT_FORMATS) {
    if (EXPORT_MEDIA_TYPES[format] === mediaType) return format;
  }
  return null;
}

/** The file name a download of `format` carries (a docid slug, like the record page). */
export function exportFilename(format: ExportFormat, docid: string): string {
  const slug = docid.replace(/[^A-Za-z0-9]+/g, "") || "relaton";
  return `${slug}.${EXPORT_EXTENSIONS[format]}`;
}

export function renderExport(data: Record<string, unknown>, format: ExportFormat): string {
  switch (format) {
    case "bibtex": return toBibtexExport(data);
    case "ris": return toRisExport(data);
    case "csl-json": return toCslJsonExport(data);
  }
}

// --- shared model readers --------------------------------------------------

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The model's content scalar: `content` (nested `content: { content }` shapes
// included) and the v1.2-era `id`; never the `type` discriminator.
function contentOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(contentOf).find(Boolean) ?? "";
  if (isRec(value)) {
    if (value.content !== undefined) return contentOf(value.content);
    if (value.id !== undefined) return contentOf(value.id);
  }
  return "";
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    const text = contentOf(value);
    if (text) return text;
  }
  return "";
}

// The model's item type: `type` (v1.5) or the v1.2-era `doctype`.
function typeOf(data: Rec): string {
  return firstString(data.type, data.doctype);
}

function identifierEntries(data: Rec): Rec[] {
  return asArray(data.docidentifier ?? data.docid).filter(isRec);
}

function identifierText(entry: Rec | undefined): string {
  if (!entry) return "";
  return scalarText(entry.content ?? entry.id) ?? "";
}

function primaryDocid(data: Rec): string {
  const ids = identifierEntries(data);
  return identifierText(ids.find((d) => d.primary === true) ?? ids[0]);
}

function contributors(data: Rec): Rec[] {
  return asArray(data.contributor).filter(isRec);
}

function roleTypes(contributor: Rec): string[] {
  return asArray(contributor.role)
    .map((role) => (typeof role === "string" ? role : isRec(role) ? firstString(role.type) : ""))
    .filter(Boolean);
}

function orgName(org: unknown): string {
  if (!isRec(org)) return "";
  const name = asArray(org.name).map(contentOf).find(Boolean);
  if (name) return name;
  return contentOf(org.abbreviation);
}

function personNameParts(person: unknown): { family: string; given: string; complete: string } {
  if (!isRec(person) || !isRec(person.name)) return { family: "", given: "", complete: "" };
  const name = person.name;
  return {
    family: contentOf(name.surname),
    given: asArray(name.forename).map(contentOf).filter(Boolean).join(" "),
    complete: contentOf(name.completename),
  };
}

function dateEntries(data: Rec): Rec[] {
  return asArray(data.date).filter(isRec);
}

function dateValue(entry: Rec): string {
  return firstString(entry.at, entry.on, entry.from, entry.to, entry.value);
}

function publishedDate(data: Rec): Rec | undefined {
  const dates = dateEntries(data);
  return dates.find((d) => ["published", "issued"].includes(contentOf(d.type))) ?? dates[0];
}

function yearOf(data: Rec): string {
  const entry = publishedDate(data);
  if (!entry) return "";
  return /\d{4}/.exec(dateValue(entry))?.[0] ?? "";
}

function languageList(data: Rec): string[] {
  return asArray(data.language).map(contentOf).filter(Boolean);
}

export function keywordTexts(data: Record<string, unknown>): string[] {
  return asArray(data.keyword)
    .map((kw) => {
      if (!isRec(kw)) return contentOf(kw);
      const vocab = asArray(kw.vocab).map(contentOf).filter(Boolean);
      const taxon = asArray(kw.taxon).map(contentOf).filter(Boolean);
      if (vocab.length) return vocab.join(", ");
      if (taxon.length) return taxon.join(", ");
      return contentOf(kw);
    })
    .filter(Boolean);
}

function sourceEntries(data: Rec): Rec[] {
  return asArray(data.source).filter(isRec);
}

function sourceUri(data: Rec): string {
  return asArray(data.source).map(contentOf).find((uri) => uri.startsWith("http")) ?? "";
}

// The gem's shared single-citation title: decomposed titles compose (intro +
// main, or the composite main), a part appends after an em dash.
export function composedTitle(data: Rec): string {
  const titles = asArray(data.title).filter((t) => contentOf(t) !== "");
  const typed = (type: string) => titles.find((t) => isRec(t) && contentOf(t.type) === type);
  const intro = typed("title-intro");
  const main = typed("title-main");
  const part = typed("title-part");
  const composite = typed("main");
  let base = [contentOf(intro), contentOf(main)].filter(Boolean);
  if (!base.length) base = [contentOf(composite)].filter(Boolean);
  if (!base.length) base = [contentOf(titles[0])].filter(Boolean);
  return [...base, contentOf(part)].filter(Boolean).join(" — ");
}

function relationOf(data: Rec, type: string): Rec | undefined {
  return asArray(data.relation).filter(isRec).find((r) => contentOf(r.type) === type);
}

// --- BibTeX (converter/bibtex/to_bibtex.rb) --------------------------------

const BIBTEX_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function bibtexEntryType(data: Rec): string {
  const type = typeOf(data);
  return type === "" || type === "standard" ? "misc" : type;
}

function bibtexKey(data: Rec): string {
  const id = contentOf(data.id);
  if (id) return id;
  // ItemData#create_id: the primary docid without its non-word characters.
  return primaryDocid(data).replace(/[^A-Za-z0-9_]+/g, "") || "relaton";
}

function bibitemTitleOf(relation: Rec, mainOnly: boolean): string {
  const bibitem = relation.bibitem;
  if (!isRec(bibitem)) return "";
  const titles = asArray(bibitem.title).filter((t) => contentOf(t) !== "");
  const chosen = mainOnly
    ? titles.find((t) => isRec(t) && contentOf(t.type) === "main")
    : titles[0];
  return chosen ? contentOf(chosen) : "";
}

export function toBibtexExport(data: Record<string, unknown>): string {
  const rec = data as Rec;
  const entryType = bibtexEntryType(rec);
  const relatonType = typeOf(rec);
  // Ruby Hash semantics: a field keeps the position of its first assignment.
  const fields = new Map<string, string>();
  const set = (name: string, value: string) => {
    if (value) fields.set(name, value);
  };

  // add_title: the `main` title, else the first title.
  const titles = asArray(rec.title).filter((t) => contentOf(t) !== "");
  const mainTitle = titles.find((t) => isRec(t) && contentOf(t.type) === "main") ?? titles[0];
  set("title", contentOf(mainTitle));

  // add_booktitle: relation includedIn, first title.
  const includedIn = relationOf(rec, "includedIn");
  if (includedIn) set("booktitle", bibitemTitleOf(includedIn, false));

  // add_author / add_editor: person contributors only.
  for (const role of ["author", "editor"] as const) {
    const names = contributors(rec)
      .filter((c) => c.person && roleTypes(c).includes(role))
      .map((c) => {
        const { family, given, complete } = personNameParts(c.person);
        return family ? [family, given].filter(Boolean).join(", ") : complete;
      })
      .filter(Boolean);
    set(role, names.join(" and "));
  }

  // add_series: a journal series names the journal (and its number); an
  // untyped series names the series.
  for (const series of asArray(rec.series).filter(isRec)) {
    const title = contentOf(asArray(series.title)[0]);
    const type = contentOf(series.type);
    if (type === "journal") {
      set("journal", title);
      set("number", contentOf(series.number));
    } else if (type === "") {
      set("series", title);
    }
  }

  // add_number: only for a techreport/manual item — the primary docid.
  if (relatonType === "techreport" || relatonType === "manual") {
    const ids = identifierEntries(rec);
    set("number", identifierText(ids.find((d) => d.primary === true) ?? ids[0]));
  }

  // add_edition
  set("edition", contentOf(rec.edition));

  // add_contributor: publisher; a distributor maps by item type.
  for (const c of contributors(rec)) {
    if (!isRec(c.organization)) continue;
    const name = orgName(c.organization);
    if (!name) continue;
    const roles = roleTypes(c);
    if (roles.includes("publisher")) set("publisher", name);
    else if (roles.includes("distributor")) {
      if (relatonType === "techreport") set("institution", name);
      else if (["inproceedings", "conference", "manual", "proceedings"].includes(relatonType)) set("organization", name);
      else if (["mastersthesis", "phdthesis"].includes(relatonType)) set("school", name);
    }
  }

  // add_date: published → year + month; accessed → urldate.
  let monthNumeric = 0;
  for (const date of dateEntries(rec)) {
    const type = contentOf(date.type);
    const value = dateValue(date);
    if (type === "published") {
      const [year = "", month = ""] = value.split("-");
      set("year", year);
      const numeric = Number.parseInt(month, 10);
      if (month && Number.isInteger(numeric) && numeric >= 1 && numeric <= 12) {
        set("month", BIBTEX_MONTHS[numeric - 1]!);
        monthNumeric = numeric;
      }
    } else if (type === "accessed") {
      set("urldate", value);
    }
  }

  // add_address: formatted place, city, region.
  const place = asArray(rec.place).filter(isRec)[0];
  if (place) {
    const region = asArray(place.region)[0];
    const parts = [firstString(place.formatted_place, place.formattedPlace), contentOf(place.city), contentOf(region)].filter(Boolean);
    set("address", parts.join(", "));
  }

  // add_note: typed notes map to their BibTeX field, an untyped one to note.
  for (const note of asArray(rec.note)) {
    const type = isRec(note) ? contentOf(note.type) : "";
    const value = contentOf(note);
    if (type === "annote") set("annote", value);
    else if (type === "howpublished") set("howpublished", value);
    else if (type === "comment") set("comment", value);
    else if (type === "tableOfContents") set("content", value);
    else if (type === "") set("note", value);
  }

  // add_relation: a partOf relation names the container volume.
  const partOf = relationOf(rec, "partOf");
  if (partOf) set("booktitle", bibitemTitleOf(partOf, true));

  // add_extent: locality entries (and locality stacks) by type.
  const addLocality = (loc: unknown) => {
    if (!isRec(loc)) return;
    const type = contentOf(loc.type);
    const from = firstString(loc.reference_from, loc.referenceFrom);
    const to = firstString(loc.reference_to, loc.referenceTo);
    if (type === "chapter") set("chapter", from);
    else if (type === "page") set("pages", to ? `${from}--${to}` : from);
    else if (type === "volume") set("volume", from);
    else if (type === "issue") set("issue", from);
  };
  for (const extent of asArray(rec.extent).filter(isRec)) {
    for (const loc of asArray(extent.locality)) addLocality(loc);
    for (const stack of asArray(extent.locality_stack).filter(isRec)) {
      for (const loc of asArray(stack.locality)) addLocality(loc);
    }
  }

  // add_classification
  for (const classification of asArray(rec.classification).filter(isRec)) {
    const type = contentOf(classification.type);
    const value = firstString(classification.value, classification.content);
    if (type === "type") set("type", value);
    else if (type === "mendeley") set("mendeley-tags", value);
  }

  // add_keyword
  set("keywords", keywordTexts(rec).join(", "));

  // add_docidentifier: isbn / lccn / issn
  for (const id of identifierEntries(rec)) {
    const type = contentOf(id.type).toLowerCase();
    const value = identifierText(id);
    if (type === "isbn") set("isbn", value);
    else if (type === "lccn") set("lccn", value);
    else if (type === "issn") set("issn", value);
  }

  // add_timestamp
  set("timestamp", contentOf(rec.fetched));

  // add_link: source entries by type.
  for (const source of sourceEntries(rec)) {
    const type = contentOf(source.type).toLowerCase();
    const value = contentOf(source);
    if (type === "doi") set("doi", value);
    else if (type === "file") set("file2", value);
    else if (type === "src") set("url", value);
  }

  if (monthNumeric) fields.set("month_numeric", String(monthNumeric));

  const entries = [...fields];
  const body = entries
    .map(([name, value], i) => `  ${name} = {${value}}${i === entries.length - 1 ? "" : ","}`)
    .join("\n");
  return `@${entryType}{${bibtexKey(rec)},\n${body}\n}\n`;
}

// --- RIS (converter/ris/to_ris.rb) -----------------------------------------

const RIS_ENTRY_TYPES: Record<string, string> = {
  standard: "STD",
  book: "BOOK",
  article: "JOUR",
  inbook: "CHAP",
  inproceedings: "CONF",
  report: "RPRT",
  thesis: "THES",
  website: "ELEC",
  webresource: "ELEC",
};

function risPersonName(person: unknown): string {
  const { family, given, complete } = personNameParts(person);
  if (family && given) return `${family}, ${given}`;
  if (family) return family;
  return complete;
}

export function toRisExport(data: Record<string, unknown>): string {
  const rec = data as Rec;
  const lines: string[] = [`TY  - ${RIS_ENTRY_TYPES[typeOf(rec)] ?? "STD"}`];
  const add = (tag: string, value: string) => {
    if (value) lines.push(`${tag}  - ${value}`);
  };
  const has = (tag: string) => lines.some((line) => line.startsWith(`${tag}  - `));

  for (const c of contributors(rec)) {
    const roles = roleTypes(c);
    const authorish = roles.some((r) => r === "author" || r === "performer" || r === "editor");
    const publisher = roles.includes("publisher");
    if (authorish && c.person) {
      add("AU", risPersonName(c.person));
    } else if (authorish && c.organization) {
      add("AU", orgName(c.organization));
    } else if (publisher && c.organization && !has("PB")) {
      add("PB", orgName(c.organization));
    }
  }

  add("TI", composedTitle(rec));
  add("ID", primaryDocid(rec));
  add("PY", yearOf(rec));
  add("ET", contentOf(rec.edition));
  add("LA", languageList(rec)[0] ?? "");
  for (const keyword of keywordTexts(rec)) add("KW", keyword);
  add("UR", sourceUri(rec));
  lines.push("ER  - ");
  return lines.join("\r\n") + "\r\n";
}

// --- CSL-JSON (converter/csl.rb) -------------------------------------------

const CSL_ENTRY_TYPES: Record<string, string> = {
  standard: "standard",
  book: "book",
  article: "article-journal",
  inbook: "chapter",
  inproceedings: "paper-conference",
  report: "report",
  thesis: "thesis",
  website: "webpage",
  webresource: "webpage",
};

function cslAuthors(data: Rec): Rec[] {
  const out: Rec[] = [];
  for (const c of contributors(data)) {
    const roles = roleTypes(c);
    if (!roles.some((r) => ["author", "performer", "editor"].includes(r))) continue;
    if (c.person) {
      const { family, given, complete } = personNameParts(c.person);
      if (family) out.push({ family, ...(given ? { given } : {}) });
      else if (complete) out.push({ literal: complete });
    } else if (c.organization) {
      const name = orgName(c.organization);
      if (name) out.push({ literal: name });
    }
  }
  return out;
}

function cslPublisher(data: Rec): string {
  const withRole = contributors(data).find(
    (c) => c.organization && roleTypes(c).includes("publisher"),
  );
  return withRole ? orgName(withRole.organization) : "";
}

export function toCslJsonExport(data: Record<string, unknown>): string {
  const rec = data as Rec;
  const out: Rec = {};
  const docid = primaryDocid(rec);
  out.id = docid || "relaton";
  out.type = CSL_ENTRY_TYPES[typeOf(rec)] ?? "standard";
  const title = composedTitle(rec);
  if (title) out.title = title;
  const authors = cslAuthors(rec);
  if (authors.length) out.author = authors;
  const year = yearOf(rec);
  if (year) out.issued = { "date-parts": [[year]] };
  const publisher = cslPublisher(rec);
  if (publisher) out.publisher = publisher;
  if (docid) out.number = docid;
  const edition = contentOf(rec.edition);
  if (edition) out.edition = edition;
  const language = languageList(rec)[0] ?? "";
  if (language) out.language = language;
  const keywords = keywordTexts(rec);
  if (keywords.length) out.keyword = keywords;
  const uri = sourceUri(rec);
  if (uri) out.URL = uri;
  return JSON.stringify([out]) + "\n";
}
