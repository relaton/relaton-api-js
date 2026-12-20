import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import {
  buildDatesStatements,
  buildIngestStatements,
  buildReconcileStatements,
  type IngestChunkLike,
  type SqlStatement,
} from "../src/lib/ingest_sql";
import { searchHealth, searchHealthProblems } from "../src/lib/search_index_rebuild";

interface RecordSpec {
  docid: string;
  title: string;
  dates: { type: string; on: string }[];
  key?: string;
}

type IngestRow = IngestChunkLike["rows"][number];

function ingestRow(spec: RecordSpec): IngestRow {
  const key = spec.key ?? spec.docid;
  return {
    key,
    file: `data/${key.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}.yaml`,
    data: {
      docidentifier: [{ content: spec.docid, type: "ISO", primary: true }],
      title: [{ content: spec.title, type: "main", language: ["en"] }],
      date: spec.dates,
    },
    keys: [spec.docid.replace(/\s+/g, "")],
  };
}

const BASE_RECORDS: RecordSpec[] = [
  { docid: "ISO 19115:2003", title: "Geographic information metadata", dates: [{ type: "published", on: "2003-05-01" }] },
  {
    docid: "ISO 9001:2015",
    title: "Quality management systems",
    dates: [{ type: "published", on: "2015-09-15" }, { type: "updated", on: "2016-01-01" }],
  },
  { docid: "ISO 14001:2015", title: "Environmental management systems", dates: [{ type: "published", on: "2015-09-01" }] },
];

const typedLaneKeys = async (docid: string) => laneKeysFrom(docid, {});

let waveNumber = 0;

function nextWaveStamp(): string {
  waveNumber += 1;
  return `2026-12-${String(waveNumber).padStart(2, "0")}T00:00:00Z`;
}

async function runStatements(statements: SqlStatement[]): Promise<void> {
  for (const st of statements) await env.DB.prepare(st.sql).bind(...st.binds).run();
}

async function wave(flavor: string, records: RecordSpec[]): Promise<string> {
  const stamp = nextWaveStamp();
  const chunk: IngestChunkLike = {
    flavor,
    repo: `relaton/relaton-data-${flavor}`,
    final: true,
    rows: records.map(ingestRow),
    blobs: {},
  };
  await runStatements(await buildIngestStatements(chunk, stamp, typedLaneKeys));
  return stamp;
}

async function applySchema(sql: string) {
  await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
}

const WRITE_LOG_SQL = `
CREATE TABLE write_log (target TEXT NOT NULL, op TEXT NOT NULL, key TEXT NOT NULL);
CREATE TRIGGER log_search_insert AFTER INSERT ON documents_search BEGIN
  INSERT INTO write_log VALUES ('documents_search', 'insert', new.key);
END;
CREATE TRIGGER log_search_update AFTER UPDATE ON documents_search BEGIN
  INSERT INTO write_log VALUES ('documents_search', 'update', new.key);
END;
CREATE TRIGGER log_search_delete AFTER DELETE ON documents_search BEGIN
  INSERT INTO write_log VALUES ('documents_search', 'delete', old.key);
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

async function writeLog(target: string): Promise<WriteLogRow[]> {
  const { results } = await env.DB.prepare("SELECT target, op, key FROM write_log WHERE target = ?1 ORDER BY rowid")
    .bind(target).all<WriteLogRow>();
  return results ?? [];
}

async function ftsHits(term: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT s.key FROM documents_search_fts AS f JOIN documents_search AS s ON s.rowid = f.rowid
     WHERE documents_search_fts MATCH ?1 ORDER BY s.key`,
  ).bind(term).all<{ key: string }>();
  return (results ?? []).map((r) => r.key);
}

async function trigramHits(term: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT s.key FROM documents_search_trigram AS t JOIN documents_search AS s ON s.rowid = t.rowid
     WHERE documents_search_trigram MATCH ?1 ORDER BY s.key`,
  ).bind(`"${term}"`).all<{ key: string }>();
  return (results ?? []).map((r) => r.key);
}

async function indexRowCounts(): Promise<{ fts: number; trigram: number }> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM documents_search_fts_docsize) AS fts,
            (SELECT COUNT(*) FROM documents_search_trigram_docsize) AS trigram`,
  ).first<{ fts: number; trigram: number }>();
  return { fts: row?.fts ?? 0, trigram: row?.trigram ?? 0 };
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
  await wave("iso", BASE_RECORDS);
  await applySchema(WRITE_LOG_SQL);
});

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM write_log").run();
});

describe("a corpus wave with the search triggers on", { timeout: 60_000 }, () => {
  it("writes no search row and no date when no record changed", async () => {
    const countsBefore = await indexRowCounts();
    await wave("iso", BASE_RECORDS);
    expect(await writeLog("documents_search")).toEqual([]);
    expect(await writeLog("dates")).toEqual([]);
    expect(await indexRowCounts()).toEqual(countsBefore);
    expect(await ftsHits("geographic")).toEqual(["ISO 19115:2003"]);
    expect(await trigramHits("19115")).toEqual(["ISO 19115:2003"]);
  });

  it("updates the full-text row of a record whose title changed", async () => {
    const records = BASE_RECORDS.map((r) => r.docid === "ISO 9001:2015" ? { ...r, title: "Quality assurance requirements" } : r);
    await wave("iso", records);
    expect(await writeLog("documents_search")).toEqual([{ target: "documents_search", op: "update", key: "ISO 9001:2015" }]);
    expect(await writeLog("dates")).toEqual([]);
    expect(await ftsHits("management")).toEqual(["ISO 14001:2015"]);
    expect(await ftsHits("assurance")).toEqual(["ISO 9001:2015"]);
    expect(await searchProblems()).toEqual([]);
    await wave("iso", BASE_RECORDS);
  });

  it("updates the trigram row of a record whose norm changed", async () => {
    const records = BASE_RECORDS.map((r) => r.docid === "ISO 19115:2003"
      ? { ...r, key: "ISO 19115:2003", docid: "ISO 19115-1:2014" }
      : r);
    await wave("iso", records);
    expect(await writeLog("documents_search")).toEqual([{ target: "documents_search", op: "update", key: "ISO 19115:2003" }]);
    expect(await trigramHits("19115-1")).toEqual(["ISO 19115:2003"]);
    expect(await trigramHits("19115:2003")).toEqual([]);
    expect(await searchProblems()).toEqual([]);
    await wave("iso", BASE_RECORDS);
  });

  it("rewrites only the changed date of a record", async () => {
    const records = BASE_RECORDS.map((r) => r.docid === "ISO 9001:2015"
      ? { ...r, dates: [{ type: "published", on: "2015-09-15" }, { type: "updated", on: "2017-02-02" }] }
      : r);
    await wave("iso", records);
    expect(await writeLog("dates")).toEqual([
      { target: "dates", op: "delete", key: "ISO 9001:2015" },
      { target: "dates", op: "insert", key: "ISO 9001:2015" },
    ]);
    expect(await storedDates("ISO 9001:2015")).toEqual(["published 2015-09-15", "updated 2017-02-02"]);
    await wave("iso", BASE_RECORDS);
    expect(await storedDates("ISO 9001:2015")).toEqual(["published 2015-09-15", "updated 2016-01-01"]);
  });

  it("removes every date of a record that lost its dates", async () => {
    const records = BASE_RECORDS.map((r) => r.docid === "ISO 14001:2015" ? { ...r, dates: [] } : r);
    await wave("iso", records);
    expect(await storedDates("ISO 14001:2015")).toEqual([]);
    expect(await storedDates("ISO 19115:2003")).toEqual(["published 2003-05-01"]);
    await wave("iso", BASE_RECORDS);
    expect(await storedDates("ISO 14001:2015")).toEqual(["published 2015-09-01"]);
  });

  it("keeps the primary row when a secondary realization of the same work arrives", async () => {
    await wave("iec", [{ ...BASE_RECORDS[0]!, title: "Secondary publisher title" }]);
    expect(await writeLog("documents_search")).toEqual([]);
    expect(await ftsHits("secondary")).toEqual([]);
  });

  it("removes a reconciled record from both search indexes", async () => {
    const before = await wave("iso", [...BASE_RECORDS, {
      docid: "ISO 27001:2022",
      title: "Information security controls",
      dates: [{ type: "published", on: "2022-10-25" }],
    }]);
    expect(await ftsHits("security")).toEqual(["ISO 27001:2022"]);
    const cutoff = await wave("iso", BASE_RECORDS);
    expect(cutoff > before).toBe(true);
    await runStatements(buildReconcileStatements("iso", cutoff));
    expect(await writeLog("documents_search")).toContainEqual({ target: "documents_search", op: "delete", key: "ISO 27001:2022" });
    expect(await ftsHits("security")).toEqual([]);
    expect(await trigramHits("27001")).toEqual([]);
    expect(await indexRowCounts()).toEqual({ fts: 3, trigram: 3 });
    expect(await searchProblems()).toEqual([]);
  });

  it("keeps the search indexes complete with no repair step", async () => {
    expect(await searchProblems()).toEqual([]);
  });
});

describe("buildDatesStatements", { timeout: 60_000 }, () => {
  it("writes no date for unchanged records", async () => {
    await runStatements(buildDatesStatements(BASE_RECORDS.map(ingestRow)));
    expect(await writeLog("dates")).toEqual([]);
  });

  it("stores each distinct date once", async () => {
    const doubled = { ...BASE_RECORDS[2]!, dates: [{ type: "published", on: "2015-09-01" }, { type: "published", on: "2015-09-01" }] };
    await runStatements(buildDatesStatements([ingestRow(doubled)]));
    expect(await storedDates("ISO 14001:2015")).toEqual(["published 2015-09-01"]);
    expect(await writeLog("dates")).toEqual([]);
  });
});
