import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import dropIndexesSql from "../migrations/0024_drop_redundant_indexes.sql?raw";
import manualDropSql from "../../../scripts/sql/drop_redundant_indexes.sql?raw";
import { splitSqlStatements } from "./split-sql";

const migrations = import.meta.glob<string>("../migrations/*.sql", { query: "?raw", import: "default", eager: true });

const DROPPED_INDEXES = ["documents_v2_flavor_indexed_at", "idx_documents_v2_flavor", "idx_ds_norm", "idx_ds_pubnum"];

beforeAll(async () => {
  for (const path of Object.keys(migrations).sort()) {
    await env.DB.batch(splitSqlStatements(migrations[path]!).map((s) => env.DB.prepare(s)));
  }
});

async function planOf(sql: string): Promise<string> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>();
  return (results ?? []).map((r) => r.detail).join("\n");
}

describe("the schema after every migration", { timeout: 60_000 }, () => {
  it("holds no redundant index", async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master").all<{ name: string }>();
    const names = new Set((results ?? []).map((r) => r.name));
    expect(names.has("documents_v2")).toBe(true);
    expect(DROPPED_INDEXES.filter((name) => names.has(name))).toEqual([]);
  });

  it.each([
    ["norm equality", "SELECT * FROM documents_search WHERE norm = 'a'", "idx_ds_norm_order (norm=?)"],
    ["norm range", "SELECT * FROM documents_search WHERE norm >= 'a' AND norm < 'b'", "idx_ds_norm_order (norm>? AND norm<?)"],
    ["publisher and number", "SELECT * FROM documents_search WHERE publisher = 'a' AND number = '1'", "idx_ds_pubnum_order (publisher=? AND number=?)"],
    ["stale rows of a flavor", "SELECT * FROM documents_v2 WHERE flavor = 'a' AND indexed_at < 'b'", "idx_dv2_flavor_indexed (flavor=? AND indexed_at<?)"],
    ["key walk of a flavor", "SELECT * FROM documents_v2 WHERE flavor = 'a' AND key > 'b' ORDER BY key", "idx_dv2_flavor_key (flavor=? AND key>?)"],
    ["count per flavor", "SELECT flavor, COUNT(*) FROM documents_v2 GROUP BY flavor", "USING COVERING INDEX idx_dv2_flavor_"],
  ])("still answers %s from an index", async (_name, sql, expected) => {
    const plan = await planOf(sql);
    expect(plan).toContain(expected);
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

describe("the manual drop file", () => {
  it("holds the same statements as migration 0024", () => {
    expect(splitSqlStatements(manualDropSql)).toEqual(splitSqlStatements(dropIndexesSql));
  });
});
