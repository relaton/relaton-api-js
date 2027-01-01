import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import facetCountsSql from "../migrations/0029_documents_search_facet_counts.sql?raw";
import {
  availabilityFacet,
  availabilityOf,
  availabilityWhere,
  normaliseUrl,
  recordLinksOf,
} from "../src/lib/availability";
import { copublisherFlavors, isResellerRealization } from "../src/lib/realizations";
import { splitSqlStatements } from "./split-sql";

// Availability and access metadata (relaton-api-js#322): three fixture
// documents — open (IETF RFC), commercial (ASTM), unknown (NIST, no
// classification) — plus the evidence the other levels rest on: an ISO
// record carrying its OBP preview link, and a BSI resold ASTM row sharing
// the ASTM designation (documents_search.norm) page beside the primary
// realization.

interface SeedDoc {
  key: string;
  file: string;
  data: Record<string, unknown>;
}

const RFC_SOURCE = "https://www.rfc-editor.org/info/rfc8446";
const ASTM_SOURCE = "http://www.astm.org/cgi-bin/resolver.cgi?D4175-23A";
const BSI_SOURCE =
  "https://shop.bsigroup.com/products/standard-terminology-relating-to-petroleum-products-liquid-fuels-and-lubricants-7";
const ISO_SOURCE = "https://www.iso.org/standard/62085.html";
const ISO_OBP = "https://www.iso.org/obp/ui/en/#!iso:std:62085:en";
const AAMI_SOURCE = "https://array.aami.org/doi/book/10.2345/9781570207334";
const AAMI_BSI_SOURCE = "https://shop.bsigroup.com/products/aami-cr500-2019";

const record = (
  key: string,
  idType: string,
  title: string,
  source: { type: string; content: string }[],
): Record<string, unknown> => ({
  doctype: "standard",
  docidentifier: [{ content: key, type: idType, primary: true }],
  title: [{ content: title, type: "main", language: ["en"] }],
  date: [{ type: "published", at: "2023-01-01" }],
  source,
});

const RECORDS: Record<string, SeedDoc[]> = {
  ietf: [
    {
      key: "RFC 8446",
      file: "data/rfc8446.yaml",
      data: record("RFC 8446", "IETF", "The Transport Layer Security (TLS) Protocol Version 1.3",
        [{ type: "src", content: RFC_SOURCE }]),
    },
  ],
  astm: [
    {
      key: "ASTM D4175-23A",
      file: "data/astm-d4175-23a.yaml",
      data: record("ASTM D4175-23A", "ASTM", "Standard Terminology Relating to Petroleum Products",
        [
          { type: "DOI", content: "https://doi.org/10.1520/d4175-23a" },
          { type: "src", content: ASTM_SOURCE },
        ]),
    },
  ],
  // The resold row: BSI's printed designation for the same ASTM work, keyed
  // by that spelling (relaton-data-bsi#4) — the same documents_search.norm.
  bsi: [
    {
      key: "ASTM D4175 - 23a",
      file: "data/standard-terminology-relating-to-petroleum-products-liquid-fuels-and-lubricants-7.yaml",
      data: record("ASTM D4175 - 23a", "BSI", "Standard Terminology Relating to Petroleum Products",
        [{ type: "src", content: BSI_SOURCE }]),
    },
    {
      key: "AAMI CR500:2019",
      file: "data/aami-cr500-2019.yaml",
      data: record("AAMI CR500:2019", "BSI", "AAMI CR500:2019",
        [{ type: "src", content: AAMI_BSI_SOURCE }]),
    },
  ],
  aami: [
    {
      key: "AAMI CR500:2019",
      file: "data/aami-cr500-2019.yaml",
      data: record("AAMI CR500:2019", "AAMI", "AAMI CR500:2019",
        [{ type: "src", content: AAMI_SOURCE }]),
    },
  ],
  iso: [
    {
      key: "ISO 9001:2015",
      file: "data/iso-9001-2015.yaml",
      data: record("ISO 9001:2015", "ISO", "Quality management systems — Requirements",
        [
          { type: "src", content: ISO_SOURCE },
          { type: "obp", content: ISO_OBP },
          { type: "rss", content: "https://www.iso.org/contents/data/standard/06/20/62085.detail.rss" },
        ]),
    },
  ],
  nist: [
    {
      key: "FIPS PUB 100",
      file: "data/fips-pub-100.yaml",
      data: record("FIPS PUB 100", "NIST", "Guideline for the Analysis of Local Area Network Security",
        [{ type: "doi", content: "https://doi.org/10.6028/NIST.FIPS.100-1" }]),
    },
  ],
};

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql, facetCountsSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  for (const [flavor, docs] of Object.entries(RECORDS)) {
    const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor,
        repo: `relaton/relaton-data-${flavor}`,
        final: true,
        rows: docs.map((d) => ({ key: d.key, file: d.file, data: d.data, keys: [d.key.replace(/\s+/g, "")] })),
        blobs: {},
      }),
    }));
    if (!res.ok) throw new Error(`seed ${flavor}: ${res.status} ${await res.text()}`);
    await res.text();
  }
});

interface DocBody {
  availability?: string;
  access?: { role: string; url: string; flavor: string; key: string }[];
}

async function document(key: string): Promise<DocBody> {
  const res = await SELF.fetch(`http://localhost/v3/documents/${encodeURIComponent(key)}`);
  expect(res.status).toBe(200);
  return res.json<DocBody>();
}

describe("availability classification (#322)", () => {
  it("classifies the sets the records evidence, and leaves the rest unknown", () => {
    expect(availabilityOf("ietf")).toBe("open");
    for (const free of ["etsi", "3gpp", "w3c", "eu", "iana"]) {
      expect(availabilityOf(free), free).toBe("open");
    }
    expect(availabilityOf("iso")).toBe("preview");
    expect(availabilityOf("astm")).toBe("commercial");
    expect(availabilityOf("gost")).toBe("unknown");
  });

  it("builds the unknown condition as the complement of the classified flavours", () => {
    const where = availabilityWhere("unknown");
    expect(where.sql).toContain("NOT IN");
    expect(where.bind).toContain("ietf");
    expect(where.bind).toContain("iso");
    expect(where.bind).toContain("astm");
    const open = availabilityWhere("open");
    expect(open.sql).toContain("IN");
    expect(open.bind).toContain("ietf");
    expect(open.bind).not.toContain("gost");
  });

  it("folds per-flavour facet counts into availability counts", () => {
    expect(availabilityFacet([
      { value: "ietf", n: 5 },
      { value: "iso", n: 3 },
      { value: "astm", n: 2 },
      { value: "gost", n: 1 },
    ])).toEqual([
      { value: "open", n: 5 },
      { value: "preview", n: 3 },
      { value: "commercial", n: 2 },
      { value: "unknown", n: 1 },
    ]);
  });

  it("reads the publisher link and the preview link from the record's source entries", () => {
    expect(recordLinksOf({ source: [
      { type: "doi", content: "https://doi.org/10.1/x" },
      { type: "src", content: "https://Example.org/standard/1" },
    ] })).toEqual({ publisher: "https://example.org/standard/1", preview: null });

    expect(recordLinksOf({ source: [
      { type: "src", content: "https://www.iso.org/standard/1.html" },
      { type: "obp", content: "https://www.iso.org/obp/ui/en/#!iso:std:1:en" },
      { type: "rss", content: "https://www.iso.org/rss/1.rss" },
    ] })).toEqual({
      publisher: "https://www.iso.org/standard/1.html",
      preview: "https://www.iso.org/obp/ui/en/#!iso:std:1:en",
    });
  });

  it("falls back to the DOI link and rejects non-http values", () => {
    expect(recordLinksOf({ source: [{ type: "doi", content: "https://doi.org/10.6028/NIST.FIPS.100-1" }] }).publisher)
      .toBe("https://doi.org/10.6028/NIST.FIPS.100-1");
    expect(recordLinksOf({ source: [{ type: "product_id", content: "J0411Q" }] })).toEqual({ publisher: null, preview: null });
    expect(normaliseUrl("J0411Q")).toBeNull();
    expect(normaliseUrl("ftp://example.org/x")).toBeNull();
  });

  it("names the resale realizations: BSI's resold designations, not co-publishers", () => {
    expect(isResellerRealization("ASTM D4175 - 23a", "bsi")).toBe(true);
    expect(isResellerRealization("AAMI CR500:2019", "bsi")).toBe(true);
    expect(isResellerRealization("ISO/IEC 27001:2022", "iec")).toBe(false);
    expect(isResellerRealization("RFC 8446", "ids")).toBe(false);
    expect(isResellerRealization("ASTM D4175-23A", "astm")).toBe(false);
    expect(copublisherFlavors("ISO/IEC 27001:2022")).toEqual(["iso", "iec"]);
    expect(copublisherFlavors("ASTM D4175-23A")).toEqual(["astm"]);
  });
});

describe("GET /v3/documents/{key}: availability and access (#322)", () => {
  it("answers the three fixture documents: open, commercial, unknown", async () => {
    expect((await document("RFC 8446")).availability).toBe("open");
    expect((await document("ASTM D4175-23A")).availability).toBe("commercial");
    expect((await document("FIPS PUB 100")).availability).toBe("unknown");
    expect((await document("ISO 9001:2015")).availability).toBe("preview");
  });

  it("lists the record's own normalised link and the recorded preview link", async () => {
    const rfc = await document("RFC 8446");
    expect(rfc.access).toEqual([
      { role: "publisher", url: RFC_SOURCE, flavor: "ietf", key: "RFC 8446" },
    ]);

    const iso = await document("ISO 9001:2015");
    expect(iso.access).toEqual([
      { role: "publisher", url: ISO_SOURCE, flavor: "iso", key: "ISO 9001:2015" },
      { role: "preview", url: ISO_OBP, flavor: "iso", key: "ISO 9001:2015" },
    ]);
  });

  it("adds the BSI reseller page to the ASTM document through the shared designation", async () => {
    const astm = await document("ASTM D4175-23A");
    expect(astm.access).toEqual([
      { role: "publisher", url: ASTM_SOURCE, flavor: "astm", key: "ASTM D4175-23A" },
      { role: "reseller", url: BSI_SOURCE, flavor: "bsi", key: "ASTM D4175 - 23a" },
    ]);
  });

  it("shows the primary publisher's page on the resold row too", async () => {
    const bsi = await document("ASTM D4175 - 23a");
    expect(bsi.availability).toBe("commercial");
    expect(bsi.access).toEqual([
      { role: "reseller", url: BSI_SOURCE, flavor: "bsi", key: "ASTM D4175 - 23a" },
      { role: "publisher", url: ASTM_SOURCE, flavor: "astm", key: "ASTM D4175-23A" },
    ]);
  });

  it("adds a same-key realization's page (document_realizations) as a reseller link", async () => {
    const aami = await document("AAMI CR500:2019");
    expect(aami.access).toEqual([
      { role: "publisher", url: AAMI_SOURCE, flavor: "aami", key: "AAMI CR500:2019" },
      { role: "reseller", url: AAMI_BSI_SOURCE, flavor: "bsi", key: "AAMI CR500:2019" },
    ]);
  });
});

describe("GET /v3/documents/facets: the availability facet (#322)", () => {
  it("counts the three levels and unknown over the seeded corpus", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/facets");
    expect(res.status).toBe(200);
    const body = await res.json<{ facets: Record<string, { value: string; n: number }[]> }>();
    expect(body.facets.availability).toEqual([
      { value: "commercial", n: 3 },
      { value: "open", n: 1 },
      { value: "preview", n: 1 },
      { value: "unknown", n: 1 },
    ]);
  });

  it("scopes the availability facet by flavor", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/facets?flavor=ietf");
    const body = await res.json<{ facets: Record<string, { value: string; n: number }[]> }>();
    expect(body.facets.availability).toEqual([{ value: "open", n: 1 }]);
  });
});

describe("GET /v3/search: the availability filter (#322)", () => {
  interface SearchBody { items: { key: string; flavor: string; availability?: string }[] }

  async function search(qs: string): Promise<SearchBody> {
    const res = await SELF.fetch(`http://localhost/v3/search?${qs}`);
    expect(res.status).toBe(200);
    return res.json<SearchBody>();
  }

  it("keeps only documents of the requested level in every lane", async () => {
    const open = await search(`q=TLS&availability=open`);
    expect(open.items.map((i) => i.key)).toEqual(["RFC 8446"]);
    expect(open.items[0]!.availability).toBe("open");

    const commercial = await search(`q=${encodeURIComponent("D4175")}&availability=commercial`);
    expect(commercial.items.map((i) => i.key).sort()).toEqual(["ASTM D4175 - 23a", "ASTM D4175-23A"]);

    expect((await search(`q=TLS&availability=commercial`)).items).toEqual([]);
    expect((await search(`q=TLS&availability=unknown`)).items).toEqual([]);
  });

  it("selects unknown as the flavours the classification does not name", async () => {
    const unknown = await search(`q=FIPS&availability=unknown`);
    expect(unknown.items.map((i) => i.key)).toEqual(["FIPS PUB 100"]);
    expect((await search(`q=FIPS&availability=open`)).items).toEqual([]);
  });

  it("pins an identifier hit only when it carries the requested level", async () => {
    const pinned = await search(`q=${encodeURIComponent("ISO 9001:2015")}&availability=preview`);
    expect(pinned.items.map((i) => i.key)).toEqual(["ISO 9001:2015"]);
    expect((await search(`q=${encodeURIComponent("ISO 9001:2015")}&availability=open`)).items).toEqual([]);
  });

  it("carries the availability facet over the keyword hits", async () => {
    const res = await SELF.fetch(`http://localhost/v3/search?q=TLS`);
    const body = await res.json<{ facets: Record<string, { value: string; count: number }[]> }>();
    expect(body.facets.availability).toEqual([{ value: "open", count: 1 }]);
  });
});
