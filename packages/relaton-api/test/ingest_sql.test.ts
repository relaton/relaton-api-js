import { describe, expect, it } from "vitest";
import { laneKeysFrom } from "@pubid/pubid/dist/lane-keys.js";
import { buildIngestStatements, buildReconcileStatements, type IngestChunkLike } from "../src/lib/ingest_sql";
import { digestOf } from "../src/lib/store_protocol";

// D1 rejects any single SQL statement longer than 100KB, and wrangler's
// sql.ingest splitter stalls on statements near that size (the 2026-11-12
// etsi leg lost a file's tail to it) — the builder caps at 48KB.
const STMT_BYTE_CAP = 48_000;

function row(key: string, dataBytes = 100): { key: string; file: string; data: Record<string, unknown>; keys: string[] } {
  return {
    key,
    file: `data/${key}.yaml`,
    data: { docidentifier: [{ content: key, type: "ISO", primary: true }], pad: "x".repeat(dataBytes) },
    keys: [key.replace(/\s+/g, "")],
  };
}

function chunk(rows: IngestChunkLike["rows"]): IngestChunkLike {
  return { flavor: "iso", repo: "relaton/relaton-data-iso", rows, blobs: {}, final: true };
}

const typedLaneKeys = async (docid: string) => laneKeysFrom(docid, {});

function build(rows: IngestChunkLike["rows"]) {
  return buildIngestStatements(chunk(rows), "2026-11-12T00:00:00Z", typedLaneKeys);
}

const rendered = (s: { sql: string; binds: unknown[] }) =>
  s.sql.length + s.binds.reduce<number>((n, b) => n + String(b).length, 0);

describe("buildIngestStatements", () => {
  it("splits groups by the bind cap for small rows", async () => {
    const stmts = await build(Array.from({ length: 200 }, (_, i) => row(`ISO ${i}`)));
    const docUpserts = stmts.filter((s) => s.sql.includes("INSERT INTO documents_v2"));
    // 6 columns (key, flavor, file, data, digest, indexed_at) x 90 binds = 15
    // rows per statement: 200 rows -> 14
    expect(docUpserts.length).toBe(14);
    for (const s of stmts) expect(rendered(s)).toBeLessThan(STMT_BYTE_CAP + 5000);
  });

  it("flushes groups early when document JSON is large", async () => {
    // 200 rows of ~40KB each: bind cap would allow 18 per statement
    // (~720KB), but D1 rejects statements over 100KB — the byte cap must
    // win.
    const stmts = await build(Array.from({ length: 200 }, (_, i) => row(`ISO ${i}`, 40_000)));
    const docUpserts = stmts.filter((s) => s.sql.includes("INSERT INTO documents_v2"));
    expect(docUpserts.length).toBeGreaterThan(18);
    for (const s of docUpserts) expect(rendered(s)).toBeLessThan(120_000);
    // every row present exactly once
    const inserted = docUpserts.flatMap((s) => s.binds.filter((_, i) => i % 6 === 0));
    expect(inserted).toHaveLength(200);
  });

  it("keeps projection and token statements under the cap with wide tables", async () => {
    const stmts = await build(Array.from({ length: 100 }, (_, i) => row(`ISO ${i}`, 30_000)));
    for (const s of stmts) {
      expect(s.sql.length).toBeLessThan(120_000);
      expect(s.binds.length).toBeLessThanOrEqual(90);
    }
    expect(stmts.some((s) => s.sql.includes("flavors_v2"))).toBe(true);
  });

  it("emits the final-chunk flavor row and meta once", async () => {
    const stmts = await build([row("ISO 1")]);
    expect(stmts.filter((s) => s.sql.includes("INSERT INTO flavors_v2"))).toHaveLength(1);
    expect(stmts.filter((s) => s.sql.includes("relaton_version"))).toHaveLength(0);
  });

  it("takes the rows it is about to move off the other flavors' doc_count, before the upsert", async () => {
    const keys = Array.from({ length: 100 }, (_, i) => `ISO ${i}`);
    const stmts = await build(keys.map((k) => row(k)));
    const releases = stmts.filter((s) => s.sql.includes("doc_count = doc_count -"));
    expect(releases).toHaveLength(2);
    expect(releases.flatMap((s) => s.binds.slice(1))).toEqual(keys);
    for (const s of releases) expect(s.binds[0]).toBe("iso");
    const firstUpsert = stmts.findIndex((s) => s.sql.includes("INSERT INTO documents_v2"));
    expect(stmts.indexOf(releases.at(-1)!)).toBeLessThan(firstUpsert);
  });
});

describe("the documents_search upsert", () => {
  it("updates a stored row only when one of its updated columns differs", async () => {
    const stmts = await build([row("ISO 1")]);
    const upsert = stmts.find((s) => s.sql.includes("INSERT INTO documents_search"));
    expect(upsert?.sql).toMatch(/WHERE \(documents_search\.flavor IS NOT excluded\.flavor OR .*documents_search\.norm IS NOT excluded\.norm/s);
    expect(upsert?.sql).not.toContain("embedded_at IS NOT");
  });

  it("holds no statement that names the dropped dates table", async () => {
    const stmts = await build([row("ISO 1")]);
    expect(stmts.filter((s) => /\b(FROM|INTO) dates\b/.test(s.sql))).toEqual([]);
  });

  it("holds the other titles, and no statement names the titles table", async () => {
    const titled = row("ISO 1");
    titled.data.title = [
      { content: "Quality", type: "main", language: ["en"] },
      { content: "Qualité", type: "main", language: ["fr"] },
    ];
    const stmts = await build([titled]);
    expect(stmts.find((s) => s.sql.includes("INSERT INTO documents_search"))?.binds).toContain("Qualité");
    expect(stmts.filter((s) => /\b(FROM|INTO) titles\b/.test(s.sql))).toEqual([]);
  });

  it("holds no trigger statement", async () => {
    const stmts = await build([row("ISO 1")]);
    expect(stmts.some((s) => /TRIGGER/i.test(s.sql))).toBe(false);
  });
});

describe("buildReconcileStatements", () => {
  it("deletes stale rows in bounded rounds and recounts the flavor", () => {
    const stmts = buildReconcileStatements("iso", "2026-11-12T00:00:00Z");
    const docKeyDeletes = stmts.filter((s) => s.sql.includes("DELETE FROM doc_keys"));
    const docDeletes = stmts.filter((s) => s.sql.includes("DELETE FROM documents_v2"));
    // a flavor-wide DELETE with FK cascades times the D1 import endpoint
    // out (~60s, code 7009) - the deletes must be bounded rounds
    expect(docKeyDeletes.length).toBeGreaterThan(10);
    expect(docDeletes.length).toBeGreaterThan(10);
    expect(docKeyDeletes.every((s) => s.sql.includes("LIMIT 500"))).toBe(true);
    expect(docDeletes.every((s) => s.sql.includes("LIMIT 500"))).toBe(true);
    // the OR defeats the (flavor, indexed_at) index range and sent every
    // round over a full flavor scan - D1 CPU-cap reset (2026-11-12 iso)
    expect(stmts.every((s) => !s.sql.includes("IS NULL OR"))).toBe(true);
    expect(stmts.at(-1)!.sql).toContain("doc_count");
    for (const s of stmts) expect(s.binds.length).toBeLessThanOrEqual(2);
  });
});

// documents_v2 upsert binds in row order: key, flavor, file, data, digest,
// indexed_at (relaton-api-js#335).
function documentsV2Rows(stmts: { sql: string; binds: unknown[] }[]): unknown[][] {
  return stmts
    .filter((s) => s.sql.includes("INSERT INTO documents_v2"))
    .flatMap((s) => {
      const rows: unknown[][] = [];
      for (let i = 0; i < s.binds.length; i += 6) rows.push(s.binds.slice(i, i + 6));
      return rows;
    });
}

describe("the body sink (relaton-api-js#335)", () => {
  it("stores each body outside D1: data = '' with the digest set", async () => {
    // ISO 1 and ISO 2 are primary rows of iso; IEC 60000 is iso's secondary
    // realization of the iec Work - both upsert documents_v2.
    const rows = [row("ISO 1"), row("ISO 2", 300), row("IEC 60000")];
    const puts: { digest: string; data: string }[] = [];
    const stmts = await buildIngestStatements(chunk(rows), "2026-11-12T00:00:00Z", typedLaneKeys, {
      put: (digest, data) => {
        puts.push({ digest, data });
      },
    });
    expect(puts).toHaveLength(3);
    for (const r of rows) {
      expect(puts).toContainEqual({ digest: await digestOf(r.data), data: JSON.stringify(r.data) });
    }
    const stored = documentsV2Rows(stmts);
    expect(stored.map((r) => r[0])).toEqual(["ISO 1", "ISO 2", "IEC 60000"]);
    for (const [, , , data, digest] of stored) {
      expect(data).toBe("");
      expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it("keeps the inline body when no sink is given", async () => {
    const rows = [row("ISO 1")];
    const stored = documentsV2Rows(await build(rows));
    expect(stored[0]![3]).toBe(JSON.stringify(rows[0]!.data));
    expect(stored[0]![4]).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("writes a secondary realization's body to the sink: data = '' with its digest in the row (relaton-api-js#370)", async () => {
    // IEC 60000 ingested by iso is a secondary realization (its publisher is iec).
    const rows = [row("IEC 60000")];
    const puts: { digest: string; data: string }[] = [];
    const stmts = await buildIngestStatements(chunk(rows), "2026-11-12T00:00:00Z", typedLaneKeys, {
      put: (digest, data) => {
        puts.push({ digest, data });
      },
    });
    const digest = await digestOf(rows[0]!.data);
    expect(puts).toEqual([{ digest, data: JSON.stringify(rows[0]!.data) }]);
    const ins = stmts.find((s) => s.sql.includes("INSERT INTO document_realizations"))!;
    // columns: key, flavor, file, data, digest, docid, indexed_at
    expect(ins.binds.slice(0, 7)).toEqual([
      "IEC 60000", "iso", "data/IEC 60000.yaml", "", digest, "IEC 60000", "2026-11-12T00:00:00Z",
    ]);
  });

  it("keeps a secondary realization's inline body when no sink is given, with its digest in the row", async () => {
    const rows = [row("IEC 60001")];
    const ins = (await build(rows)).find((s) => s.sql.includes("INSERT INTO document_realizations"))!;
    expect(ins.binds[3]).toBe(JSON.stringify(rows[0]!.data));
    expect(ins.binds[4]).toBe(await digestOf(rows[0]!.data));
  });

  it("puts every row of a chunk larger than the pool", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(`ISO ${i}`));
    const puts: string[] = [];
    await buildIngestStatements(chunk(rows), "2026-11-12T00:00:00Z", typedLaneKeys, {
      put: (digest) => {
        puts.push(digest);
      },
    });
    expect(puts).toHaveLength(100);
    expect(new Set(puts).size).toBe(100);
  });
});
