import { describe, expect, it, vi } from "vitest";
import {
  laneOf,
  patchSettings,
  pickPair,
  promote,
  arm,
  renderConfig,
  setState,
  stripJsonc,
  type CfBinding,
  type CfDatabase,
  type CfSettings,
  type DeployFn,
  type FlipIo,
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

/** A fake CF API over an in-memory settings cell, recording queries. */
function fakeApi(initial: CfSettings) {
  const settings: { current: CfSettings } = { current: initial };
  const api = vi.fn(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
    if (path === "/accounts/acct/d1/database") {
      return [LIVE, SHADOW, { uuid: "cccc-3333", name: "events-relaton-org" }];
    }
    if (path === "/accounts/acct/workers/scripts/api-relaton-org/settings") {
      return settings.current;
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
              { flavor: "itu", n: 6 },
            ];
      return [{ results: rows }];
    }
    throw new Error(`unexpected path: ${path}`);
  });
  return { api, settings };
}

const env = { CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_API_TOKEN: "tok" };

/**
 * A deploy callback wired the way the CLI is: io writes capture the
 * emitted config, and "deploying" applies the emitted binding + vars to
 * the fake settings cell so the post-deploy verification reads pass.
 */
function fakeDeploy(cell: { current: CfSettings }) {
  const writes = new Map<string, string>();
  const io: FlipIo = {
    readFileSync: () =>
      stripJsonc(`{
        "name": "api-relaton-org",
        // binding fact lives in script settings
        "d1_databases": [{ "binding": "DB", "database_name": "api-relaton-org", "database_id": "committed" }],
        "vars": { "API_VERSION": "3.0.0" }
      }`),
    writeFileSync: (p: string, data: string) => void writes.set(p, data),
  };
  const deployed: string[] = [];
  const deploy: DeployFn = async (configPath) => {
    deployed.push(configPath);
    const cfg = JSON.parse(writes.get(configPath)!);
    const db = cfg.d1_databases.find((b: { binding: string }) => b.binding === "DB");
    const liveVar = cfg.vars.LIVE_DB_ID;
    const stateVar = cfg.vars.BLUEGREEN;
    cell.current = {
      ...cell.current,
      bindings: cell.current.bindings.map((b) => {
        if (b.type === "d1" && b.name === "DB") return { ...b, id: db.database_id };
        if (b.type === "plain_text" && b.name === "LIVE_DB_ID") return { ...b, text: liveVar };
        if (b.type === "plain_text" && b.name === "BLUEGREEN") return { ...b, text: stateVar };
        return b;
      }),
    };
  };
  const writeOpts = { deploy, io, srcPath: "wrangler.jsonc", dstPath: "wrangler.flip.jsonc" };
  return { writes, deployed, writeOpts };
}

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
    expect(() => laneOf(settingsWith("zzzz-9999", "off"), [LIVE, SHADOW])).toThrow(
      /not one of the pair/,
    );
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

describe("promote", () => {
  it("refuses while not armed and never deploys", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "off"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(promote({ requireArmed: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /refusing to promote/,
    );
    expect(deployed).toHaveLength(0);
    expect(settings.current.bindings.find((b) => b.name === "DB")!.id).toBe(LIVE.uuid);
  });

  it("promotes the dark side via a deployed patched config", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "armed"));
    const { writeOpts, writes, deployed } = fakeDeploy(settings);
    const r = await promote({ requireArmed: true, fetchApi: api, ...writeOpts }, env);
    expect(r).toEqual({
      promoted: "api-relaton-org-shadow",
      previous_live: "api-relaton-org",
      bluegreen: "armed",
    });
    expect(deployed).toEqual(["wrangler.flip.jsonc"]);
    // The shipped config names the dark database and carries the state vars.
    const shipped = JSON.parse(writes.get("wrangler.flip.jsonc")!);
    expect(
      shipped.d1_databases.find((b: { binding: string }) => b.binding === "DB").database_id,
    ).toBe(SHADOW.uuid);
    expect(shipped.vars.BLUEGREEN).toBe("armed");
    // And the settings cell moved, so a second promote flips back.
    const again = await promote({ requireArmed: true, fetchApi: api, ...writeOpts }, env);
    expect(again.promoted).toBe("api-relaton-org");
    expect(settings.current.bindings.find((b) => b.name === "DB")!.id).toBe(LIVE.uuid);
  });

  it("fails loudly when the deploy leaves the settings unchanged", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "armed"));
    const io: FlipIo = {
      readFileSync: () => JSON.stringify({ d1_databases: [{ binding: "DB", database_id: "committed" }] }),
      writeFileSync: () => {},
    };
    const deploy: DeployFn = async () => {};
    await expect(
      promote({ requireArmed: true, fetchApi: api, deploy, io, srcPath: "w", dstPath: "o" }, env),
    ).rejects.toThrow(/did not take/);
  }, 15000);
});

describe("arm", () => {
  it("refuses from off", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "off"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /refusing to arm/,
    );
    expect(deployed).toHaveLength(0);
  });

  // The live database is a sweep behind the shadow during arming, so the
  // gate tolerates fresher shadow counts (16 vs 15 here) but refuses a
  // partial shadow.
  it("arms when the shadow covers live's flavors", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    const r = await arm({ requireArming: true, fetchApi: api, ...writeOpts }, env);
    expect(r).toEqual({ armed: true, flavors: 2, shadow_total: 16, live_total: 15 });
    expect(deployed).toEqual(["wrangler.flip.jsonc"]);
    expect(settings.current.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("armed");
    // arming leaves the binding untouched
    expect(settings.current.bindings.find((b) => b.name === "DB")!.id).toBe(LIVE.uuid);
  });

  it("refuses a shadow missing a live flavor, without a deploy", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    api.mockImplementation(async (path: string) => {
      if (path === "/accounts/acct/d1/database") return [LIVE, SHADOW];
      if (path.endsWith("/settings")) return settings.current;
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
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /missing flavors/,
    );
    expect(deployed).toHaveLength(0);
  });

  it("refuses a catastrophically partial shadow, without a deploy", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    api.mockImplementation(async (path: string) => {
      if (path === "/accounts/acct/d1/database") return [LIVE, SHADOW];
      if (path.endsWith("/settings")) return settings.current;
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
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(/partial shadow/);
    expect(deployed).toHaveLength(0);
  });
});

describe("setState", () => {
  it("clears degraded back to armed via deploy, binding untouched", async () => {
    const { api, settings } = fakeApi(settingsWith(SHADOW.uuid, "degraded"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    await setState("armed", { fetchApi: api, ...writeOpts }, env);
    expect(deployed).toEqual(["wrangler.flip.jsonc"]);
    expect(settings.current.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("armed");
    expect(settings.current.bindings.find((b) => b.name === "DB")!.id).toBe(SHADOW.uuid);
  });
});

describe("renderConfig", () => {
  it("ships the live binding and state vars", async () => {
    const writes = new Map<string, string>();
    const io: FlipIo = {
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
