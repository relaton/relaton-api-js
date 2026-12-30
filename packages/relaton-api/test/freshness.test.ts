import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import { createApp } from "../src/app";
import { FRESHNESS_SLA, freshnessProblems, type FreshnessFlavor } from "../src/lib/freshness";
import { splitSqlStatements } from "./split-sql";

const NOW = new Date("2026-12-30T12:00:00Z");

function flavor(flavor: string, indexed_at: string, last_modified: string | null = null, ingest = true): FreshnessFlavor {
  return { flavor, indexed_at, last_modified, ingest };
}

describe("freshnessProblems (relaton-api-js#358)", () => {
  it("passes a flavor indexed within the SLA of a recent dataset commit", () => {
    expect(freshnessProblems([
      flavor("iso", "2026-12-30T06:00:00Z", "2026-12-29"),
      flavor("gb", "2026-12-30T04:00:00Z", null),
    ], NOW)).toEqual([]);
  });

  it("flags an index older than the age SLA", () => {
    const problems = freshnessProblems([flavor("gb", "2026-12-28T00:00:00Z", "2026-12-24")], NOW);
    expect(problems.map((p) => `${p.flavor}:${p.problem}`)).toContain("gb:age");
    expect(problems.find((p) => p.problem === "age")?.hours).toBeGreaterThan(FRESHNESS_SLA.age_hours);
  });

  it("flags an index that lags the dataset's last_modified beyond the lag SLA", () => {
    const problems = freshnessProblems([
      flavor("iso", "2026-12-30T11:00:00Z", "2026-12-29"),
      // indexed weeks after the dataset's last commit
      flavor("bsi", "2026-12-30T11:00:00Z", "2026-12-01", true),
    ], NOW);
    expect(problems.map((p) => `${p.flavor}:${p.problem}`)).toEqual(["bsi:lag"]);
  });

  it("skips retired datasets (ingest: false)", () => {
    expect(freshnessProblems([flavor("ids", "2025-01-01T00:00:00Z", "2025-01-01", false)], NOW)).toEqual([]);
  });

  it("skips a row whose indexed_at does not parse", () => {
    expect(freshnessProblems([flavor("x", "not a date", "2026-12-29")], NOW)).toEqual([]);
  });
});

describe("GET /admin/freshness", () => {
  beforeAll(async () => {
    await env.DB.batch(splitSqlStatements(schemaSql).map((s) => env.DB.prepare(s)));
    await env.DB.batch(splitSqlStatements(storageV2Sql).map((s) => env.DB.prepare(s)));
  });

  it("requires the admin token", async () => {
    const res = await createApp({}).request("http://localhost/admin/freshness", {}, env);
    expect(res.status).toBe(403);
  });

  it("reports the freshness problems of the ingest-enabled flavors", async () => {
    const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN ?? "";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR REPLACE INTO flavors_v2 (flavor, repo, last_modified, indexed_at, doc_count) VALUES ('stale', 'relaton/relaton-data-stale', '2020-01-01', '2020-01-02T00:00:00Z', 1)",
      ),
      env.DB.prepare(
        "INSERT OR REPLACE INTO flavors_v2 (flavor, repo, last_modified, indexed_at, doc_count) VALUES ('retired', 'relaton/relaton-data-retired', '2020-01-01', '2020-01-02T00:00:00Z', 1)",
      ),
      env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('ingest:retired', 'false')"),
    ]);
    const res = await createApp({}).request(
      "http://localhost/admin/freshness",
      { headers: { Authorization: `Bearer ${token}` } },
      env,
    );
    expect(res.status).toBe(200);
    const body = await res.json<{
      ok: boolean;
      flavors: number;
      sla: { lag_hours: number; age_hours: number };
      problems: Array<{ flavor: string; problem: string }>;
    }>();
    expect(body.ok).toBe(false);
    expect(body.problems.map((p) => `${p.flavor}:${p.problem}`)).toContain("stale:age");
    expect(body.problems.some((p) => p.flavor === "retired")).toBe(false);
    expect(body.sla).toEqual(FRESHNESS_SLA);
  });
});
