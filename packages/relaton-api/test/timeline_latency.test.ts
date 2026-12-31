import { beforeAll, describe, expect, it } from "vitest";
import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import docKeysIndexSql from "../migrations/0012_doc_keys_document_index.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import relationsTargetSql from "../migrations/0014_relations_target_index.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { createApp } from "../src/app";
import { splitSqlStatements } from "./split-sql";

const UNRELATED_RECORDS = 500;
const MAX_ROWS_READ = 120;
const MANY_REFERENCES = 200;
const OVERLOAD_MESSAGE = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

interface TimelineBody {
  root: { key: string };
  events: { direction: string; relation: string; key: string; docid: string | null; title: string | null }[];
}

interface SeedRecord {
  key: string;
  docid: string;
  title?: string;
  secondaryDocid?: string;
  lookupKeys?: string[];
  obsoletes?: string[];
}

const SEED_RECORDS: SeedRecord[] = [
  {
    key: "ISO 100",
    docid: "ISO 100:2020",
    lookupKeys: ["ISO100"],
    obsoletes: ["ISO 101", "ISO 102:2019", "ISO 103 (2018)", "ISO 104 SECONDARY", "ISO 105", "NOT STORED 1"],
  },
  { key: "ISO 101", docid: "ISO 101:2019" },
  { key: "ISO 102", docid: "ISO 102:2019" },
  { key: "ISO 103", docid: "ISO 103:2018", lookupKeys: ["ISO103(2018)"] },
  { key: "ISO 104", docid: "ISO 104:2017", secondaryDocid: "ISO 104 SECONDARY" },
  { key: "ISO 105", docid: "ISO 105:2016", title: "matches by key" },
  { key: "AAA 105", docid: "ISO 105", title: "matches by docid, sorts first" },
  { key: "ZZZ 105", docid: "ISO 105", title: "matches by docid, sorts last" },
  { key: "ISO 200", docid: "ISO 200:2020", obsoletes: ["SHARED 1"] },
  { key: "ZZZ 201", docid: "SHARED 1" },
  { key: "AAA 201", docid: "SHARED 1" },
  { key: "ISO/IEC 300", docid: "ISO/IEC 300:2020", obsoletes: ["ISO 101"] },
  {
    key: "ISO 400",
    docid: "ISO 400:2020",
    obsoletes: Array.from({ length: MANY_REFERENCES }, (_, index) => `UNRELATED DOCID ${index + 1}`),
  },
];

function ingestRow({ key, docid, title, secondaryDocid, lookupKeys, obsoletes }: SeedRecord) {
  return {
    key,
    file: `data/${key.replace(/\W+/g, "-").toLowerCase()}.yaml`,
    data: {
      docidentifier: [
        { content: docid, type: "ISO", primary: true },
        ...(secondaryDocid ? [{ content: secondaryDocid, type: "ISO" }] : []),
      ],
      title: [{ content: title ?? key, type: "main", language: "en" }],
      relation: (obsoletes ?? []).map((target) => ({
        type: "obsoletes", bibitem: { docidentifier: [{ content: target, type: "ISO" }] },
      })),
    },
    keys: lookupKeys ?? [],
  };
}

function timelineUrl(key: string, query = ""): string {
  return `http://localhost/v3/documents/${encodeURIComponent(key)}/timeline${query}`;
}

async function timelineOf(key: string, query: string): Promise<TimelineBody> {
  const res = await SELF.fetch(timelineUrl(key, query));
  expect(res.status).toBe(200);
  return res.json<TimelineBody>();
}

function rowsRead(res: Response): number {
  const match = /rows_read=(\d+)/.exec(res.headers.get("Server-Timing") ?? "");
  expect(match).not.toBeNull();
  return Number(match![1]);
}

beforeAll(async () => {
  for (const sql of [
    schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, docKeysIndexSql, trigramSql, relationsTargetSql, latencySql, realizationsSql, realizationsDigestSql, storeProtocolSql,
  ]) {
    await env.DB.batch(splitSqlStatements(sql).map((statement) => env.DB.prepare(statement)));
  }
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN ?? "";
  const res = await SELF.fetch(new Request("http://localhost/admin/ingest-v2/iso", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.1.14",
      rows: SEED_RECORDS.map(ingestRow),
      blobs: {},
    }),
  }));
  expect(res.status, await res.clone().text()).toBe(200);
  const numbers = `WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ${UNRELATED_RECORDS})`;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO documents_v2 (key, flavor, file, data, indexed_at)
      ${numbers} SELECT 'UNRELATED ' || n, 'iso', 'data/' || n, '{}', '2026-01-01' FROM numbers`),
    env.DB.prepare(`INSERT INTO documents_search (key, flavor, file, docid, norm, undated_norm, allparts_norm)
      ${numbers} SELECT 'UNRELATED ' || n, 'iso', 'data/' || n, 'UNRELATED DOCID ' || n, 'U' || n, 'U' || n, 'U' || n FROM numbers`),
    env.DB.prepare(`INSERT INTO identifiers (document, raw, type, is_primary)
      ${numbers} SELECT 'UNRELATED ' || n, 'UNRELATED DOCID ' || n, 'ISO', 1 FROM numbers`),
  ]);
});

describe("timeline related records", () => {
  it("does not read the unrelated records", async () => {
    const res = await SELF.fetch(timelineUrl("ISO 100", "?case=rows"));
    expect(res.status).toBe(200);
    expect(rowsRead(res)).toBeGreaterThan(0);
    expect(rowsRead(res)).toBeLessThan(MAX_ROWS_READ);
  });

  it("names the phases of the answer in Server-Timing", async () => {
    const res = await SELF.fetch(timelineUrl("ISO 100", "?case=phases"));
    expect(res.headers.get("Server-Timing")).toMatch(/document;dur=.*nodes;dur=.*d1;dur=/);
  });

  it("resolves a target by key, by primary docid and by lookup key", async () => {
    const { events } = await timelineOf("ISO 100", "?case=resolve");
    const keys = events.filter((event) => event.direction === "out").map((event) => event.key);
    expect(keys).toEqual(expect.arrayContaining(["ISO 101", "ISO 102", "ISO 103"]));
  });

  it("keeps the printed target when only a secondary identifier or nothing matches", async () => {
    const { events } = await timelineOf("ISO 100", "?case=external");
    const keys = events.map((event) => event.key);
    expect(keys).toEqual(expect.arrayContaining(["ISO 104 SECONDARY", "NOT STORED 1"]));
    expect(keys).not.toContain("ISO 104");
  });

  it("prefers the record with the target as its key over a record with it as its docid", async () => {
    const { events } = await timelineOf("ISO 100", "?case=precedence");
    expect(events.map((event) => event.title)).toContain("matches by key");
    expect(events.map((event) => event.key)).not.toContain("AAA 105");
    expect(events.map((event) => event.key)).not.toContain("ZZZ 105");
  });

  it("picks the first key when records share a docid", async () => {
    const { events } = await timelineOf("ISO 200", "?case=shared");
    expect(events.filter((event) => event.direction === "out").map((event) => event.key)).toEqual(["AAA 201"]);
  });

  it("resolves more references than one statement can bind", async () => {
    const { events } = await timelineOf("ISO 400", "?case=many");
    const keys = events.filter((event) => event.direction === "out").map((event) => event.key).sort();
    expect(keys).toEqual(Array.from({ length: MANY_REFERENCES }, (_, index) => `UNRELATED ${index + 1}`).sort());
  });

  it("does not relate a record without a docid to the relations without a target", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO relations (document, type, target) VALUES ('ISO 101', 'obsoletes', '')"),
      env.DB.prepare(`INSERT INTO documents_v2 (key, flavor, file, data, indexed_at)
        VALUES ('NO DOCID', 'iso', 'data/no-docid', '{}', '2026-01-01')`),
    ]);
    const { events } = await timelineOf("NO DOCID", "?case=no-docid");
    expect(events.map((event) => event.direction)).toEqual(["self"]);
  });

  it("resolves the in-direction edge", async () => {
    const { events } = await timelineOf("ISO 102", "?case=incoming");
    expect(events.filter((event) => event.direction === "in").map((event) => event.key)).toEqual(["ISO 100"]);
  });
});

class RoundTripCounter {
  roundTrips = 0;

  constructor(private readonly database: D1Database) {}

  prepare(sql: string): D1PreparedStatement {
    return this.counted(this.database.prepare(sql));
  }

  batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    this.roundTrips++;
    return this.database.batch(statements.map((statement) => this.originals.get(statement) ?? statement));
  }

  private readonly originals = new Map<D1PreparedStatement, D1PreparedStatement>();

  private counted(statement: D1PreparedStatement): D1PreparedStatement {
    const wrapper = {
      bind: (...values: unknown[]) => this.counted(statement.bind(...values)),
      all: () => { this.roundTrips++; return statement.all(); },
      first: () => { this.roundTrips++; return statement.first(); },
    } as unknown as D1PreparedStatement;
    this.originals.set(wrapper, statement);
    return wrapper;
  }
}

describe("timeline round trips to D1", () => {
  async function roundTripsOf(key: string): Promise<{ status: number; roundTrips: number; root?: string }> {
    const database = new RoundTripCounter(env.DB);
    const res = await createApp({}).request(timelineUrl(key, `?case=trips-${encodeURIComponent(key)}`), {}, { ...env, DB: database });
    const body = await res.json<Partial<TimelineBody>>();
    return { status: res.status, roundTrips: database.roundTrips, root: body.root?.key };
  }

  it("needs two for an exact key, also with targets that match no record", async () => {
    expect(await roundTripsOf("ISO 100")).toEqual({ status: 200, roundTrips: 2, root: "ISO 100" });
  });

  it("needs one for a record without relations", async () => {
    expect(await roundTripsOf("ISO 104")).toEqual({ status: 200, roundTrips: 1, root: "ISO 104" });
  });

  it("needs two more for a lookup key", async () => {
    expect(await roundTripsOf("iso 100")).toEqual({ status: 200, roundTrips: 4, root: "ISO 100" });
  });

  it("needs two for an unknown key", async () => {
    expect(await roundTripsOf("NOPE 998")).toMatchObject({ status: 404, roundTrips: 2 });
  });
});

describe("timeline edge cache", () => {
  it("serves a repeat from the edge cache with the same body", async () => {
    const first = await SELF.fetch(timelineUrl("ISO 100", "?case=repeat"));
    expect(first.headers.get("X-Relaton-Cache")).toBe("miss");
    expect(first.headers.get("Cache-Control")).toBe("public, max-age=120");
    const firstBody = await first.json();
    const repeat = await SELF.fetch(timelineUrl("ISO 100", "?case=repeat"));
    expect(repeat.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(repeat.headers.get("Server-Timing")).toBe("edge;desc=\"hit\"");
    expect(await repeat.json()).toEqual(firstBody);
  });

  it("serves the full body to a GET that follows a HEAD", async () => {
    const head = await SELF.fetch(timelineUrl("ISO/IEC 300", "?case=head"), { method: "HEAD" });
    expect(head.status).toBe(200);
    const res = await SELF.fetch(timelineUrl("ISO/IEC 300", "?case=head"));
    expect(res.headers.get("X-Relaton-Cache")).toBe("hit");
    expect((await res.json<TimelineBody>()).root.key).toBe("ISO/IEC 300");
  });

  it("does not cache an unknown key", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await SELF.fetch(timelineUrl("NOPE 999"));
      expect(res.status).toBe(404);
      expect(res.headers.get("X-Relaton-Cache")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBeNull();
    }
  });
});

describe("Retry-After for browser code", () => {
  it("is an exposed header on a 200 answer", async () => {
    const res = await SELF.fetch(timelineUrl("ISO 100", "?case=cors"), { headers: { Origin: "https://www.relaton.org" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
  });

  it("is an exposed header on a 503 overloaded answer", async () => {
    const overloadedDatabase = { prepare: () => { throw new Error(OVERLOAD_MESSAGE); } };
    const res = await createApp({}).request(
      timelineUrl("ISO 100", "?case=overloaded"),
      { headers: { Origin: "https://www.relaton.org" } },
      { ...env, DB: overloadedDatabase },
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
  });
});

describe("timeline analytics", () => {
  async function recordedRoute(url: string): Promise<unknown> {
    const points: AnalyticsEngineDataPoint[] = [];
    const analytics = { writeDataPoint: (point: AnalyticsEngineDataPoint) => points.push(point) };
    const executionContext = createExecutionContext();
    await createApp({}).request(url, {}, { ...env, AE: analytics }, executionContext);
    await waitOnExecutionContext(executionContext);
    return points[0]?.indexes?.[0];
  }

  it("has its own route label", async () => {
    expect(await recordedRoute(timelineUrl("ISO 100", "?case=label"))).toBe("/v3/documents/:key/timeline");
    expect(await recordedRoute(timelineUrl("ISO/IEC 300", "?case=label"))).toBe("/v3/documents/:key/timeline");
  });
});
