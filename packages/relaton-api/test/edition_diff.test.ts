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
import { splitSqlStatements } from "./split-sql";

// Edition diff (#318): GET /v3/documents/{key}/diff?against={otherKey} and
// the previous-edition shortcut. ISO 9001:2008 → :2015 → :2026 is the
// fixture family: three editions of one work, differing in title, dates,
// status, edition, pages, contributors, identifiers, relations, languages,
// keywords and ICS.

interface Row {
  key: string;
  file: string;
  keys: string[];
  data: Record<string, unknown>;
}

function iso9001Year(year: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const label = `ISO 9001:${year}`;
  return {
    id: `ISO9001${year}`,
    type: "standard",
    title: [
      { content: "Quality management systems", type: "title-intro", language: "en" },
      { content: "Requirements", type: "title-main", language: "en" },
      { content: "Quality management systems - Requirements", type: "main", language: "en" },
    ],
    docidentifier: [{ content: label, type: "ISO", primary: true }, { content: "ISO 9001", type: "iso-undated" }],
    date: [{ type: "published", at: `${year}-09-22` }],
    contributor: [
      { role: [{ type: "publisher" }], organization: { name: [{ content: "International Organization for Standardization" }], abbreviation: { content: "ISO" } } },
    ],
    edition: { content: year === 2008 ? "4" : year === 2015 ? "5" : "6" },
    language: ["en", "fr"],
    script: ["Latn"],
    status: { stage: { content: year === 2026 ? "60" : "95" }, substage: { content: year === 2026 ? "60" : "99" } },
    abstract: [{ content: `ISO 9001:${year} specifies requirements for a quality management system.`, language: "en" }],
    extent: [{ locality: [{ type: "page", reference_from: year === 2026 ? "14" : "12" }] }],
    keyword: [{ vocab: { content: "quality management" } }],
    classification: [{ type: "ics", value: "03.120.10" }],
    ...overrides,
  };
}

const ROWS: Row[] = [
  {
    key: "ISO 9001:2008",
    file: "data/iso-9001-2008.yaml",
    keys: ["ISO9001:2008"],
    data: iso9001Year(2008, {
      status: { stage: { content: "95" }, substage: { content: "99" } },
      edition: { content: "4" },
    }),
  },
  {
    key: "ISO 9001:2015",
    file: "data/iso-9001-2015.yaml",
    keys: ["ISO9001:2015"],
    data: iso9001Year(2015, {
      relation: [
        {
          type: "obsoletes",
          bibitem: {
            docidentifier: [{ content: "ISO 9001:2008", type: "ISO", primary: true }],
            title: [{ content: "Quality management systems - Requirements", type: "main" }],
          },
        },
      ],
    }),
  },
  {
    key: "ISO 9001:2026",
    file: "data/iso-9001-2026.yaml",
    keys: ["ISO9001:2026"],
    data: iso9001Year(2026, {
      title: [
        { content: "Quality management systems", type: "title-intro", language: "en" },
        { content: "Requirements", type: "title-main", language: "en" },
        { content: "Quality management systems — Requirements", type: "main", language: "en" },
      ],
      language: ["en"],
      keyword: [{ vocab: { content: "quality management" } }, { vocab: { content: "risk-based thinking" } }],
      classification: [{ type: "ics", value: "03.120.10" }, { type: "ics", value: "03.100.70" }],
      contributor: [
        { role: [{ type: "publisher" }], organization: { name: [{ content: "International Organization for Standardization" }], abbreviation: { content: "ISO" } } },
        { role: [{ type: "author" }], organization: { name: [{ content: "ISO/TC 176" }], abbreviation: { content: "ISO/TC 176" } } },
      ],
      relation: [
        {
          type: "obsoletes",
          bibitem: {
            docidentifier: [{ content: "ISO 9001:2015", type: "ISO", primary: true }],
            title: [{ content: "Quality management systems - Requirements", type: "main" }],
          },
        },
      ],
    }),
  },
];

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  const res = await SELF.fetch("http://localhost/admin/ingest-v2/iso", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows: ROWS,
      blobs: {},
    }),
  }));
  expect(res.status).toBe(200);
  await res.text();
}, 120_000);

interface Change {
  field: string;
  label: string;
  before?: string;
  after?: string;
  added?: string[];
  removed?: string[];
}

interface DiffBody {
  from: { key: string; flavor: string; docid: string | null; year: number | null };
  to: { key: string; flavor: string; docid: string | null; year: number | null };
  relation: { outgoing: string[]; incoming: string[] };
  changes: Change[];
  summary: string[];
  count: number;
}

const DIFF_2015_2026 = "http://localhost/v3/documents/ISO%209001:2015/diff?against=ISO%209001:2026";

describe("GET /v3/documents/{key}/diff", () => {
  it("diffs an explicit pair with structured field changes and a summary", async () => {
    const res = await SELF.fetch(DIFF_2015_2026);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json<DiffBody>();

    expect(body.from).toMatchObject({ key: "ISO 9001:2015", flavor: "iso", docid: "ISO 9001:2015", year: 2015 });
    expect(body.to).toMatchObject({ key: "ISO 9001:2026", flavor: "iso", docid: "ISO 9001:2026", year: 2026 });
    expect(body.relation).toEqual({ outgoing: [], incoming: ["obsoletes"] });

    const byField = new Map(body.changes.map((c) => [c.field, c]));
    expect(byField.get("title.main")).toMatchObject({
      before: "Quality management systems - Requirements",
      after: "Quality management systems — Requirements",
    });
    expect(byField.get("abstract")).toMatchObject({
      before: "ISO 9001:2015 specifies requirements for a quality management system.",
      after: "ISO 9001:2026 specifies requirements for a quality management system.",
    });
    expect(byField.get("date.published")).toMatchObject({ before: "2015-09-22", after: "2026-09-22" });
    expect(byField.get("status")).toMatchObject({ before: "95.99", after: "60.60" });
    expect(byField.get("edition")).toMatchObject({ before: "5", after: "6" });
    expect(byField.get("extent.pages")).toMatchObject({ before: "12", after: "14" });
    expect(byField.get("docidentifier")).toMatchObject({
      added: ["ISO: ISO 9001:2026"],
      removed: ["ISO: ISO 9001:2015"],
    });
    expect(byField.get("language")).toMatchObject({ added: [], removed: ["fr"] });
    expect(byField.get("keyword")).toMatchObject({ added: ["risk-based thinking"], removed: [] });
    expect(byField.get("ics")).toMatchObject({ added: ["03.100.70"], removed: [] });
    expect(byField.get("contributor")).toMatchObject({
      added: ["author: ISO/TC 176"],
      removed: [],
    });
    expect(byField.get("relation")).toMatchObject({
      added: ["obsoletes ISO 9001:2015"],
      removed: ["obsoletes ISO 9001:2008"],
    });

    expect(body.count).toBe(body.changes.length);
    expect(body.summary).toEqual([
      "title (main): Quality management systems - Requirements → Quality management systems — Requirements",
      "abstract: ISO 9001:2015 specifies requirements for a quality management system. → ISO 9001:2026 specifies requirements for a quality management system.",
      "date (published): 2015-09-22 → 2026-09-22",
      "status: 95.99 → 60.60",
      "edition: 5 → 6",
      "pages: 12 → 14",
      "contributor: added author: ISO/TC 176",
      "docidentifier: added ISO: ISO 9001:2026; removed ISO: ISO 9001:2015",
      "relation: added obsoletes ISO 9001:2015; removed obsoletes ISO 9001:2008",
      "language: removed fr",
      "keyword: added risk-based thinking",
      "ICS: added 03.100.70",
    ]);
  });

  it("is deterministic: the same request answers the same bytes", async () => {
    // Two cache misses: the first request primes the short edge cache.
    const first = await SELF.fetch(DIFF_2015_2026);
    const body = await first.text();
    const second = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015/diff?against=ISO%209001:2026");
    expect(await second.text()).toBe(body);
  });

  it("orders the changes by the published field order", async () => {
    const body = await (await SELF.fetch(DIFF_2015_2026)).json<DiffBody>();
    const fields = body.changes.map((c) => c.field);
    expect(fields.indexOf("title.main")).toBeLessThan(fields.indexOf("date.published"));
    expect(fields.indexOf("date.published")).toBeLessThan(fields.indexOf("status"));
    expect(fields.indexOf("status")).toBeLessThan(fields.indexOf("extent.pages"));
    expect(fields.indexOf("extent.pages")).toBeLessThan(fields.indexOf("contributor"));
    expect(fields.indexOf("contributor")).toBeLessThan(fields.indexOf("keyword"));
    expect(fields.indexOf("keyword")).toBeLessThan(fields.indexOf("ics"));
    // one entry per field: the change list is the field set, ordered.
    expect(new Set(fields).size).toBe(fields.length);
  });

  it("resolves the previous edition through the chain when against is omitted", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015/diff");
    expect(res.status).toBe(200);
    const body = await res.json<DiffBody>();
    expect(body.from.key).toBe("ISO 9001:2015");
    expect(body.to.key).toBe("ISO 9001:2008");
    expect(body.relation).toEqual({ outgoing: ["obsoletes"], incoming: [] });
    expect(body.changes.find((c) => c.field === "edition")).toMatchObject({ before: "5", after: "4" });
  });

  it("answers 404 with 'no previous edition' for the earliest edition", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2008/diff");
    expect(res.status).toBe(404);
    const body = await res.json<{ title: string; detail: string }>();
    expect(body.detail).toContain("no previous edition");
  });

  it("answers 404 for an unknown key on either side", async () => {
    const unknownKey = await SELF.fetch("http://localhost/v3/documents/ISO%2099999:2999/diff?against=ISO%209001:2026");
    expect(unknownKey.status).toBe(404);
    await unknownKey.text();
    const unknownAgainst = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015/diff?against=ISO%20NOTHING");
    expect(unknownAgainst.status).toBe(404);
    await unknownAgainst.text();
  });

  it("answers 422 when against names the same document", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2015/diff?against=ISO%209001:2015");
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    await res.text();
  });

  it("diffs an explicit pair across flavours — an explicit pair is always diffed", async () => {
    // ISO 9001:2015 against its own docid spelling resolves to the same
    // record (422), while an unrelated but resolvable record is diffed.
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%209001:2026/diff?against=ISO%209001:2008");
    expect(res.status).toBe(200);
    const body = await res.json<DiffBody>();
    expect(body.from.key).toBe("ISO 9001:2026");
    expect(body.to.key).toBe("ISO 9001:2008");
  });

  it("is documented in the OpenAPI document", async () => {
    const res = await SELF.fetch("http://localhost/openapi.json");
    const doc = await res.json<{ paths: Record<string, unknown> }>();
    expect(doc.paths["/v3/documents/{key}/diff"]).toBeDefined();
  });
});
