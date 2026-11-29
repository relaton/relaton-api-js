import { describe, expect, it, vi } from "vitest";
import {
  stripJsonc,
  laneOf,
  patchSettings,
  pickPair,
  promote,
  arm,
  renderConfig,
  setState,
  type CfBinding,
  type CfDatabase,
  type CfSettings,
} from "../src/lib/flip";

const LIVE: CfDatabase = { uuid: "aaaa-1111", name: "api-relaton-org" };
const SHADOW: CfDatabase = { uuid: "bbbb-2222", name: "api-relaton-org-shadow" };

function settingsWith(dbId: string, bluegreen: string, extra: CfBinding[] = []): CfSettings {
  return {
    bindings: [
      { type: "d1", name: "DB", id: dbId, database_name: "whatever" },
      { type: "plain_text", name: "LIVE_DB_ID", text: dbId },
      { type: "plain_text", name: "BLUEGREEN", text: bluegreen },
      { type: "ai", name: "AI" },
      { type: "r2_bucket", name: "BUCKET", bucket_name: "relaton-api-data" },
      ...extra,
    ],
  };
}

/** A fake CF API over an in-memory settings cell, recording PUT bodies. */
function fakeApi(initial: CfSettings) {
  const settings: { current: CfSettings } = { current: initial };
  const puts: CfSettings[] = [];
  const queries: Array<{ dbId: string; sql: string }> = [];
  const api = vi.fn(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
    if (path === "/accounts/acct/d1/database") {
      return [LIVE, SHADOW, { uuid: "cccc-3333", name: "events-relaton-org" }];
    }
    if (path === `/accounts/acct/workers/scripts/api-relaton-org/settings`) {
      if (opts.method === "PUT") {
        const next = opts.body as CfSettings;
        puts.push(next);
        settings.current = next;
        return next;
      }
      return settings.current;
    }
    const q = path.match(/^\/accounts\/acct\/d1\/database\/([^/]+)\/query$/);
    if (q) {
      queries.push({ dbId: q[1]!, sql: (opts.body as { sql: string }).sql });
      const rows =
        q[1] === LIVE.uuid
          ? [
              { flavor: "iso", n: 10 },
              { flavor: "itu", n: 5 },
            ]
          : [
              { flavor: "iso", n: 10 },
              { flavor: "itu", n: 6 },
            ];
      return [{ results: rows }];
    }
    throw new Error(`unexpected path: ${path}`);
  });
  return { api, settings, puts, queries };
}

const env = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "tok" };

describe("pickPair", () => {
  it("selects exactly the live/shadow pair", () => {
    const dbs = [LIVE, { uuid: "x", name: "events-relaton-org" }, SHADOW];
    expect(pickPair(dbs)).toEqual([LIVE, SHADOW]);
  });
  it("refuses when the shadow is missing", () => {
    expect(() => pickPair([LIVE])).toThrow(/pair/);
  });
});

describe("laneOf", () => {
  it("splits live and dark by the binding", () => {
    const lane = laneOf(settingsWith(LIVE.uuid, "off"), [LIVE, SHADOW]);
    expect(lane).toEqual({
      live_name: "api-relaton-org",
      live_id: LIVE.uuid,
      dark_name: "api-relaton-org-shadow",
      dark_id: SHADOW.uuid,
      bluegreen: "off",
    });
  });
  it("refuses a binding outside the pair", () => {
    expect(() => laneOf(settingsWith("zzzz-9999", "off"), [LIVE, SHADOW])).toThrow(/not one of the pair/);
  });
});

describe("stripJsonc", () => {
  it("drops line comments but keeps them inside strings", () => {
    const raw = `{
  // a note
  "url": "https://example.com/x",
  "name": "a // b"
}`;
    expect(JSON.parse(stripJsonc(raw))).toEqual({
      url: "https://example.com/x",
      name: "a // b",
    });
  });
});

describe("patchSettings", () => {
  it("swaps only the DB binding and state vars", () => {
    const next = patchSettings(settingsWith(LIVE.uuid, "armed"), { dbId: SHADOW.uuid });
    expect(next.bindings.find((b) => b.name === "DB")!.id).toBe(SHADOW.uuid);
    expect(next.bindings.find((b) => b.name === "LIVE_DB_ID")!.text).toBe(SHADOW.uuid);
    expect(next.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("armed");
    expect(next.bindings.find((b) => b.type === "ai")).toEqual({ type: "ai", name: "AI" });
  });
});

describe("patchSettings", () => {
  it("adds the state vars when the worker predates them", () => {
    const legacy: CfSettings = {
      bindings: [
        { type: "d1", name: "DB", id: LIVE.uuid },
        { type: "ai", name: "AI" },
      ],
    };
    const next = patchSettings(legacy, { dbId: SHADOW.uuid, bluegreen: "arming" });
    expect(next.bindings.find((b) => b.name === "LIVE_DB_ID")!.text).toBe(SHADOW.uuid);
    expect(next.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("arming");
    expect(next.bindings.find((b) => b.type === "ai")).toEqual({ type: "ai", name: "AI" });
  });
});

describe("promote", () => {
  it("refuses while not armed", async () => {
    const { api } = fakeApi(settingsWith(LIVE.uuid, "off"));
    await expect(promote({ requireArmed: true, fetchApi: api }, env)).rejects.toThrow(/refusing to promote/);
    expect(api).not.toHaveBeenCalledWith(
      "/accounts/acct/workers/scripts/api-relaton-org/settings",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("atomically promotes the dark side when armed", async () => {
    const { api, settings, puts } = fakeApi(settingsWith(LIVE.uuid, "armed"));
    const r = await promote({ requireArmed: true, fetchApi: api }, env);
    expect(r).toEqual({
      promoted: "api-relaton-org-shadow",
      previous_live: "api-relaton-org",
      bluegreen: "armed",
    });
    expect(puts).toHaveLength(1);
    expect(puts[0]!.bindings.find((b) => b.name === "DB")!.id).toBe(SHADOW.uuid);
    // The in-memory settings moved too, so a second promote flips back.
    const again = await promote({ requireArmed: true, fetchApi: api }, env);
    expect(again.promoted).toBe("api-relaton-org");
    expect(settings.current.bindings.find((b) => b.name === "DB")!.id).toBe(LIVE.uuid);
  });
});

describe("arm", () => {
  it("refuses from off", async () => {
    const { api } = fakeApi(settingsWith(LIVE.uuid, "off"));
    await expect(arm({ requireArming: true, fetchApi: api }, env)).rejects.toThrow(/refusing to arm/);
    expect(api).not.toHaveBeenCalledWith(
      "/accounts/acct/workers/scripts/api-relaton-org/settings",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  // The live database is a sweep behind the shadow during arming, so the
  // gate tolerates fresher shadow counts (16 vs 15 here) but refuses a
  // partial shadow.
  it("arms when the shadow covers live's flavors", async () => {
    const { api, puts } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    const r = await arm({ requireArming: true, fetchApi: api }, env);
    expect(r).toEqual({ armed: true, flavors: 2, shadow_total: 16, live_total: 15 });
    expect(puts).toHaveLength(1);
    expect(puts[0]!.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("armed");
    // arming leaves the binding untouched
    expect(puts[0]!.bindings.find((b) => b.name === "DB")!.id).toBe(LIVE.uuid);
  });

  it("refuses a shadow missing a live flavor, without a PUT", async () => {
    const { api, puts } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    api.mockImplementation(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
      if (path === "/accounts/acct/d1/database") {
        return [LIVE, SHADOW];
      }
      if (path.endsWith("/settings")) {
        if (opts.method === "PUT") {
          const next = opts.body as CfSettings;
          puts.push(next);
          return next;
        }
        return settingsWith(LIVE.uuid, "arming");
      }
      const q = path.match(/^\/accounts\/acct\/d1\/database\/([^/]+)\/query$/);
      if (q) {
        const rows =
          q[1] === LIVE.uuid
            ? [
                { flavor: "iso", n: 10 },
                { flavor: "itu", n: 5 },
              ]
            : [{ flavor: "iso", n: 10 }];
        return [{ results: rows }];
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await expect(arm({ requireArming: true, fetchApi: api }, env)).rejects.toThrow(/missing flavors/);
    expect(puts).toHaveLength(0);
  });

  it("refuses a catastrophically partial shadow, without a PUT", async () => {
    const { api, puts } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    api.mockImplementation(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
      if (path === "/accounts/acct/d1/database") {
        return [LIVE, SHADOW];
      }
      if (path.endsWith("/settings")) {
        if (opts.method === "PUT") {
          const next = opts.body as CfSettings;
          puts.push(next);
          return next;
        }
        return settingsWith(LIVE.uuid, "arming");
      }
      const q = path.match(/^\/accounts\/acct\/d1\/database\/([^/]+)\/query$/);
      if (q) {
        const rows =
          q[1] === LIVE.uuid
            ? [
                { flavor: "iso", n: 10 },
                { flavor: "itu", n: 5 },
              ]
            : [
                { flavor: "iso", n: 10 },
                { flavor: "itu", n: 1 },
              ];
        return [{ results: rows }];
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await expect(arm({ requireArming: true, fetchApi: api }, env)).rejects.toThrow(/partial shadow/);
    expect(puts).toHaveLength(0);
  });
});

describe("setState", () => {
  it("clears degraded back to armed", async () => {
    const { api, settings, puts } = fakeApi(settingsWith(SHADOW.uuid, "degraded"));
    await setState("armed", { fetchApi: api }, env);
    expect(puts).toHaveLength(1);
    // The binding id is carried through untouched.
    expect(puts[0]!.bindings.find((b) => b.name === "DB")!.id).toBe(SHADOW.uuid);
    expect(settings.current.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("armed");
  });
});

describe("renderConfig", () => {
  it("ships the live binding and state vars", async () => {
    const writes = new Map<string, string>();
    const io = {
      readFileSync: () =>
        stripJsonc(`{
          "name": "api-relaton-org",
          // binding fact lives in script settings
          "d1_databases": [{ "binding": "DB", "database_name": "api-relaton-org", "database_id": "committed" }],
          "vars": { "API_VERSION": "3.0.0" }
        }`),
      writeFileSync: (p: string, data: string) => void writes.set(p, data),
    };
    const { api } = fakeApi(settingsWith(SHADOW.uuid, "armed"));
    const lane = await renderConfig("wrangler.jsonc", "wrangler.deploy.jsonc", { io, fetchApi: api }, env);
    expect(lane.live_id).toBe(SHADOW.uuid);
    expect(lane.config_target).toBe("api-relaton-org-shadow");
    const out = JSON.parse(writes.get("wrangler.deploy.jsonc")!);
    expect(out.d1_databases.find((b: { binding: string }) => b.binding === "DB").database_id).toBe(SHADOW.uuid);
    expect(out.vars.LIVE_DB_ID).toBe(SHADOW.uuid);
    expect(out.vars.BLUEGREEN).toBe("armed");
    expect(out.vars.API_VERSION).toBe("3.0.0");
  });
});
