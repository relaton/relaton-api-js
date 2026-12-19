import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWranglerConfig, __cli } from "../bin/relaton-api.mjs";

// The CLI runs in Node, not in the workerd pool this suite boots; only its
// process handle is touched here.
declare const process: {
  env: Record<string, string | undefined>;
  exit(code?: number): never;
};

const { apiBase, adminToken, reconcile } = __cli;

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
