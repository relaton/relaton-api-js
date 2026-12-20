import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { SEARCH_HEALTH_SQL, searchHealth, searchHealthProblems } from "../src/lib/search_index_rebuild";

const TOKEN = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;

function auth(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${TOKEN}` } };
}

async function applySchema(sql: string) {
  await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
}

function recordData(docid: string, dates: { type: string; on: string }[]) {
  return {
    docidentifier: [{ content: docid, primary: true }],
    title: [{ content: `Title of ${docid}`, type: "main", language: ["en"] }],
    date: dates,
  };
}

function record(docid: string, dates: { type: string; on: string }[]) {
  return {
    key: docid,
    file: `data/${docid.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}.yaml`,
    data: recordData(docid, dates),
    keys: [docid.replace(/\s+/g, "")],
  };
}

async function ingest(flavor: string, rows: ReturnType<typeof record>[]) {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ flavor, repo: `relaton/relaton-data-${flavor}`, rows, blobs: {} }),
  }));
  expect(res.status).toBe(200);
}

interface BuildSearchPage {
  scanned: number;
  written: number;
  datesWritten: number;
}

async function buildSearch(): Promise<BuildSearchPage> {
  const res = await SELF.fetch("http://localhost/admin/build-search?limit=500", auth({ method: "POST" }));
  expect(res.status).toBe(200);
  return res.json<BuildSearchPage>();
}

const WRITE_LOG_SQL = `
CREATE TABLE write_log (target TEXT NOT NULL, op TEXT NOT NULL, key TEXT NOT NULL);
CREATE TRIGGER log_search_insert AFTER INSERT ON documents_search BEGIN
  INSERT INTO write_log VALUES ('documents_search', 'insert', new.key);
END;
CREATE TRIGGER log_search_update AFTER UPDATE ON documents_search BEGIN
  INSERT INTO write_log VALUES ('documents_search', 'update', new.key);
END;
CREATE TRIGGER log_dates_insert AFTER INSERT ON dates BEGIN
  INSERT INTO write_log VALUES ('dates', 'insert', new.document);
END;
CREATE TRIGGER log_dates_delete AFTER DELETE ON dates BEGIN
  INSERT INTO write_log VALUES ('dates', 'delete', old.document);
END;
`;

interface WriteLogRow {
  target: string;
  op: string;
  key: string;
}

async function writeLog(): Promise<WriteLogRow[]> {
  const { results } = await env.DB.prepare("SELECT target, op, key FROM write_log ORDER BY rowid").all<WriteLogRow>();
  return results ?? [];
}

async function trigramHits(term: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT s.key FROM documents_search_trigram AS t JOIN documents_search AS s ON s.rowid = t.rowid
     WHERE documents_search_trigram MATCH ?1 ORDER BY s.key`,
  ).bind(`"${term}"`).all<{ key: string }>();
  return (results ?? []).map((r) => r.key);
}

async function storedDates(key: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT type, on_date FROM dates WHERE document = ?1 ORDER BY type, on_date")
    .bind(key).all<{ type: string; on_date: string }>();
  return (results ?? []).map((d) => `${d.type} ${d.on_date}`);
}

async function searchProblems(): Promise<string[]> {
  return searchHealthProblems(await searchHealth(async (sql) => {
    const { results } = await env.DB.prepare(sql).all<Record<string, unknown>>();
    return results ?? [];
  }));
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, dropV1Sql, trigramSql, realizationsSql, storeProtocolSql]) await applySchema(sql);
  await ingest("iso", [
    record("ISO 19115:2003", [{ type: "published", on: "2003-05-01" }]),
    record("ISO 9001:2015", [{ type: "published", on: "2015-09-15" }, { type: "updated", on: "2016-01-01" }]),
  ]);
  await buildSearch();
  await applySchema(WRITE_LOG_SQL);
});

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM write_log").run();
});

describe("POST /admin/build-search writes only the rows that change", { timeout: 60_000 }, () => {
  it("writes no search row and no date on a second walk over unchanged rows", async () => {
    const page = await buildSearch();
    expect(await writeLog()).toEqual([]);
    expect(page).toMatchObject({ scanned: 2, written: 0, datesWritten: 0 });
    expect(await trigramHits("19115")).toEqual(["ISO 19115:2003"]);
  });

  it("updates a row whose norm changed, and its trigram row", async () => {
    await env.DB.prepare("UPDATE documents_search SET norm = 'STALE' WHERE key = 'ISO 19115:2003'").run();
    await env.DB.prepare("DELETE FROM write_log").run();
    expect(await trigramHits("STALE")).toEqual(["ISO 19115:2003"]);

    const page = await buildSearch();
    expect(await writeLog()).toEqual([{ target: "documents_search", op: "update", key: "ISO 19115:2003" }]);
    expect(page).toMatchObject({ written: 1, datesWritten: 0 });
    expect(await trigramHits("STALE")).toEqual([]);
    expect(await trigramHits("ISO19115:2003")).toEqual(["ISO 19115:2003"]);
  });

  it("rewrites only the dates of a record whose dates changed", async () => {
    const data = recordData("ISO 9001:2015", [{ type: "published", on: "2015-09-15" }, { type: "updated", on: "2017-02-02" }]);
    await env.DB.prepare("UPDATE documents_v2 SET data = ?2 WHERE key = ?1").bind("ISO 9001:2015", JSON.stringify(data)).run();

    const page = await buildSearch();
    expect(page).toMatchObject({ written: 0, datesWritten: 1 });
    expect((await writeLog()).every((w) => w.target === "dates" && w.key === "ISO 9001:2015")).toBe(true);
    expect(await storedDates("ISO 9001:2015")).toEqual(["published 2015-09-15", "updated 2017-02-02"]);
  });

  it("inserts a new row with its dates", async () => {
    const docid = "ISO 14001:2015";
    await env.DB.prepare("INSERT INTO documents_v2 (key, flavor, file, data, indexed_at) VALUES (?1, 'iso', ?2, ?3, ?4)")
      .bind(docid, "data/iso-14001-2015.yaml", JSON.stringify(recordData(docid, [{ type: "published", on: "2015-09-01" }])),
        "2026-12-18T00:00:00Z").run();

    const page = await buildSearch();
    expect(page).toMatchObject({ scanned: 3, written: 1, datesWritten: 1 });
    expect(await writeLog()).toEqual([
      { target: "documents_search", op: "insert", key: docid },
      { target: "dates", op: "insert", key: docid },
    ]);
    expect(await storedDates(docid)).toEqual(["published 2015-09-01"]);
    expect(await trigramHits("14001")).toEqual([docid]);
  });

  it("keeps the search indexes complete after the walks", async () => {
    await buildSearch();
    expect(await searchProblems()).toEqual([]);
    const [health] = (await env.DB.prepare(SEARCH_HEALTH_SQL).all<{ search_rows: number }>()).results ?? [];
    expect(health?.search_rows).toBe(3);
  });
});
