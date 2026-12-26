import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { collectionFuzzyQuery, collectionLikeScanQuery, collectionTextQuery } from "../src/lib/collection_search";

const DOC = (docid: string, type: string, year: string, title: string, language = "en") => ({
  doctype: "standard",
  docidentifier: [{ content: docid, type, primary: true }],
  title: [{ content: title, type: "main", language: [language] }],
  date: [{ type: "published", at: `${year}-01-01` }],
});

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function ingest(flavor: string, rows: unknown[]) {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ flavor, repo: `relaton/relaton-data-${flavor}`, final: true, relatonVersion: "3.0.4", rows, blobs: {} }),
  }));
  expect(res.status).toBe(200);
  await res.text();
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, dropV1Sql, trigramSql, realizationsSql, storeProtocolSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  await ingest("iso", [
    { key: "ISO 19115-1:2014", file: "data/iso-19115-1-2014.yaml", data: DOC("ISO 19115-1:2014", "ISO", "2014", "Metadata"), keys: ["ISO19115-1:2014"] },
    { key: "ISO 19115-1:2018", file: "data/iso-19115-1-2018.yaml", data: DOC("ISO 19115-1:2018", "ISO", "2018", "Metadata"), keys: ["ISO19115-1:2018"] },
    { key: "ISO 9001:2015", file: "data/iso-9001-2015.yaml", data: DOC("ISO 9001:2015", "ISO", "2015", "Quality management systems"), keys: ["ISO9001:2015"] },
  ]);
  await ingest("gost", [
    { key: "ГОСТ Р 1.0-2012", file: "data/gost-r-1-0-2012.yaml", data: DOC("ГОСТ Р 1.0-2012", "GOST", "2012", "Стандартизация в Российской Федерации", "ru"), keys: ["ГОСТР1.0-2012"] },
  ]);
});

type Page = { items: { key: string }[]; fuzzy_hits: { key: string }[]; next_cursor: string | null };

async function collection(query: string): Promise<Page> {
  const res = await SELF.fetch(`http://localhost/v3/documents?${query}`);
  expect(res.status).toBe(200);
  return res.json<Page>();
}

describe("GET /v3/documents?q= through the trigram index", () => {
  it("finds a Cyrillic identifier", async () => {
    const body = await collection(`q=${encodeURIComponent("ГОСТ")}&limit=1`);
    expect(body.items.map((i) => i.key)).toEqual(["ГОСТ Р 1.0-2012"]);
  });

  it("folds the letter case of a Cyrillic query", async () => {
    const body = await collection(`q=${encodeURIComponent("стандартизация")}`);
    expect(body.items.map((i) => i.key)).toEqual(["ГОСТ Р 1.0-2012"]);
  });

  it("matches a substring of the primary identifier", async () => {
    const body = await collection("q=19115");
    expect(body.items.map((i) => i.key)).toEqual(["ISO 19115-1:2014", "ISO 19115-1:2018"]);
  });

  it("matches a substring of the main title, in another letter case", async () => {
    const body = await collection("q=quality%20MANAGEMENT");
    expect(body.items.map((i) => i.key)).toEqual(["ISO 9001:2015"]);
  });

  it("combines q with the flavor filter", async () => {
    const body = await collection("q=201&flavor=gost");
    expect(body.items.map((i) => i.key)).toEqual(["ГОСТ Р 1.0-2012"]);
  });

  it("combines q with the year filter", async () => {
    const body = await collection("q=19115&year=2018");
    expect(body.items.map((i) => i.key)).toEqual(["ISO 19115-1:2018"]);
  });

  it("pages a q result in key order with the cursor", async () => {
    const first = await collection("q=19115&limit=1");
    expect(first.items.map((i) => i.key)).toEqual(["ISO 19115-1:2014"]);
    expect(first.next_cursor).toBeTruthy();
    const second = await collection(`q=19115&limit=1&cursor=${first.next_cursor}`);
    expect(second.items.map((i) => i.key)).toEqual(["ISO 19115-1:2018"]);
    expect(second.next_cursor).toBeNull();
  });

  it("serves a query shorter than a trigram", async () => {
    const body = await collection(`q=${encodeURIComponent("Р")}`);
    expect(body.items.map((i) => i.key)).toEqual(["ГОСТ Р 1.0-2012"]);
  });

  it("keeps a normalized-token-only match in the fuzzy lane", async () => {
    const body = await collection("q=O19115&limit=5");
    expect(body.items).toEqual([]);
    expect(body.fuzzy_hits.map((h) => h.key)).toContain("ISO 19115-1:2014");
  });

  it("scopes the fuzzy lane to the caller's filters (relaton-api-js#295)", async () => {
    // The lane used to rank every match of the phrase corpus-wide: a query
    // scoped to gost answered with ISO hits from the other flavor.
    const scoped = await collection("q=O19115&flavor=gost");
    expect(scoped.items).toEqual([]);
    expect(scoped.fuzzy_hits).toEqual([]);
    const own = await collection("q=O19115&flavor=iso");
    expect(own.fuzzy_hits.map((h) => h.key)).toContain("ISO 19115-1:2014");
  });

  it("answers a q with a control character", async () => {
    const body = await collection("q=19115%00");
    expect(body.items.map((i) => i.key)).toEqual(["ISO 19115-1:2014", "ISO 19115-1:2018"]);
  });

  it("treats FTS syntax in q as text", async () => {
    const body = await collection(`q=${encodeURIComponent('ISO 9001:2015" OR "x')}`);
    expect(body.items).toEqual([]);
  });
});

describe("GET /v3/documents/facets?q=", () => {
  it("counts only the documents that match a Cyrillic q", async () => {
    const res = await SELF.fetch(`http://localhost/v3/documents/facets?q=${encodeURIComponent("ГОСТ")}`);
    expect(res.status).toBe(200);
    const body = await res.json<{ facets: { flavor: { value: string; n: number }[] } }>();
    expect(body.facets.flavor).toEqual([{ value: "gost", n: 1 }]);
  });
});

describe("collectionLikeScanQuery", () => {
  type ScanRow = { key: string };
  const runScan = async (q: string, opts: { cursor?: string | null; limit?: number } = {}) => {
    const query = collectionLikeScanQuery({ q, cursor: opts.cursor ?? null, limit: opts.limit ?? 10 }, 4000);
    const { results } = await env.DB.prepare(query.sql).bind(...query.binds).all<ScanRow>();
    return (results ?? []).map((r) => r.key);
  };

  beforeAll(async () => {
    const doc = (key: string, title: string) => ({ key, file: `data/${key.toLowerCase().replace(/\s+/g, "-")}.yaml`, data: DOC(key, "XSF", "2020", title), keys: [key] });
    await ingest("xsf", [
      doc("XSF W0001", "Widget coverage 100% done"),
      doc("XSF W0002", "Widget under_score"),
      doc("XSF W0003", "Widget underXscore"),
      doc("XSF W0004", "Widget path a\\b"),
      doc("XSF W0005", "Widget score 100X done"),
    ]);
  });

  it("walks the key index and treats LIKE metacharacters literally", async () => {
    expect(await runScan("Widget")).toEqual(["XSF W0001", "XSF W0002", "XSF W0003", "XSF W0004", "XSF W0005"]);
    expect(await runScan("100%")).toEqual(["XSF W0001"]);
    expect(await runScan("under_score")).toEqual(["XSF W0002"]);
    expect(await runScan("a\\b")).toEqual(["XSF W0004"]);
  });

  it("starts after the cursor and asks for limit+1 rows", async () => {
    expect(await runScan("Widget", { cursor: "XSF W0002", limit: 2 })).toEqual(["XSF W0003", "XSF W0004", "XSF W0005"]);
  });

  it("reads the key index without a temp B-tree sort", async () => {
    const query = collectionLikeScanQuery({ q: "Widget", cursor: null, limit: 5 }, 4000);
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.binds)
      .all<{ detail: string }>();
    const plan = (results ?? []).map((r) => r.detail).join("\n");
    expect(plan).toMatch(/documents_search/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });
});

describe("GET /v3/documents?q= dense page through the bounded scan", () => {
  beforeAll(async () => {
    const rows = Array.from({ length: 30 }, (_, i) => {
      const key = `XSF B${String(i + 1).padStart(4, "0")}`;
      return { key, file: `data/xsf-b${String(i + 1).padStart(4, "0")}.yaml`, data: DOC(key, "XSF", "2020", `Boundedscan item ${i + 1}`), keys: [key] };
    });
    await ingest("xsf", rows);
  });

  it("pages a dense query in key order with a cursor", async () => {
    const first = await collection("q=Boundedscan&limit=10");
    expect(first.items.map((i) => i.key)).toEqual(Array.from({ length: 10 }, (_, i) => `XSF B${String(i + 1).padStart(4, "0")}`));
    expect(first.next_cursor).toBeTruthy();

    const second = await collection(`q=Boundedscan&limit=10&cursor=${first.next_cursor}`);
    expect(second.items.map((i) => i.key)).toEqual(Array.from({ length: 10 }, (_, i) => `XSF B${String(i + 11).padStart(4, "0")}`));
    expect(second.next_cursor).toBeTruthy();

    const third = await collection(`q=Boundedscan&limit=10&cursor=${second.next_cursor}`);
    expect(third.items.map((i) => i.key)).toEqual(Array.from({ length: 10 }, (_, i) => `XSF B${String(i + 21).padStart(4, "0")}`));
    expect(third.next_cursor).toBeNull();
  });
});

describe("GET /v3/documents?q= rowid fetch across chunks", () => {
  const keys = Array.from({ length: 100 }, (_, i) => `XSF C${String(i + 1).padStart(4, "0")}`);
  beforeAll(async () => {
    const rows = keys.map((key, i) => ({ key, file: `data/xsf-c${String(i + 1).padStart(4, "0")}.yaml`, data: DOC(key, "XSF", "2020", `Chunkprobe item ${i + 1}`), keys: [key] }));
    await ingest("xsf", rows);
  });

  it("fetches more than one chunk of probe rowids in key order", async () => {
    const body = await collection("q=Chunkprobe&limit=100");
    expect(body.items.map((i) => i.key)).toEqual(keys);
    expect(body.next_cursor).toBeNull();
  });

  it("applies the flavor filter inside every chunk", async () => {
    const body = await collection("q=Chunkprobe&limit=100&flavor=xsf");
    expect(body.items.map((i) => i.key)).toEqual(keys);
  });
});

describe("collectionTextQuery", () => {
  it("reads the trigram index and scans no projection table", async () => {
    const query = collectionTextQuery({ q: "ГОСТ", cursor: null, limit: 1 });
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.binds)
      .all<{ detail: string }>();
    const plan = (results ?? []).map((r) => r.detail).join("\n");
    expect(plan).toMatch(/documents_search_trigram VIRTUAL TABLE INDEX/);
    expect(plan).not.toMatch(/\b(titles|identifiers|documents_v2)\b/);
    expect(plan).not.toMatch(/SCAN (s|documents_search)\b(?! USING)/);
    expect(plan).toMatch(/SCAN s USING INDEX sqlite_autoindex_documents_search_1/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });
});

describe("collectionFuzzyQuery", () => {
  it("is an unordered, unfiltered scan of the trigram index", async () => {
    // ORDER BY rank makes FTS5 score every match before the limit: 769 ms of
    // D1 CPU for a common term where the unordered scan answers in 13 ms.
    // A SQL flavor filter makes the planner drive the trigram matches and
    // read the whole match set instead - the caller scopes the rows
    // (relaton-api-js#295).
    const query = collectionFuzzyQuery("management", 50);
    expect(query.sql).not.toMatch(/ORDER BY/);
    expect(query.sql).not.toMatch(/flavor =/);
    expect(query.sql).toMatch(/s\.year, s\.doctype, s\.status/);
    expect(query.binds).toEqual(['"management"', 50]);
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.binds)
      .all<{ detail: string }>();
    const plan = (results ?? []).map((r) => r.detail).join("\n");
    expect(plan).toMatch(/VIRTUAL TABLE INDEX/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });
});
