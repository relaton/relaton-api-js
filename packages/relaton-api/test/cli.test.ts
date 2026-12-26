import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWranglerConfig, __cli } from "../bin/relaton-api.mjs";

// The CLI runs in Node, not in the workerd pool this suite boots; only its
// process handle is touched here.
declare const process: {
  env: Record<string, string | undefined>;
  exit(code?: number): never;
};

const { apiBase, adminToken, reconcile, renderSqlStatement, sqliteLiteral } = __cli;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("buildWranglerConfig", () => {
  it("generates bindings, vars and a custom-domain route from the config", () => {
    process.env.CF_ACCOUNT_ID = "acct-123";
    const cfg = buildWranglerConfig({
      name: "my-sdo-api",
      cloudflare: {
        account_id: "env:CF_ACCOUNT_ID",
        zone: "example-sdo.org",
        domain: "api.example-sdo.org",
        database_id: "d1-uuid",
      },
      cache: { edge: true },
    });

    expect(cfg.name).toBe("my-sdo-api");
    expect(cfg.main).toBe("src/index.ts");
    expect(cfg.account_id).toBe("acct-123");
    expect(cfg.routes).toEqual([{ pattern: "api.example-sdo.org", custom_domain: true }]);
    expect(cfg.d1_databases).toEqual([
      { binding: "DB", database_name: "my-sdo-api", database_id: "d1-uuid" },
    ]);
    expect(cfg.r2_buckets).toEqual([{ binding: "BUCKET", bucket_name: "my-sdo-api-data" }]);
    const vars = JSON.parse(cfg.vars.API_CONFIG);
    expect(vars).toEqual({ name: "my-sdo-api", cache: { edge: true } });
    expect(cfg.triggers.crons).toEqual(["0 */6 * * *"]);
    delete process.env.CF_ACCOUNT_ID;
  });

  it("omits account/route/database pieces the config does not state", () => {
    const cfg = buildWranglerConfig({ name: "x" });
    expect(cfg.account_id).toBeUndefined();
    expect(cfg.routes).toBeUndefined();
    expect(cfg.d1_databases[0]).not.toHaveProperty("database_id");
    expect(JSON.parse(cfg.vars.API_CONFIG).cache).toEqual({ edge: true });
  });
});

describe("config helpers", () => {
  it("apiBase prefers the override and strips trailing slashes", () => {
    expect(apiBase({ cloudflare: { domain: "api.example.org" } }, "http://localhost:8787/"))
      .toBe("http://localhost:8787");
    expect(apiBase({ cloudflare: { domain: "api.example.org" } })).toBe("https://api.example.org");
  });

  it("adminToken reads the configured env name", () => {
    process.env.MY_TOKEN = "sekrit";
    expect(adminToken({ admin: { token_env: "MY_TOKEN" } })).toBe("sekrit");
    expect(adminToken({}, "MY_TOKEN")).toBe("sekrit");
    delete process.env.MY_TOKEN;
  });
});

// The `wrangler d1 execute --remote --file` import path (relaton-api-js#155):
// a raw NUL byte anywhere in the file ends the import stream and wrangler
// still exits 0, so every statement after it is silently lost. The etsi
// legs of 2026-11-12 lost their tail to one abstract carrying a literal NUL.
describe("the D1 import file has no NUL bytes", () => {
  it("strips a NUL from a bound string", () => {
    expect(sqliteLiteral("durin\u0000g")).toBe("'during'");
    expect(sqliteLiteral("a\u0000b\u0000c")).toBe("'abc'");
    expect(sqliteLiteral("durin\u0000g")).not.toContain("\u0000");
  });

  it("keeps quoting, numbers, booleans and NULL as SQLite literals", () => {
    expect(sqliteLiteral("O'Hara")).toBe("'O''Hara'");
    expect(sqliteLiteral(42)).toBe("42");
    expect(sqliteLiteral(NaN)).toBe("NULL");
    expect(sqliteLiteral(true)).toBe("1");
    expect(sqliteLiteral(null)).toBe("NULL");
    expect(sqliteLiteral(undefined)).toBe("NULL");
  });

  it("renders an ingest statement (bare ? binds) with no NUL and the trailing semicolon", () => {
    const st = { sql: "INSERT INTO t (v) VALUES (?)", binds: ["durin\u0000g"] };
    expect(renderSqlStatement(st)).toBe("INSERT INTO t (v) VALUES ('during');");
  });

  it("renders a numbered statement (?N binds) with no NUL", () => {
    const st = { sql: "UPDATE t SET v = ?2 WHERE k = ?1", binds: ["k", "dur\u0000ing"] };
    expect(renderSqlStatement(st)).toBe("UPDATE t SET v = 'during' WHERE k = 'k';");
  });

  it("fails the wave when a NUL is baked into the SQL text instead of letting wrangler drop the rest", () => {
    // sqliteLiteral strips binds; a NUL in the statement text is the case the
    // guard exists for - throw, so the dump exits non-zero before importing.
    const st = { sql: "INSERT INTO t (v) VALUES ('durin\u0000g')", binds: [] };
    expect(() => renderSqlStatement(st)).toThrow(/NUL/);
  });
});
