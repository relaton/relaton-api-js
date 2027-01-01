import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import {
  canFuzzyLaneAddRecords,
  collectionFilteredScanQuery,
  collectionFuzzyQuery,
  collectionMatchQuery,
  collectionRowidFetchQuery,
  collectionScanQuery,
  collectionTextQuery,
  ftsPhrase,
  textMatchOf,
} from "../src/lib/collection_search";
import { RARE_TRIGRAM_COUNT, rarestTrigrams } from "../src/lib/rare_trigrams";
import { COMMON_TRIGRAMS } from "../src/lib/common_trigrams";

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
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, latencySql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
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

describe("collectionScanQuery", () => {
  type ScanRow = { key: string };
  const runScan = async (q: string, opts: { cursor?: string | null; limit?: number } = {}) => {
    const query = collectionScanQuery({ q, cursor: opts.cursor ?? null, limit: opts.limit ?? 10 }, 4000);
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
    const query = collectionScanQuery({ q: "Widget", cursor: null, limit: 5 }, 4000);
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

describe("rarestTrigrams", () => {
  it("lists each common trigram once, in lower case", () => {
    const trigrams = COMMON_TRIGRAMS.match(/[\s\S]{3}/g) ?? [];
    expect(COMMON_TRIGRAMS.length % 3).toBe(0);
    expect(new Set(trigrams).size).toBe(trigrams.length);
    expect(COMMON_TRIGRAMS).toBe(COMMON_TRIGRAMS.toLowerCase());
  });

  it("prefers trigrams that are not common", () => {
    const trigrams = rarestTrigrams("Information zqxjkw");
    expect(trigrams).toHaveLength(RARE_TRIGRAM_COUNT);
    expect(trigrams).toEqual(expect.arrayContaining(["zqx", "xjk"]));
  });

  it("takes no neighbors, so that one word does not give all the trigrams", () => {
    const text = "characteristics of circuits";
    const starts = rarestTrigrams(text).map((trigram) => text.indexOf(trigram)).sort((a, b) => a - b);
    expect(starts).toHaveLength(RARE_TRIGRAM_COUNT);
    for (const [index, start] of starts.entries()) {
      if (index > 0) expect(start - starts[index - 1]!).toBeGreaterThan(1);
    }
    expect(starts[0]).toBeLessThan(text.indexOf(" of"));
  });

  it("gives each trigram once, and fewer of them for a short text", () => {
    expect(rarestTrigrams("aaaaaaaaaaaa")).toEqual(["aaa"]);
    expect(rarestTrigrams("ab")).toEqual([]);
    expect(rarestTrigrams("zqxjkwvyq").length).toBeLessThanOrEqual(4);
  });
});

describe("textMatchOf", () => {
  it("searches a short query as a phrase and needs no text test", () => {
    expect(textMatchOf("ISO 9001")).toEqual({ expression: '{docid title}: "ISO 9001"', verifiedText: null });
  });

  it("searches a long ASCII query by its rarest trigrams and tests the text", () => {
    const match = textMatchOf("Quality Management");
    expect(match.verifiedText).toBe("quality management");
    expect(match.expression.split(" AND ")).toHaveLength(RARE_TRIGRAM_COUNT);
  });

  it("keeps the phrase for a query that is not ASCII", () => {
    expect(textMatchOf("Стандартизация в Российской").verifiedText).toBeNull();
  });
});

describe("GET /v3/documents?q= by the rarest trigrams", () => {
  const LONG_TITLE = "Information technology - Security techniques - Information security management systems - Overview";

  beforeAll(async () => {
    const doc = (key: string, title: string) => ({ key, file: `data/${key.toLowerCase().replace(/\s+/g, "-")}.yaml`, data: DOC(key, "XSF", "2021", title), keys: [key] });
    await ingest("xsf", [
      doc("XSF R0001", LONG_TITLE),
      doc("XSF R0002", "Glacier monitoring of volcanic plumes"),
      doc("XSF R0003", "Volcanic plumes and the monitoring of a glacier"),
      doc("XSF R0004", 'A "quoted glacier" term with 100% of_all a\\b'),
    ]);
  });

  it("does not answer with a record that has only the trigrams in another order", async () => {
    const body = await collection(`q=${encodeURIComponent("glacier monitoring of volcanic")}`);
    expect(body.items.map((item) => item.key)).toEqual(["XSF R0002"]);
  });

  it("finds a substring that starts and ends inside words, in another letter case", async () => {
    const body = await collection(`q=${encodeURIComponent("LACIER MONITORING OF VOLC")}`);
    expect(body.items.map((item) => item.key)).toEqual(["XSF R0002"]);
  });

  it("treats quotes, percent signs, underscores and backslashes as text", async () => {
    for (const text of ['"quoted glacier" term', "with 100% of_all", "of_all a\\b"]) {
      expect((await collection(`q=${encodeURIComponent(text)}`)).items.map((item) => item.key)).toEqual(["XSF R0004"]);
    }
    expect((await collection(`q=${encodeURIComponent("with 100X of_all")}`)).items).toEqual([]);
  });

  it("answers a query longer than the D1 limit of a LIKE pattern", async () => {
    const body = await collection(`q=${encodeURIComponent(LONG_TITLE)}`);
    expect(body.items.map((item) => item.key)).toEqual(["XSF R0001"]);
    for (const query of [
      collectionScanQuery({ q: LONG_TITLE, cursor: null, limit: 5 }, 4000),
      collectionRowidFetchQuery([1, 2], { q: LONG_TITLE, cursor: null, limit: 5 }),
      collectionTextQuery({ q: LONG_TITLE, cursor: null, limit: 5 }),
    ]) expect(query.sql).not.toMatch(/LIKE/);
  });

  it("gives the same records as the full phrase for every part of the titles", async () => {
    const { results } = await env.DB.prepare("SELECT key, title FROM documents_search WHERE key LIKE 'XSF R%'").all<{ key: string; title: string }>();
    const parts = results.flatMap(({ title }) => [[0, 12], [3, 20], [7, 30], [10, 19]].map(([start, end]) => title.slice(start, end)));
    for (const part of parts) {
      const phrase = await env.DB.prepare(
        `SELECT s.key FROM documents_search_trigram t JOIN documents_search s ON s.rowid = t.rowid
         WHERE documents_search_trigram MATCH ?1 ORDER BY s.key`,
      ).bind(`{docid title}: ${ftsPhrase(part)}`).all<{ key: string }>();
      const query = collectionTextQuery({ q: part, cursor: null, limit: 50 });
      const walk = await env.DB.prepare(query.sql).bind(...query.binds).all<{ key: string }>();
      expect(walk.results.map((row) => row.key), part).toEqual(phrase.results.map((row) => row.key));
      const body = await collection(`q=${encodeURIComponent(part)}&limit=50`);
      expect(body.items.map((item) => item.key), part).toEqual(phrase.results.map((row) => row.key));
    }
  });

  it("walks the keys of the flavor only", async () => {
    const query = collectionTextQuery({ q: "glacier monitoring", cursor: null, limit: 5, flavor: "xsf" });
    expect(query.sql).not.toMatch(/INDEXED BY/);
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...query.binds).all<{ detail: string }>();
    const plan = results.map((row) => row.detail).join("\n");
    expect(plan).toMatch(/SEARCH s USING INDEX idx_ds_flavor_key \(flavor=\?\)/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });
});

describe("GET /v3/documents?q= with more candidates than the fetch limit", () => {
  const CANDIDATES = 2100;

  beforeAll(async () => {
    const numbers = `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ${CANDIDATES})`;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO documents_v2 (key, flavor, file, data, indexed_at)
        ${numbers} SELECT printf('XSG %05d', n), 'xsg', 'data/' || n, '{}', '2026-01-01' FROM numbers`),
      env.DB.prepare(`INSERT INTO documents_search (key, flavor, file, docid, title, norm, undated_norm, allparts_norm)
        ${numbers} SELECT printf('XSG %05d', n), 'xsg', 'data/' || n, printf('XSG %05d', n),
          CASE WHEN n % 1000 = 0 THEN 'walrus habitat survey' ELSE 'survey: habitat, walrus habitat; walrus habi, tat survey' END,
          'N' || n, 'N' || n, 'N' || n FROM numbers`),
    ]);
  });

  it("walks the key index and keeps only the true matches", async () => {
    const q = encodeURIComponent("walrus habitat survey");
    const expected = ["XSG 01000", "XSG 02000"];
    for (const query of [`q=${q}`, `q=${q}&flavor=xsg`]) {
      expect((await collection(query)).items.map((item) => item.key)).toEqual(expected);
    }
  });

  it("does not read the other records of the flavor", async () => {
    const res = await SELF.fetch(`http://localhost/v3/documents?q=${encodeURIComponent("XSG 0100")}&flavor=xsg&limit=5`);
    const rowsRead = Number(/rows_read=(\d+)/.exec(res.headers.get("Server-Timing") ?? "")?.[1]);
    expect((await res.json<Page>()).items.map((item) => item.key)).toEqual(
      ["XSG 01000", "XSG 01001", "XSG 01002", "XSG 01003", "XSG 01004"],
    );
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsRead).toBeLessThan(200);
  });
});

describe("GET /v3/documents?q= with a term sparse in a flavor slice (relaton-api-js#295)", () => {
  // More rows than the filtered scan window (8,000): the true matches sit
  // beyond it, so the bounded flavor walk returns an empty page, the window
  // check sees the slice continues, and the match set answers (or, without
  // a flavor, the match set answers directly).
  const ROWS = 8500;

  beforeAll(async () => {
    const numbers = `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ${ROWS})`;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO documents_v2 (key, flavor, file, data, indexed_at)
        ${numbers} SELECT printf('XFT %05d', n), 'xft', 'data/' || n, '{}', '2026-01-01' FROM numbers`),
      env.DB.prepare(`INSERT INTO documents_search (key, flavor, file, docid, title, year, norm, undated_norm, allparts_norm)
        ${numbers} SELECT printf('XFT %05d', n), 'xft', 'data/' || n, printf('XFT %05d', n),
          CASE WHEN n IN (8100, 8300) THEN 'Narwhal tusk census' ELSE 'Tusk narwhal census' END,
          2021, 'N' || n, 'N' || n, 'N' || n FROM numbers`),
    ]);
  });

  it("finds the matches beyond the flavor window", async () => {
    const q = encodeURIComponent("narwhal tusk census");
    const expected = ["XFT 08100", "XFT 08300"];
    for (const query of [`q=${q}&flavor=xft`, `q=${q}&year=2021`, `q=${q}&flavor=xft&year=2021`]) {
      expect((await collection(query)).items.map((item) => item.key), query).toEqual(expected);
    }
  });

  it("pages the match-driven answer in key order with the cursor", async () => {
    const q = encodeURIComponent("narwhal tusk census");
    const first = await collection(`q=${q}&flavor=xft&limit=1`);
    expect(first.items.map((i) => i.key)).toEqual(["XFT 08100"]);
    expect(first.next_cursor).toBeTruthy();
    const second = await collection(`q=${q}&flavor=xft&limit=1&cursor=${first.next_cursor}`);
    expect(second.items.map((i) => i.key)).toEqual(["XFT 08300"]);
    expect(second.next_cursor).toBeNull();
  });

  it("fills the page of a common term by walking the key order with instr, not the trigram match set", async () => {
    // "narwhal" matches all 8,500 rows in the trigram index: the walk tests
    // the substring in key order and stops at the page (relaton-api-js#359).
    const flavorWalk = collectionFilteredScanQuery({ q: "narwhal", cursor: null, limit: 3, flavor: "xft" }, 8000);
    expect(flavorWalk.sql).toContain("instr(lower(s.title)");
    expect(flavorWalk.sql).not.toContain("documents_search_trigram");
    const byFlavor = await collection("q=narwhal&flavor=xft&limit=3");
    expect(byFlavor.items.map((i) => i.key)).toEqual(["XFT 00001", "XFT 00002", "XFT 00003"]);

    // A filter without a flavor walks the whole key order bounded too.
    const yearWalk = collectionFilteredScanQuery({ q: "narwhal", cursor: null, limit: 3, year: 2021 }, 8000);
    expect(yearWalk.sql).toContain("instr(lower(s.title)");
    expect(yearWalk.sql).not.toContain("documents_search_trigram");
    const byYear = await collection("q=narwhal&year=2021&limit=3");
    expect(byYear.items.map((i) => i.key)).toEqual(["XFT 00001", "XFT 00002", "XFT 00003"]);
  });
});

describe("collectionRowidFetchQuery", () => {
  const ROWIDS = Array.from({ length: 80 }, (_, index) => index + 1);
  const FILTERS = { cursor: "A", flavor: "xsg", year: 2021, doctype: "standard", status: "published" };

  async function planOf(filters: Partial<typeof FILTERS>): Promise<string> {
    const query = collectionRowidFetchQuery(ROWIDS, { q: "walrus habitat survey", cursor: null, limit: 5, ...filters });
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...query.binds).all<{ detail: string }>();
    return results.map((row) => row.detail).join("\n");
  }

  it("finds the rows by rowid, with each filter and with all of them", async () => {
    const singleFilters = Object.entries(FILTERS).map(([name, value]) => ({ [name]: value }));
    for (const filters of [{}, ...singleFilters, FILTERS]) {
      expect(await planOf(filters), JSON.stringify(filters)).toMatch(/SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/);
    }
  });
});

describe("canFuzzyLaneAddRecords", () => {
  it("is false on the first page of a query with a space: the norm column has no spaces", () => {
    expect(canFuzzyLaneAddRecords("quality management", null)).toBe(false);
  });

  it("is true for a query without a space, and after a cursor", () => {
    expect(canFuzzyLaneAddRecords("O19115", null)).toBe(true);
    expect(canFuzzyLaneAddRecords("quality management", "ISO 1")).toBe(true);
  });

  it("is false for a query shorter than a trigram", () => {
    expect(canFuzzyLaneAddRecords("O1", null)).toBe(false);
  });

  it("removes the trigram phase from an answer that it cannot change", async () => {
    const res = await SELF.fetch(`http://localhost/v3/documents?q=${encodeURIComponent("no such words")}`);
    expect(res.headers.get("Server-Timing")).not.toMatch(/trigram/);
    expect(await res.json<Page>()).toEqual({ items: [], fuzzy_hits: [], next_cursor: null });
  });
});

// The titles in other languages (relaton-api-js#369): other_titles rides the
// keyword index (migration 0027), so a word query finds a document by its
// French title too — in /v3/documents?q=, /v3/search and the facets — and the
// result shows the title that matched.
describe("searching the titles in other languages", () => {
  type Hit = { key: string; title?: string | null; flavor?: string; lanes?: Record<string, number | string>; highlight?: string };
  type PageHits = { items: Hit[]; fuzzy_hits: Hit[]; next_cursor: string | null };
  const FR_TITLE = "Représentation normalisée de la localisation géographique par coordonnées";

  beforeAll(async () => {
    await ingest("iso", [
      {
        key: "ISO 6709:2022",
        file: "data/iso-6709-2022.yaml",
        data: {
          doctype: "standard",
          docidentifier: [{ content: "ISO 6709:2022", type: "ISO", primary: true }],
          title: [
            { content: "Standard representation of geographic point location by coordinates", type: "main", language: ["en"] },
            { content: FR_TITLE, type: "main", language: ["fr"] },
          ],
          date: [{ type: "published", at: "2022-01-01" }],
        },
        keys: ["ISO6709:2022"],
      },
      {
        key: "ISO 6709:2008",
        file: "data/iso-6709-2008.yaml",
        data: {
          doctype: "standard",
          docidentifier: [{ content: "ISO 6709:2008", type: "ISO", primary: true }],
          title: [{ content: "Representation of geographic point location by coordinates", type: "main", language: ["en"] }],
          date: [{ type: "published", at: "2008-01-01" }],
        },
        keys: ["ISO6709:2008"],
      },
    ]);
    // A document that only its other-language title answers the probe below,
    // among 30 whose shown title holds the word (the bounded scan fills its
    // page with those; the other-language hit sorts first and is merged in).
    await ingest("xsf", [
      {
        key: "XSF D0000",
        file: "data/xsf-d0000.yaml",
        data: {
          doctype: "standard",
          docidentifier: [{ content: "XSF D0000", type: "XSF", primary: true }],
          title: [
            { content: "Unrelated title", type: "main", language: ["en"] },
            { content: "Une notice mergeprobe sans rapport", type: "main", language: ["fr"] },
          ],
          date: [{ type: "published", at: "2020-01-01" }],
        },
        keys: ["XSFD0000"],
      },
      ...Array.from({ length: 30 }, (_, i) => {
        const key = `XSF D${String(i + 1).padStart(4, "0")}`;
        return {
          key,
          file: `data/xsf-d${String(i + 1).padStart(4, "0")}.yaml`,
          data: DOC(key, "XSF", "2020", `Mergeprobe item ${i + 1}`),
          keys: [key.replace(/\s+/g, "")],
        };
      }),
    ]);
  });

  it("finds a document by its French title in /v3/documents?q= and shows the matched title", async () => {
    const res = await SELF.fetch(`http://localhost/v3/documents?q=${encodeURIComponent("géographique")}`);
    expect(res.status).toBe(200);
    const body = await res.json<PageHits>();
    expect(body.items.map((i) => i.key)).toEqual(["ISO 6709:2022"]);
    expect(body.items[0]!.title).toBe("Standard representation of geographic point location by coordinates");
    expect(body.items[0]!.highlight).toContain("<mark>géographique</mark>");
    expect(body.items[0]!.highlight).toContain("Représentation normalisée");
  });

  it("folds the letter case and the accents of the other-language query", async () => {
    const body = await (await SELF.fetch(`http://localhost/v3/documents?q=GEOGRAPHIQUE`)).json<PageHits>();
    expect(body.items.map((i) => i.key)).toEqual(["ISO 6709:2022"]);
  });

  it("serves a query shorter than a trigram against an other-language title", async () => {
    const body = await (await SELF.fetch(`http://localhost/v3/documents?q=${encodeURIComponent("é")}`)).json<PageHits>();
    expect(body.items.map((i) => i.key)).toContain("ISO 6709:2022");
  });

  it("merges the other-language hits into a full page of the bounded scan, in key order", async () => {
    // The trigram scan fills its page with the shown-title matches
    // (XSFD0001..); the other-language lane's hit (XSFD0000) sorts first and
    // is merged in.
    const body = await (await SELF.fetch(`http://localhost/v3/documents?q=Mergeprobe&limit=10`)).json<PageHits>();
    expect(body.items.map((i) => i.key)).toEqual(Array.from({ length: 10 }, (_, i) => `XSF D${String(i).padStart(4, "0")}`).slice(0, 10));
    expect(body.items[0]!.highlight).toContain("<mark>mergeprobe</mark>");
    expect(body.items[1]!.key).toBe("XSF D0001");
  });

  it("counts an other-language title match in the facets", async () => {
    const res = await SELF.fetch(`http://localhost/v3/documents/facets?q=${encodeURIComponent("géographique")}`);
    expect(res.status).toBe(200);
    const body = await res.json<{ facets: { flavor: { value: string; n: number }[] } }>();
    expect(body.facets.flavor).toEqual([{ value: "iso", n: 1 }]);
  });

  it("finds the document by its French title in /v3/search, in the keyword lane, with the highlight", async () => {
    const res = await SELF.fetch(`http://localhost/v3/search?q=${encodeURIComponent("géographique")}`);
    expect(res.status).toBe(200);
    const body = await res.json<{ items: Hit[] }>();
    const hit = body.items.find((i) => i.key === "ISO 6709:2022");
    expect(hit).toBeDefined();
    expect(hit!.title).toBe("Standard representation of geographic point location by coordinates");
    expect(hit!.lanes?.keyword).toBeGreaterThanOrEqual(1);
    expect(hit!.highlight).toContain("<mark>géographique</mark>");
  });
});

describe("walkTextConditions: ASCII text is tested with instr (relaton-api-js#359)", () => {
  it("builds every key-order walk with instr and no trigram match set", () => {
    for (const query of [
      collectionTextQuery({ q: "standard", cursor: null, limit: 25 }),
      collectionTextQuery({ q: "standard", cursor: null, limit: 25, flavor: "iso" }),
      collectionFilteredScanQuery({ q: "standard", cursor: null, limit: 25, flavor: "iso" }, 8000),
      collectionFilteredScanQuery({ q: "standard", cursor: null, limit: 25, doctype: "standard" }, 8000),
      collectionFilteredScanQuery({ q: "standard", cursor: null, limit: 25, year: 2020, status: "published" }, 8000),
    ]) {
      expect(query.sql).toContain("instr(lower(s.docid)");
      expect(query.sql).toContain("instr(lower(s.title)");
      expect(query.sql).not.toContain("documents_search_trigram");
    }
  });

  it("keeps the other-language keyword lane as a subquery and the triggers' phrase lanes for non-ASCII", () => {
    const ascii = collectionTextQuery({ q: "standard", cursor: null, limit: 25 });
    expect(ascii.binds.some((b) => typeof b === "string" && b.includes("{other_titles}"))).toBe(true);
    expect(ascii.sql).toContain("documents_search_fts");
    const cyrillic = collectionTextQuery({ q: "ГОСТ", cursor: null, limit: 25 });
    expect(cyrillic.sql).toContain("documents_search_trigram");
    const cyrillicFiltered = collectionFilteredScanQuery({ q: "ГОСТ", cursor: null, limit: 25, flavor: "gost" }, 8000);
    expect(cyrillicFiltered.sql).toContain("documents_search_trigram");
  });
});
