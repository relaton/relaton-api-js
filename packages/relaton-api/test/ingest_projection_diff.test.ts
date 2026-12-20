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
import { buildIngestStatements, type IngestChunkLike, type SqlStatement } from "../src/lib/ingest_sql";

interface RecordSpec {
  docid: string;
  titles: { content: string; type: string }[];
  identifiers: { content: string; type: string; primary?: boolean }[];
  keys: string[];
}

type IngestRow = IngestChunkLike["rows"][number];
type AliasKey = NonNullable<IngestChunkLike["aliasKeys"]>[number];

function ingestRow(spec: RecordSpec): IngestRow {
  return {
    key: spec.docid,
    file: `data/${spec.docid.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}.yaml`,
    data: {
      docidentifier: spec.identifiers,
      title: spec.titles.map((t) => ({ ...t, language: ["en"] })),
      date: [{ type: "published", on: "2015-09-15" }],
    },
    keys: spec.keys,
  };
}

const BASE_RECORDS: RecordSpec[] = [
  {
    docid: "ISO 9001:2015",
    titles: [
      { content: "Quality management systems", type: "title-intro" },
      { content: "Requirements", type: "title-main" },
      { content: "Quality management systems - Requirements", type: "main" },
    ],
    identifiers: [
      { content: "ISO 9001:2015", type: "ISO", primary: true },
      { content: "urn:iso:std:iso:9001:ed-5:en", type: "URN" },
    ],
    keys: ["ISO9001:2015", "ISO9001"],
  },
  {
    docid: "ISO 14001:2015",
    titles: [{ content: "Environmental management systems", type: "main" }],
    identifiers: [{ content: "ISO 14001:2015", type: "ISO", primary: true }],
    keys: ["ISO14001:2015"],
  },
];

const ALIAS_KEYS: AliasKey[] = [{ key: "ISO9001:2015(E)", document: "ISO 9001:2015" }];

const typedLaneKeys = async (docid: string) => laneKeysFrom(docid, {});

let waveNumber = 0;

async function runStatements(statements: SqlStatement[]): Promise<void> {
  for (const st of statements) await env.DB.prepare(st.sql).bind(...st.binds).run();
}

async function wave(flavor: string, records: RecordSpec[], aliasKeys: AliasKey[] = ALIAS_KEYS): Promise<void> {
  waveNumber += 1;
  const stamp = `2026-12-${String(waveNumber).padStart(2, "0")}T00:00:00Z`;
  const rows = records.map(ingestRow);
  const chunks: IngestChunkLike[] = rows.map((row, i) => ({
    flavor,
    repo: `relaton/relaton-data-${flavor}`,
    final: i === rows.length - 1,
    rows: [row],
    blobs: {},
    aliasKeys: i === rows.length - 1 ? aliasKeys : [],
  }));
  for (const chunk of chunks) await runStatements(await buildIngestStatements(chunk, stamp, typedLaneKeys));
}

const LOGGED_TABLES = [
  { table: "titles", document: "document" },
  { table: "identifiers", document: "document" },
  { table: "doc_keys", document: "document" },
];

const WRITE_LOG_SQL = [
  "CREATE TABLE write_log (target TEXT NOT NULL, op TEXT NOT NULL, key TEXT NOT NULL);",
  ...LOGGED_TABLES.flatMap(({ table, document }) => [
    `CREATE TRIGGER log_${table}_insert AFTER INSERT ON ${table} BEGIN
  INSERT INTO write_log VALUES ('${table}', 'insert', new.${document});
END;`,
    `CREATE TRIGGER log_${table}_delete AFTER DELETE ON ${table} BEGIN
  INSERT INTO write_log VALUES ('${table}', 'delete', old.${document});
END;`,
  ]),
].join("\n");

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

async function storedRows(sql: string, key: string): Promise<string[]> {
  const { results } = await env.DB.prepare(sql).bind(key).all<Record<string, unknown>>();
  return (results ?? []).map((r) => Object.values(r).map(String).join(" | "));
}

const storedTitles = (key: string) =>
  storedRows("SELECT lang, type, text FROM titles WHERE document = ?1 ORDER BY type, text", key);
const storedIdentifiers = (key: string) =>
  storedRows("SELECT raw, type, is_primary FROM identifiers WHERE document = ?1 ORDER BY raw", key);
const storedKeys = (key: string) => storedRows("SELECT key FROM doc_keys WHERE document = ?1 ORDER BY key", key);

async function applySchema(sql: string) {
  await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
}

function withRecord(docid: string, change: (r: RecordSpec) => RecordSpec): RecordSpec[] {
  return BASE_RECORDS.map((r) => r.docid === docid ? change(r) : r);
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, dropV1Sql, trigramSql, realizationsSql, storeProtocolSql]) await applySchema(sql);
  await wave("iso", BASE_RECORDS);
  await applySchema(WRITE_LOG_SQL);
});

beforeEach(async () => {
  await wave("iso", BASE_RECORDS);
  await env.DB.prepare("DELETE FROM write_log").run();
});

describe("a wave writes only the projection rows that changed", { timeout: 60_000 }, () => {
  it("writes no title, identifier or key when no record changed", async () => {
    await wave("iso", BASE_RECORDS);
    expect(await writeLog("titles")).toEqual([]);
    expect(await writeLog("identifiers")).toEqual([]);
    expect(await writeLog("doc_keys")).toEqual([
      { target: "doc_keys", op: "delete", key: "ISO 9001:2015" },
      { target: "doc_keys", op: "insert", key: "ISO 9001:2015" },
    ]);
    expect(await storedKeys("ISO 9001:2015")).toEqual(["ISO9001", "ISO9001:2015", "ISO9001:2015(E)"]);
  });

  it("replaces only the title that changed", async () => {
    await wave("iso", withRecord("ISO 9001:2015", (r) => ({
      ...r,
      titles: r.titles.map((t) => t.type === "title-main" ? { ...t, content: "Requirements with guidance" } : t),
    })));
    expect(await writeLog("titles")).toEqual([
      { target: "titles", op: "delete", key: "ISO 9001:2015" },
      { target: "titles", op: "insert", key: "ISO 9001:2015" },
    ]);
    expect(await storedTitles("ISO 9001:2015")).toEqual([
      "en | main | Quality management systems - Requirements",
      "en | title-intro | Quality management systems",
      "en | title-main | Requirements with guidance",
    ]);
  });

  it("replaces only the identifier that changed, and its primary flag", async () => {
    await wave("iso", withRecord("ISO 9001:2015", (r) => ({
      ...r,
      identifiers: [r.identifiers[0]!, { content: "urn:iso:std:iso:9001:ed-5:v1:en", type: "URN" }],
    })));
    expect(await writeLog("identifiers")).toEqual([
      { target: "identifiers", op: "delete", key: "ISO 9001:2015" },
      { target: "identifiers", op: "insert", key: "ISO 9001:2015" },
    ]);
    expect(await storedIdentifiers("ISO 9001:2015")).toEqual([
      "ISO 9001:2015 | ISO | 1",
      "urn:iso:std:iso:9001:ed-5:v1:en | URN | 0",
    ]);
  });

  it("removes the projection rows of a record that lost them", async () => {
    await wave("iso", withRecord("ISO 14001:2015", (r) => ({ ...r, titles: [], keys: [] })));
    expect(await storedTitles("ISO 14001:2015")).toEqual([]);
    expect(await storedKeys("ISO 14001:2015")).toEqual([]);
    expect(await storedTitles("ISO 9001:2015")).toHaveLength(3);
  });

  it("adds a new key and removes a dropped key", async () => {
    await wave("iso", withRecord("ISO 9001:2015", (r) => ({ ...r, keys: ["ISO9001:2015", "ISO9001-2015"] })));
    expect(await storedKeys("ISO 9001:2015")).toEqual(["ISO9001-2015", "ISO9001:2015", "ISO9001:2015(E)"]);
  });

  it("keeps the alias keys that a later chunk adds", async () => {
    await wave("iso", BASE_RECORDS, []);
    expect(await storedKeys("ISO 9001:2015")).toEqual(["ISO9001", "ISO9001:2015"]);
    await wave("iso", BASE_RECORDS);
    expect(await storedKeys("ISO 9001:2015")).toEqual(["ISO9001", "ISO9001:2015", "ISO9001:2015(E)"]);
  });

  it("unions the keys of a secondary realization until the next primary wave", async () => {
    const secondary: RecordSpec = { ...BASE_RECORDS[1]!, keys: ["ISO14001:2015", "ISO/IEC14001"] };
    await wave("iec", [secondary], []);
    expect(await storedKeys("ISO 14001:2015")).toEqual(["ISO/IEC14001", "ISO14001:2015"]);
    expect(await storedTitles("ISO 14001:2015")).toEqual(["en | main | Environmental management systems"]);
    await wave("iso", BASE_RECORDS);
    expect(await storedKeys("ISO 14001:2015")).toEqual(["ISO14001:2015"]);
  });

  it("stores each distinct title and identifier once", async () => {
    await wave("iso", withRecord("ISO 14001:2015", (r) => ({
      ...r,
      titles: [...r.titles, ...r.titles],
      identifiers: [...r.identifiers, ...r.identifiers],
    })));
    expect(await storedTitles("ISO 14001:2015")).toEqual(["en | main | Environmental management systems"]);
    expect(await storedIdentifiers("ISO 14001:2015")).toEqual(["ISO 14001:2015 | ISO | 1"]);
    expect(await writeLog("titles")).toEqual([]);
    expect(await writeLog("identifiers")).toEqual([]);
  });
});
