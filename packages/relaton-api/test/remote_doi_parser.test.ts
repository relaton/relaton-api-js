import { describe, expect, it } from "vitest";
import { parseItem } from "relaton";
import {
  CROSSREF_RELATION_TYPES,
  CROSSREF_TYPES,
  crossrefItemOf,
  decodeHtmlEntities,
  doisClaimedBy,
  locationQueryOf,
  mainTitlesOf,
  needsParentItem,
  parentAuthorsNeeded,
  normalizeMarkup,
  parentQueryOf,
  relationDoiOf,
  relationDoisOf,
  relatonTypeOf,
  placesOf,
  titleCase,
  strCleanup,
} from "../src/remote/adapters/crossref_item";

// The `doi` adapter's Crossref → Relaton mapping (relaton-api-js#308),
// mirrored from `Relaton::Doi::Parser` (lib/relaton/doi/parser.rb): the
// fields the gem's DOI record carries, so a cached item and a gem-built item
// are the same record to a client.

const FETCHED = "2026-12-24";

const BOOK = {
  DOI: "10.1002/9781118653128",
  type: "book",
  title: ["A Wiley Book"],
  subtitle: ["Subtitle Here"],
  "short-title": ["Wiley Book"],
  ISBN: ["9781118653128", "9781118653129"],
  publisher: "Wiley",
  "publisher-location": "Hoboken, NJ",
  institution: [{ name: "Wiley", acronym: ["WILEY"] }],
  URL: "https://doi.org/10.1002/9781118653128",
  published: { "date-parts": [[2015, 1, 1]] },
  issued: { "date-parts": [[2014, 12]] },
  author: [
    { given: "jane", family: "DOE", ORCID: "0000-0002-1825-0097" },
    { name: "The Consortium" },
  ],
  editor: [{ given: "John", family: "Smith" }],
  abstract: "<jats:p>An abstract &amp; more</jats:p>",
  "container-title": ["Wiley Series"],
  volume: "2",
  issue: "3",
  page: "10-20",
  degree: ["PhD"],
  relation: {
    "has-part": [
      { id: "10.1002/9781118653128.ch1" },
      { id: "10.1002/9781118653128.ch2" },
    ],
    "is-part-of": [{ id: "10.1002/9781118653128.parent" }],
    custom: [{ id: "10.1002/custom" }],
  },
  link: [
    { URL: "https://example.org/book.pdf" },
    { URL: "https://example.org/landing", "intended-application": "text-mining" },
    { URL: "https://example.org/landing2" },
  ],
  "standards-body": { name: "Standards Body", acronym: "SB" },
  funder: [{ name: "The Funder" }],
};

const CONTEXT = {
  relationTitles: new Map<string, string[]>([
    ["10.1002/9781118653128.ch1", ["Chapter One"]],
    ["10.1002/9781118653128.ch2", ["Chapter Two"]],
    ["10.1002/9781118653128.parent", ["The Parent Book"]],
  ]),
  parentItem: null,
  location: null,
};

describe("the Crossref type tables", () => {
  it("maps Crossref work types as the gem does", () => {
    expect(relatonTypeOf({ type: "book-chapter" })).toBe("inbook");
    expect(relatonTypeOf({ type: "journal-article" })).toBe("article");
    expect(relatonTypeOf({ type: "posted-content" })).toBe("dataset");
    expect(relatonTypeOf({ type: "monograph" })).toBe("book");
    expect(relatonTypeOf({ type: "report" })).toBe("techreport");
    expect(relatonTypeOf({ type: "proceedings-article" })).toBe("inproceedings");
    expect(CROSSREF_TYPES["book-set"]).toBe("book");
    // An unknown type stays as Crossref printed it.
    expect(relatonTypeOf({ type: "dataset-collection" })).toBe("dataset-collection");
    expect(relatonTypeOf({})).toBeUndefined();
    expect(Object.keys(CROSSREF_TYPES)).toHaveLength(25);
  });

  it("maps Crossref relation types as the gem does", () => {
    expect(CROSSREF_RELATION_TYPES["has-part"]).toBe("hasPart");
    expect(CROSSREF_RELATION_TYPES["is-part-of"]).toBe("partOf");
    expect(CROSSREF_RELATION_TYPES["is-referenced-by"]).toBe("isCitedIn");
    expect(CROSSREF_RELATION_TYPES["is-supplemented-by"]).toBe("hasComplement");
  });
});

describe("the Crossref string helpers", () => {
  it("decodes the entities the gem decodes and leaves the rest", () => {
    expect(decodeHtmlEntities("Smith &amp; Jones")).toBe("Smith & Jones");
    expect(decodeHtmlEntities("&#x2013; and &#8212;")).toBe("– and —");
    expect(decodeHtmlEntities("&apos;quoted&apos; &unknown;")).toBe("'quoted' &unknown;");
  });

  it("decodes entities only when there is no markup", () => {
    expect(normalizeMarkup("Smith &amp; Jones")).toBe("Smith & Jones");
    expect(normalizeMarkup("<jats:p>Smith &amp; Jones</jats:p>")).toBe("<jats:p>Smith &amp; Jones</jats:p>");
    expect(normalizeMarkup(undefined)).toBeUndefined();
  });

  it("cleans trailers and capitalizes all-caps words", () => {
    expect(strCleanup(" A title: ")).toBe("A title:");
    expect(strCleanup("A title,")).toBe("A title");
    expect(titleCase("JANE DOE")).toBe("Jane Doe");
    expect(titleCase("VAN DER BERG")).toBe("Van Der Berg");
    expect(titleCase("A UK STUDY")).toBe("A UK Study");
  });
});

describe("the enrichment queries", () => {
  it("derives the parent-item search from the container", () => {
    expect(mainTitlesOf({ title: ["T"] })).toEqual(["T"]);
    expect(mainTitlesOf({ "container-title": ["A", "B"] })).toEqual(["A"]);
    expect(parentQueryOf({
      "container-title": ["Wiley Series"],
      published: { "date-parts": [[2015, 1, 1]] },
    })).toEqual({
      query: "Wiley+Series+2015",
      filter: "type:book,type:book-set,type:edited-book,type:monograph,type:reference-book",
    });
  });

  it("asks for the parent item only when the record needs it", () => {
    expect(needsParentItem({ type: "book-chapter", "container-title": ["C"] })).toBe(true);
    expect(parentAuthorsNeeded({ type: "book-chapter", "container-title": ["C"] })).toBe(true);
    // A part with its own author takes no author from the parent, but its
    // includedIn relation still reads the parent's editors.
    expect(parentAuthorsNeeded({ type: "book-chapter", "container-title": ["C"], author: [{ family: "D" }] })).toBe(false);
    expect(needsParentItem({ type: "book-chapter", "container-title": ["C"], author: [{ family: "D" }] })).toBe(true);
    // A work that is no book part, or that names no container, needs no parent.
    expect(needsParentItem({ type: "book", author: [{ family: "D" }] })).toBe(false);
    expect(needsParentItem({ type: "book-chapter", title: ["T"] })).toBe(false);
  });

  it("derives the publisher-location search from the title, year and publisher", () => {
    expect(locationQueryOf({ title: ["A Chapter"], publisher: "Elsevier", published: { "date-parts": [[2020]] } }))
      .toEqual({
        query: "A+Chapter+2020+Elsevier",
        filter: "type:book-chapter,type:book-part,type:book-section,type:book-track",
        containerTitle: "A Chapter",
      });
  });

  it("collects the relation DOIs once, in order", () => {
    expect(relationDoisOf(BOOK)).toEqual([
      "10.1002/9781118653128.ch1",
      "10.1002/9781118653128.ch2",
      "10.1002/9781118653128.parent",
      "10.1002/custom",
    ]);
  });

  it("normalises URL-form and doi: relation ids as the gem's relation_doi does", () => {
    expect(relationDoisOf({
      relation: {
        "is-part-of": [
          { id: "https://doi.org/10.1002/0470841559", "id-type": "doi" },
          { id: "http://dx.doi.org/10.1002/0470841559", "id-type": "doi" },
          { id: "doi:10.1002/0470841559.CH1", "id-type": "doi" },
          { id: "10.1002/0470841559", "id-type": "doi" },
          { id: "10.1002/0470841559.ch2" },
          { id: "ISBN 978-0-306-40615-7" },
        ],
      },
    })).toEqual(["10.1002/0470841559", "10.1002/0470841559.ch1", "10.1002/0470841559.ch2"]);
    // A non-DOI target without id-type: doi is not a DOI.
    expect(relationDoiOf({ id: "not a doi" })).toBeNull();
    expect(relationDoiOf({ id: "https://example.org/x" })).toBeNull();
    // id-type: doi is the caller's assertion, as the gem takes it.
    expect(relationDoiOf({ id: "https://doi.org/10.1002/x", "id-type": "doi" })).toBe("10.1002/x");
  });
});

describe("placesOf", () => {
  it("splits a Crossref publisher-location as the gem does", () => {
    expect(placesOf("Hoboken, NJ")).toEqual([{ city: "Hoboken", region: [{ content: "NJ" }] }]);
    expect(placesOf("Hoboken, USA")).toEqual([{ city: "Hoboken", country: [{ content: "USA" }] }]);
    expect(placesOf("London")).toEqual([{ city: "London" }]);
    expect(placesOf("London, London")).toEqual([{ city: "London" }]);
    expect(placesOf("City, Other Place")).toEqual([{ city: "City" }, { city: "Other Place" }]);
  });
});

describe("crossrefItemOf", () => {
  const item = crossrefItemOf(BOOK, CONTEXT, { fetchedOn: FETCHED });

  it("builds an item the relaton model accepts", () => {
    const parsed = parseItem(item);
    expect(parsed.ok, parsed.ok ? "" : JSON.stringify(parsed.errors)).toBe(true);
  });

  it("carries the gem's DOI record fields", () => {
    expect(item.fetched).toBe(FETCHED);
    expect(item.type).toBe("book");
    expect(item.docidentifier).toEqual([
      { type: "DOI", content: "10.1002/9781118653128", primary: true },
      { type: "ISBN", content: "9781118653128", primary: false },
      { type: "ISBN", content: "9781118653129", primary: false },
    ]);
    expect(doisClaimedBy(item)).toEqual(["10.1002/9781118653128"]);
    expect(item.date).toEqual([
      { type: "issued", at: "2014-12" },
      { type: "published", at: "2015-01-01" },
    ]);
    expect(item.title).toEqual([
      { type: "main", content: "A Wiley Book", script: "Latn" },
      { type: "subtitle", content: "Subtitle Here", script: "Latn" },
      { type: "short", content: "Wiley Book", script: "Latn" },
    ]);
    expect(item.ext).toEqual({ doctype: { content: "book" } });
    expect(item.medium).toEqual({ genre: "PhD" });
    expect(item.extent).toEqual([{
      locality: [
        { type: "volume", reference_from: "2" },
        { type: "issue", reference_from: "3" },
        { type: "page", reference_from: "10", reference_to: "20" },
      ],
    }]);
    expect(item.place).toEqual([{ city: "Hoboken", region: [{ content: "NJ" }] }]);
  });

  it("maps the source URIs, skipping the TDM endpoints", () => {
    expect(item.source).toEqual([
      { type: "DOI", content: "https://doi.org/10.1002/9781118653128" },
      { type: "pdf", content: "https://example.org/book.pdf" },
      { type: "src", content: "https://example.org/landing2" },
    ]);
  });

  it("builds the contributor set: people, organizations and their roles", () => {
    const contributors = item.contributor as Record<string, unknown>[];
    const roles = contributors.map((c) => ((c.role as { type: string }[])[0])!.type);
    expect(roles).toEqual(["author", "author", "editor", "publisher", "authorizer", "enabler"]);

    const jane = contributors[0] as { person: { name: Record<string, unknown>; identifier: unknown[] } };
    expect(jane.person.name.surname).toEqual({ content: "Doe", language: "en", script: "Latn" });
    // Only an all-caps word is capitalized (`Parser#titlecase`).
    expect(jane.person.name.forename).toEqual([{ content: "jane", language: "en", script: "Latn" }]);
    expect(jane.person.identifier).toEqual([{ type: "orcid", content: "0000-0002-1825-0097" }]);

    const consortium = contributors[1] as { organization: { name: { content: string }[] } };
    expect(consortium.organization.name).toEqual([{ content: "The Consortium" }]);

    const publisher = contributors[3] as { organization: { name: unknown[]; abbreviation: unknown } };
    expect(publisher.organization.name).toEqual([{ content: "Wiley" }]);
    expect(publisher.organization.abbreviation).toEqual({ content: "WILEY" });
  });

  it("maps the relations: includedIn, hasPart with batched titles, and the unknown as related", () => {
    const relations = item.relation as Record<string, unknown>[];
    const byType = (type: string) => relations.filter((r) => r.type === type);

    expect(byType("includedIn")[0]!.bibitem).toEqual({ title: [{ content: "Wiley Series" }] });
    expect(byType("hasPart")).toEqual([
      {
        type: "hasPart",
        bibitem: {
          title: [{ type: "main", content: "Chapter One", script: "Latn" }],
          docidentifier: [{ content: "10.1002/9781118653128.ch1", type: "DOI" }],
        },
      },
      {
        type: "hasPart",
        bibitem: {
          title: [{ type: "main", content: "Chapter Two", script: "Latn" }],
          docidentifier: [{ content: "10.1002/9781118653128.ch2", type: "DOI" }],
        },
      },
    ]);
    expect(byType("partOf")[0]!.bibitem).toEqual({
      title: [{ type: "main", content: "The Parent Book", script: "Latn" }],
      docidentifier: [{ content: "10.1002/9781118653128.parent", type: "DOI" }],
    });
    // An unknown Crossref relation type is `related`, with the type as its description.
    expect(byType("related")[0]).toEqual({
      type: "related",
      description: { content: "custom" },
      bibitem: { docidentifier: [{ content: "10.1002/custom", type: "DOI" }] },
    });
  });

  it("titles a relation whose id is a doi.org URL or doi: scheme (relaton-api-js#399)", () => {
    const item5 = crossrefItemOf(
      {
        DOI: "10.1002/0470841559.ch1",
        type: "book-chapter",
        title: ["A Chapter"],
        relation: {
          "is-part-of": [{ id: "https://doi.org/10.1002/0470841559", "id-type": "doi" }],
          "has-part": [{ id: "doi:10.1002/0470841559.CH2", "id-type": "doi" }],
        },
      },
      {
        relationTitles: new Map<string, string[]>([
          ["10.1002/0470841559", ["The Parent Book"]],
          ["10.1002/0470841559.ch2", ["Second Chapter"]],
        ]),
        parentItem: null,
        location: null,
      },
      { fetchedOn: FETCHED },
    );
    const relations = item5.relation as {
      type: string;
      bibitem: { title?: { content: string }[]; docidentifier: { content: string }[] };
    }[];
    const partOf = relations.find((r) => r.type === "partOf")!;
    expect(partOf.bibitem.title).toEqual([{ type: "main", content: "The Parent Book", script: "Latn" }]);
    // The bibitem keeps the relation id as Crossref printed it, as the gem does.
    expect(partOf.bibitem.docidentifier).toEqual([{ content: "https://doi.org/10.1002/0470841559", type: "DOI" }]);
    const hasPart = relations.find((r) => r.type === "hasPart")!;
    expect(hasPart.bibitem.title).toEqual([{ type: "main", content: "Second Chapter", script: "Latn" }]);
    expect(hasPart.bibitem.docidentifier).toEqual([{ content: "doi:10.1002/0470841559.CH2", type: "DOI" }]);
  });

  it("keeps markup in the abstract and decodes plain entities", () => {
    expect(item.abstract).toEqual([{ content: "<jats:p>An abstract &amp; more</jats:p>", language: "en", script: "Latn" }]);
    expect(item.series).toEqual([{ title: [{ content: "Wiley Series" }] }]);
  });

  it("falls back to the created date, the project titles and the fetched location", () => {
    const item2 = crossrefItemOf(
      {
        DOI: "10.1002/x",
        type: "component",
        project: [{ "project-title": [{ title: "A Project" }] }],
        created: { "date-parts": [[2019, 5, 2]] },
      },
      { relationTitles: new Map(), parentItem: null, location: "Paris, FR" },
      { fetchedOn: FETCHED },
    );
    expect(item2.date).toEqual([{ type: "created", at: "2019-05-02" }]);
    expect(item2.title).toEqual([{ type: "main", content: "A Project", script: "Latn" }]);
    expect(item2.place).toEqual([{ city: "Paris", region: [{ content: "FR" }] }]);
    expect(item2.type).toBe("misc");
  });

  it("takes the parent's authors for a book part that has none", () => {
    const chapter = {
      DOI: "10.1002/ch",
      type: "book-chapter",
      title: ["Chapter"],
      "container-title": ["Wiley Series"],
      editor: [{ given: "Parent", family: "Editor" }],
    };
    expect(needsParentItem(chapter)).toBe(true);
    const item3 = crossrefItemOf(
      chapter,
      {
        relationTitles: new Map(),
        parentItem: { author: [{ given: "Ann", family: "Author" }], editor: [{ given: "Parent", family: "Editor" }] },
        location: null,
      },
      { fetchedOn: FETCHED },
    );
    const contributors = item3.contributor as { role: { type: string }[]; person?: { name: { surname: { content: string } } } }[];
    const author = contributors.find((c) => c.role[0]!.type === "author");
    expect(author?.person?.name.surname.content).toBe("Author");
    // The includedIn relation carries the parent's editors.
    const included = (item3.relation as { type: string; bibitem: { contributor?: unknown[] } }[])[0]!;
    expect(included.type).toBe("includedIn");
    expect(included.bibitem.contributor).toHaveLength(1);
  });

  it("labels an ISSN with its issn-type, as the gem spells it", () => {
    const item4 = crossrefItemOf(
      { DOI: "10.1002/j", type: "journal-article", ISSN: ["1234-5678"], "issn-type": [{ value: "1234-5678", type: "Electronic" }] },
      { relationTitles: new Map(), parentItem: null, location: null },
      { fetchedOn: FETCHED },
    );
    expect(item4.docidentifier).toEqual([
      { type: "DOI", content: "10.1002/j", primary: true },
      { type: "issn.Electronic", content: "1234-5678", primary: false },
    ]);
  });
});
