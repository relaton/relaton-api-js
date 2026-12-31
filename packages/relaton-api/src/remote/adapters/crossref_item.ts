// The Crossref work → Relaton item mapping of the `doi` adapter
// (relaton-api-js#308).
//
// This mirrors `Relaton::Doi::Parser` (lib/relaton/doi/parser.rb) field for
// field — the type table, the relation-type table, the title/subtitle/short
// split, the date parts, the DOI/ISBN/ISSN identifiers with the ISSN type
// spelling, the source URIs, the contributor set (authors, editors,
// translators, the publisher organization with its institution acronym, the
// standards body as authorizer, funders as enablers, project investigators),
// the place split, the extent, the series, the medium and the `ext` doctype —
// so an item this Worker caches is the item the Ruby gem would have built,
// and a client consumes both identically.
//
// The mapping is pure: everything that needs the network (the batched
// relation titles, the parent item, the publisher location) is derived here
// as a *query* and answered by the adapter, then handed back in
// `CrossrefParseContext`. That keeps this file unit-testable and keeps every
// upstream call in one place.

/** A Crossref work: loosely typed, as the API is. */
export interface CrossrefWork {
  [field: string]: unknown;
}

/** A Crossref content link: a document location, or a TDM endpoint to skip. */
export interface CrossrefLink {
  URL?: string;
  "intended-application"?: string;
}

/** What the adapter answered for the enrichments this mapping may need. */
export interface CrossrefParseContext {
  /** Titles of the related works, by DOI: one batched lookup for all of them. */
  relationTitles: ReadonlyMap<string, string[]>;
  /** The parent book/editors of a book part, when the part carries none. */
  parentItem: CrossrefWork | null;
  /** `publisher-location` of the container, when the work carries none. */
  location: string | null;
}

export const CROSSREF_TYPES: Readonly<Record<string, string>> = {
  "book-chapter": "inbook",
  "book-part": "inbook",
  "book-section": "inbook",
  "book-series": "book",
  "book-set": "book",
  "book-track": "inbook",
  component: "misc",
  database: "dataset",
  dissertation: "thesis",
  "edited-book": "book",
  grant: "misc",
  "journal-article": "article",
  "journal-issue": "article",
  "journal-volume": "journal",
  monograph: "book",
  other: "misc",
  "peer-review": "article",
  "posted-content": "dataset",
  "proceedings-article": "inproceedings",
  "proceedings-series": "proceedings",
  "reference-book": "book",
  "reference-entry": "inbook",
  "report-component": "techreport",
  "report-series": "techreport",
  report: "techreport",
};

export const CROSSREF_RELATION_TYPES: Readonly<Record<string, string>> = {
  "is-cited-by": "isCitedIn",
  "belongs-to": "related",
  "is-child-of": "includedIn",
  "is-expression-of": "expressionOf",
  "has-expression": "hasExpression",
  "is-manifestation-of": "manifestationOf",
  "is-manuscript-of": "draftOf",
  "has-manuscript": "hasDraft",
  "is-preprint-of": "draftOf",
  "has-preprint": "hasDraft",
  "is-replaced-by": "obsoletedBy",
  replaces: "obsoletes",
  "is-translation-of": "translatedFrom",
  "has-translation": "hasTranslation",
  "is-version-of": "editionOf",
  "has-version": "hasEdition",
  "is-based-on": "updates",
  "is-basis-for": "updatedBy",
  "is-comment-on": "commentaryOf",
  "has-comment": "hasCommentary",
  "is-continued-by": "hasSuccessor",
  continues: "successorOf",
  "is-derived-from": "derives",
  "has-derivation": "derivedFrom",
  "is-documented-by": "describedBy",
  documents: "describes",
  "is-part-of": "partOf",
  "has-part": "hasPart",
  "is-review-of": "reviewOf",
  "has-review": "hasReview",
  references: "cites",
  "is-referenced-by": "isCitedIn",
  requires: "hasComplement",
  "is-required-by": "complementOf",
  "is-supplement-to": "complementOf",
  "is-supplemented-by": "hasComplement",
};

// `Relaton::Doi::Parser::COUNTRIES`: the one country spelled as an
// abbreviation in a Crossref publisher-location.
const COUNTRIES = ["USA"];
// Link applications that are a TDM endpoint, not a document location.
const DISFAVORED_LINK_APPLICATIONS = ["similarity-checking", "text-mining"];
// The work types whose `container-title` names a parent they are included in.
const INCLUDED_IN_TYPES = [
  "book", "book-chapter", "book-part", "book-section", "book-track", "dataset", "journal-issue",
  "journal-value", "proceedings-article", "reference-entry", "report-component",
];
// The work types that take their authors/editors from the parent item.
const PARENT_CONTRIBUTOR_TYPES = ["inbook", "inproceedings", "dataset"];
// A container-title is a series, not the work's own title, for these types.
const SERIES_EXCLUDED_TYPES = ["inbook", "incollection", "inproceedings"];
// The Crossref `filter=type:` sets of the two enrichment searches.
const PARENT_FILTER_TYPES = ["book", "book-set", "edited-book", "monograph", "reference-book"];
const LOCATION_FILTER_TYPES = ["book-chapter", "book-part", "book-section", "book-track"];

// Matches content that looks like markup — `Relaton::Doi::Parser::TAG_RE`.
const TAG_RE = /<[a-zA-Z/!?]/;

// `Relaton::Core::Escape::HTML_UNESCAPES` plus its numeric-reference form.
// The gem's decoder knows exactly these five named entities and every numeric
// reference; a named entity it does not know stays literal, and so does ours,
// so both implementations agree on every string they are handed.
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
};

// `Relaton::Core::Escape::HTML_ENTITY`.
const HTML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;

/** Numeric and the five named HTML entities, as `Relaton::Core::Escape` decodes them. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(HTML_ENTITY_RE, (whole, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return named === undefined ? whole : (NAMED_ENTITIES[named] ?? whole);
  });
}

/**
 * Prepare raw Crossref content: HTML entities decoded only when the string
 * carries no markup of its own. Crossref escapes an ampersand *inside* real
 * markup, so an unconditional decode would turn `<jats:p>Smith &amp;
 * Jones</jats:p>` into markup that no longer parses (metanorma-pdfa#99).
 */
export function normalizeMarkup(text: string | null | undefined): string | undefined {
  if (text === null || text === undefined) return undefined;
  if (TAG_RE.test(text)) return text;
  return decodeHtmlEntities(text);
}

/** Trailing punctuation and whitespace off a Crossref string (`Parser#str_cleanup`). */
export function strCleanup(text: string): string {
  return text.trim().replace(/[,/\s]+$/, "").replace(/\s:$/, "");
}

/** Capitalize an all-caps word of more than two letters (`Parser#titlecase`). */
export function titleCase(text: string): string {
  return text
    .split(/\s+/)
    .map((word) => (word.length > 2 && word.toUpperCase() === word && !/\.&/.test(word)
      ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
      : word))
    .join(" ");
}

function arrayify<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]) as T[];
}

function stringsOf(value: unknown): string[] {
  return arrayify(value).filter((v): v is string => typeof v === "string");
}

/** The Relaton doctype of a Crossref work type, or the raw type (`Parser#parse_type`). */
export function relatonTypeOf(work: CrossrefWork): string | undefined {
  const raw = typeof work.type === "string" ? work.type : undefined;
  if (raw === undefined) return undefined;
  return CROSSREF_TYPES[raw] ?? raw;
}

/** The main title of a work, before any enrichment runs (`Parser#parse_title`). */
export function mainTitlesOf(work: CrossrefWork): string[] {
  const titles = stringsOf(work.title);
  if (titles.length) return titles;
  const projectTitles = arrayify(work.project as { "project-title"?: { title?: string }[] }[])
    .flatMap((project) => arrayify(project["project-title"]).map((t) => t?.title))
    .filter((t): t is string => typeof t === "string");
  if (projectTitles.length) return projectTitles;
  const container = stringsOf(work["container-title"]);
  return container.length > 1 ? container.slice(0, -1) : [];
}

/** The DOI of a Crossref work, or null. */
export function doiOf(work: CrossrefWork): string | null {
  return typeof work.DOI === "string" && work.DOI.length > 0 ? work.DOI : null;
}

// `Parser#relation_doi`: the scheme and URL prefixes a relation id may carry.
const RELATION_DOI_PREFIX_RE = /^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i;
// A relation id shaped like a DOI when it carries no `id-type: doi`
// (`Parser#relation_doi` accepts the bare form with or without a prefix).
const RELATION_DOI_SHAPE_RE = /^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)?10\.\d{4,9}\//i;

/**
 * The bare lower-case DOI of a Crossref relation target, as the gem's
 * `Parser#relation_doi`: the `doi:` scheme and doi.org URL prefixes stripped
 * and the id lower-cased; a target that is neither `id-type: doi` nor a
 * DOI-shaped id is not a DOI (null). This is the lookup key only — the
 * bibitem keeps the relation id as Crossref printed it.
 */
export function relationDoiOf(target: { id?: unknown; "id-type"?: unknown } | null | undefined): string | null {
  if (!target || typeof target !== "object") return null;
  const id = typeof target.id === "string" ? target.id : "";
  if (!id.length) return null;
  const idType = typeof target["id-type"] === "string" ? target["id-type"].toLowerCase() : "";
  if (idType !== "doi" && !RELATION_DOI_SHAPE_RE.test(id)) return null;
  return id.replace(RELATION_DOI_PREFIX_RE, "").toLowerCase();
}

/** The bare DOIs of every relation target, in Crossref order, deduplicated (`Parser#relation_doi`). */
export function relationDoisOf(work: CrossrefWork): string[] {
  const out: string[] = [];
  const relation = (work.relation ?? {}) as Record<string, { id?: string; "id-type"?: string }[]>;
  for (const targets of Object.values(relation)) {
    for (const target of arrayify(targets)) {
      const doi = relationDoiOf(target);
      if (doi && !out.includes(doi)) out.push(doi);
    }
  }
  return out;
}

/** The first publication year of a work (`Parser#fetch_year`). */
function yearOf(work: CrossrefWork): string | null {
  for (const field of ["published", "approved", "created"]) {
    const parts = datePartsOf(work, field);
    if (parts && parts.length) return String(parts[0]);
  }
  return null;
}

function datePartsOf(work: CrossrefWork, field: string): number[] | null {
  const raw = (work[field] as { "date-parts"?: number[][] } | undefined)?.["date-parts"];
  const first = arrayify(raw)[0];
  if (!first) return null;
  const compact = arrayify(first).filter((p): p is number => typeof p === "number");
  return compact.length ? compact : null;
}

function dateOf(work: CrossrefWork, field: string): string | null {
  const parts = datePartsOf(work, field);
  return parts ? parts.map((p) => String(p).padStart(2, "0")).join("-") : null;
}

/**
 * Whether a book part takes the parent item's authors (`Parser#
 * contribs_from_parent`): only a part of a container that carries no author
 * of its own — and never one that has both an author and an editor.
 */
export function parentAuthorsNeeded(work: CrossrefWork): boolean {
  if (!PARENT_CONTRIBUTOR_TYPES.includes(relatonTypeOf(work) ?? "")) return false;
  if (!stringsOf(work["container-title"]).length) return false;
  const hasAuthors = arrayify(work.author as unknown[]).length > 0;
  const hasEditors = arrayify(work.editor as unknown[]).length > 0;
  if (hasAuthors && hasEditors) return false;
  return !hasAuthors;
}

/**
 * Whether the mapping needs the parent item at all: for the parent's
 * authors, or for the editors of an `includedIn` relation's container.
 */
export function needsParentItem(work: CrossrefWork): boolean {
  return parentAuthorsNeeded(work) || includedInNeeded(work);
}

function includedInNeeded(work: CrossrefWork): boolean {
  return stringsOf(work["container-title"]).length > 0
    && INCLUDED_IN_TYPES.includes(String(work.type ?? ""));
}

/** The `query` and `filter` of the parent-item search (`Parser#parent_item`). */
export function parentQueryOf(work: CrossrefWork): { query: string; filter: string } | null {
  const container = stringsOf(work["container-title"])[0];
  if (container === undefined) return null;
  const query = [container, yearOf(work)].filter(Boolean).join("+").replace(/\s+/g, "+");
  return { query, filter: `type:${PARENT_FILTER_TYPES.join(",type:")}` };
}

/** The `query` and `filter` of the publisher-location search (`Parser#fetch_location`). */
export function locationQueryOf(work: CrossrefWork): { query: string; filter: string; containerTitle: string } | null {
  const title = mainTitlesOf(work)[0];
  if (title === undefined) return null;
  const publisher = typeof work.publisher === "string" ? work.publisher : null;
  const query = [title, yearOf(work), publisher].filter(Boolean).join("+").replace(/\s+/g, "+");
  return { query, filter: `type:${LOCATION_FILTER_TYPES.join(",type:")}`, containerTitle: title };
}

function titleOf(text: string, type = "main"): Record<string, unknown> {
  return { type, content: strCleanup(normalizeMarkup(text) ?? text), script: "Latn" };
}

function localized(text: string): Record<string, unknown> {
  return { content: normalizeMarkup(text) ?? text, language: "en", script: "Latn" };
}

function organizationOf(name: string, abbreviation?: string | null): Record<string, unknown> {
  const org: Record<string, unknown> = { name: [{ content: normalizeMarkup(name) ?? name }] };
  if (abbreviation) org.abbreviation = { content: normalizeMarkup(abbreviation) ?? abbreviation };
  return org;
}

function personOf(person: Record<string, unknown>): { person: Record<string, unknown> } {
  const family = typeof person.family === "string" ? titleCase(person.family) : "";
  const name: Record<string, unknown> = { surname: localized(family) };
  if (typeof person.given === "string") name.forename = [localized(titleCase(person.given))];
  if (typeof person.suffix === "string") name.addition = [localized(person.suffix)];
  if (typeof person.name === "string") name.completename = localized(person.name);
  if (typeof person.prefix === "string") name.prefix = [localized(person.prefix)];
  const built: Record<string, unknown> = { name };
  const affiliations = arrayify(person.affiliation as { name?: string }[])
    .map((a) => a?.name)
    .filter((n): n is string => typeof n === "string");
  if (affiliations.length) {
    built.affiliation = affiliations.map((n) => ({ organization: organizationOf(n) }));
  }
  if (typeof person.ORCID === "string") {
    built.identifier = [{ type: "orcid", content: person.ORCID }];
  }
  return { person: built };
}

function contributorOf(entity: Record<string, unknown>, type: string, description?: string): Record<string, unknown> {
  const role: Record<string, unknown> = { type };
  if (description) role.description = [{ content: description }];
  return { role: [role], ...entity };
}

function contributorsOf(work: CrossrefWork, ctx: CrossrefParseContext): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];

  for (const project of arrayify(work.project as Record<string, unknown>[])) {
    for (const [field, description] of [["lead-investigator", "lead investigator"], ["investigator", "investigator"]] as const) {
      for (const investigator of arrayify(project[field] as Record<string, unknown>[])) {
        out.push(contributorOf(personOf(investigator), "author", description));
      }
    }
  }

  for (const type of ["author", "editor", "translator"]) {
    for (const entry of arrayify(work[type] as Record<string, unknown>[])) {
      const entity = typeof entry.family === "string" && entry.family.length
        ? personOf(entry)
        : { organization: organizationOf(strCleanup(String(entry.name ?? ""))) };
      out.push(contributorOf(entity, type));
    }
  }

  // A book part without authors of its own takes the parent's.
  if (parentAuthorsNeeded(work) && ctx.parentItem) {
    for (const entry of arrayify(ctx.parentItem.author as Record<string, unknown>[])) {
      out.push(contributorOf(personOf(entry), "author"));
    }
  }

  const publisher = typeof work.publisher === "string" ? work.publisher : null;
  if (publisher) {
    const institution = arrayify(work.institution as { name?: string; acronym?: string[] }[]).find((i) =>
      typeof i?.name === "string" && (publisher.includes(i.name) || i.name.includes(publisher))
    );
    out.push(contributorOf({ organization: organizationOf(strCleanup(publisher), institution?.acronym?.[0]) }, "publisher"));
  }

  const standardsBody = work["standards-body"] as { name?: string; acronym?: string } | undefined;
  if (standardsBody?.name) {
    out.push(contributorOf({ organization: organizationOf(standardsBody.name, standardsBody.acronym) }, "authorizer"));
  }

  for (const project of arrayify(work.project as { funding?: { funder?: { name?: string } }[] }[])) {
    for (const funding of arrayify(project.funding)) {
      const name = funding?.funder?.name;
      if (name) out.push(contributorOf({ organization: organizationOf(name) }, "enabler"));
    }
  }
  for (const funder of arrayify(work.funder as { name?: string }[])) {
    if (funder?.name) out.push(contributorOf({ organization: organizationOf(funder.name) }, "enabler"));
  }

  return out;
}

/** The `publisher-location` split into city / region / country (`Parser#parse_place`). */
export function placesOf(location: string): Record<string, unknown>[] {
  const [firstRaw, secondRaw] = location.split(", ");
  const city = strCleanup(firstRaw ?? "");
  const second = secondRaw !== undefined ? strCleanup(secondRaw) : null;
  if (second && COUNTRIES.includes(second)) {
    return [{ city, country: [{ content: second }] }];
  }
  if (second && second === second.toUpperCase()) {
    return [{ city, region: [{ content: second }] }];
  }
  if (!second || city === second) return [{ city }];
  return [{ city }, { city: second }];
}

function relationsOf(work: CrossrefWork, ctx: CrossrefParseContext): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];

  if (includedInNeeded(work)) {
    const contributors = arrayify(ctx.parentItem?.editor as Record<string, unknown>[])
      .map((editor) => contributorOf(personOf(editor), "editor"));
    for (const containerTitle of stringsOf(work["container-title"])) {
      out.push({
        type: "includedIn",
        bibitem: {
          title: [{ content: normalizeMarkup(containerTitle) ?? containerTitle }],
          ...(contributors.length ? { contributor: contributors } : {}),
        },
      });
    }
  }

  // Crossref leaves the key out of some records (SAE standards).
  const relation = (work.relation ?? {}) as Record<string, { id?: string; "id-type"?: string }[]>;
  for (const [crossrefType, targets] of Object.entries(relation)) {
    const mapped = CROSSREF_RELATION_TYPES[crossrefType];
    const type = mapped ?? "related";
    // A relation's description is one localized string (`Bib::Relation`).
    const description = mapped ? undefined : { content: crossrefType };
    for (const target of arrayify(targets)) {
      const id = target?.id;
      if (typeof id !== "string" || !id.length) continue;
      // The batched lookup keys are bare DOIs; a URL-form or doi: id
      // (`https://doi.org/…`) is normalised before the lookup (relaton-api-js#399).
      const doi = relationDoiOf(target);
      const titles = (doi ? ctx.relationTitles.get(doi) : undefined) ?? [];
      out.push({
        type,
        ...(description ? { description } : {}),
        bibitem: {
          ...(titles.length ? { title: titles.map((t) => titleOf(t)) } : {}),
          docidentifier: [{ content: id, type: "DOI" }],
        },
      });
    }
  }

  return out;
}

function extentsOf(work: CrossrefWork): Record<string, unknown>[] {
  const locality: Record<string, unknown>[] = [];
  if (typeof work.volume === "string") locality.push({ type: "volume", reference_from: work.volume });
  if (typeof work.issue === "string") locality.push({ type: "issue", reference_from: work.issue });
  if (typeof work.page === "string") {
    const [from, to] = work.page.split("-");
    locality.push({ type: "page", reference_from: from, ...(to ? { reference_to: to } : {}) });
  }
  return locality.length ? [{ locality }] : [];
}

function seriesOf(work: CrossrefWork): Record<string, unknown>[] {
  const container = stringsOf(work["container-title"]);
  if (!container.length) return [];
  const type = relatonTypeOf(work) ?? "";
  if (SERIES_EXCLUDED_TYPES.includes(type) || work.type === "report-component") return [];

  if (mainTitlesOf(work).length) {
    return container.map((title) => ({ title: [{ content: normalizeMarkup(title) ?? title }] }));
  }
  if (container.length > 1) {
    const short = stringsOf(work["short-container-title"]).at(-1);
    return [{
      title: [{ content: normalizeMarkup(container.at(-1)!) ?? container.at(-1)! }],
      ...(short ? { abbreviation: { content: normalizeMarkup(short) ?? short } } : {}),
    }];
  }
  return [];
}

/**
 * The Relaton item of a Crossref work: the same fields
 * `Relaton::Doi::Parser#parse` sets, in the same shapes.
 */
export function crossrefItemOf(
  work: CrossrefWork,
  ctx: CrossrefParseContext,
  options: { fetchedOn: string },
): Record<string, unknown> {
  const identifiers: Record<string, unknown>[] = [];
  for (const id of stringsOf(work.DOI)) identifiers.push({ type: "DOI", content: id, primary: true });
  for (const id of stringsOf(work.ISBN)) identifiers.push({ type: "ISBN", content: id, primary: false });
  const issnTypes = arrayify(work["issn-type"] as { value?: string; type?: string }[]);
  for (const id of stringsOf(work.ISSN)) {
    const issnType = issnTypes.find((entry) => entry?.value === id)?.type;
    identifiers.push({
      type: issnType ? `issn.${issnType}` : "issn",
      content: id,
      primary: false,
    });
  }

  const dates: Record<string, unknown>[] = [];
  for (const type of ["issued", "published", "approved"]) {
    const at = dateOf(work, type);
    if (at) dates.push({ type, at });
  }
  if (!dates.length) {
    const created = dateOf(work, "created");
    if (created) dates.push({ type: "created", at: created });
  }

  const uris: Record<string, unknown>[] = [];
  if (typeof work.URL === "string") uris.push({ type: "DOI", content: work.URL });
  const primaryResource = (work.resource as { primary?: CrossrefLink } | undefined)?.primary;
  const links: CrossrefLink[] = [
    ...arrayify(work.link as CrossrefLink[]),
    ...(primaryResource ? [primaryResource] : []),
  ];
  for (const link of links) {
    if (DISFAVORED_LINK_APPLICATIONS.includes(link["intended-application"] ?? "")) continue;
    if (typeof link.URL !== "string") continue;
    uris.push({ type: /\.pdf$/i.test(link.URL) ? "pdf" : "src", content: link.URL });
  }

  const titles = mainTitlesOf(work).map((t) => titleOf(t));
  for (const subtitle of stringsOf(work.subtitle)) titles.push(titleOf(subtitle, "subtitle"));
  for (const short of stringsOf(work["short-title"])) titles.push(titleOf(short, "short"));

  const contributors = contributorsOf(work, ctx);
  const relations = relationsOf(work, ctx);
  const extents = extentsOf(work);
  const series = seriesOf(work);
  const location = typeof work["publisher-location"] === "string"
    ? work["publisher-location"]
    : ctx.location;

  const item: Record<string, unknown> = {
    fetched: options.fetchedOn,
    ...(work.type !== undefined ? { type: relatonTypeOf(work) } : {}),
    ...(titles.length ? { title: titles } : {}),
    ...(uris.length ? { source: uris } : {}),
    ...(identifiers.length ? { docidentifier: identifiers } : {}),
    ...(dates.length ? { date: dates } : {}),
    ...(contributors.length ? { contributor: contributors } : {}),
    ...(location ? { place: placesOf(location) } : {}),
    ...(relations.length ? { relation: relations } : {}),
    ...(extents.length ? { extent: extents } : {}),
    ...(series.length ? { series } : {}),
    ...(arrayify(work.degree as string[]).length ? { medium: { genre: arrayify(work.degree as string[])[0]! } } : {}),
    ...(work.abstract ? { abstract: [localized(String(work.abstract))] } : {}),
    ...(work.type !== undefined ? { ext: { doctype: { content: work.type } } } : {}),
  };
  return item;
}

/**
 * Every DOI the built item claims, lower-cased: what the adapter checks the
 * requested DOI against before it stores anything (identity validation).
 */
export function doisClaimedBy(item: Record<string, unknown>): string[] {
  const entries = arrayify(item.docidentifier as { type?: string; content?: string }[]);
  return entries
    .filter((entry) => entry?.type === "DOI" && typeof entry.content === "string")
    .map((entry) => (entry.content as string).toLowerCase());
}
