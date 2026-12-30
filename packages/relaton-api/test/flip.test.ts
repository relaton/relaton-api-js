import { describe, expect, it, vi } from "vitest";
import {
  laneOf,
  patchSettings,
  pickPair,
  promote,
  arm,
  deployWorker,
  diff,
  getStatus,
  probe,
  renderConfig,
  setState,
  StaleCheckoutError,
  stripJsonc,
  parseArmWaivers,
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

const HEALTHY_SEARCH = { search_rows: 1500, fts_rows: 1500, trigram_rows: 1500, triggers: 6 };

const isSearchHealthQuery = (body: unknown) =>
  String((body as { sql?: string } | undefined)?.sql ?? "").includes("documents_search_fts_docsize");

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
    if (q && isSearchHealthQuery(opts.body)) return [{ results: [HEALTHY_SEARCH] }];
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
  it("accepts the single live database once the shadow is retired", () => {
    const dbs = [LIVE, { uuid: "x", name: "events-relaton-org" }];
    expect(pickPair(dbs)).toEqual([LIVE]);
  });
  it("refuses when no api-relaton-org database exists", () => {
    expect(() => pickPair([{ uuid: "x", name: "events-relaton-org" }])).toThrow(/api-relaton-org/);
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
  it("reports no dark database in single-database mode", () => {
    const lane = laneOf(settingsWith(LIVE.uuid, "off"), [LIVE]);
    expect(lane).toEqual({
      live_name: "api-relaton-org",
      live_id: LIVE.uuid,
      dark_name: null,
      dark_id: null,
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
    expect(r).toEqual({ armed: true, flavors: 2, shadow_total: 16, live_total: 15, waived: [] });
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

  // A busy database is transient (relaton-api-js#213: the d1-diff probe
  // died on a 429): the query lane retries the burst and succeeds.
  it("retries a D1 burst and converges", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    let bursts = 0;
    api.mockImplementation(async (path: string, opts: { body?: unknown } = {}) => {
      if (path === "/accounts/acct/d1/database") return [LIVE, SHADOW];
      if (path.endsWith("/settings")) return settings.current;
      if (path.includes("/query") && isSearchHealthQuery(opts.body)) return [{ results: [HEALTHY_SEARCH] }];
      if (path.includes("/query")) {
        if (bursts < 2) {
          bursts++;
          throw new Error(
            "CF API request failed (429): [{\"code\":7429,\"message\":\"D1 DB is overloaded. Too many resources consumed within a 10 second window.\"}]",
          );
        }
        return [{ results: [{ flavor: "iso", n: 10 }] }];
      }
      throw new Error(`unexpected path: ${path}`);
    });
    const r = await arm(
      { requireArming: true, fetchApi: api, retryDelaysMs: [0, 0], ...writeOpts },
      env,
    );
    expect(r.armed).toBe(true);
    expect(bursts).toBe(2);
    expect(deployed).toEqual(["wrangler.flip.jsonc"]);
  });

  it("propagates non-burst query errors immediately", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "arming"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    api.mockImplementation(async (path: string) => {
      if (path === "/accounts/acct/d1/database") return [LIVE, SHADOW];
      if (path.endsWith("/settings")) return settings.current;
      if (path.includes("/query")) {
        throw new Error("CF API request failed (400): [{\"message\":\"bad sql\"}]");
      }
      throw new Error(`unexpected path: ${path}`);
    });
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /bad sql/,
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
                { flavor: "iso", n: 100 },
                { flavor: "itu", n: 50 },
              ]
            : [
                { flavor: "iso", n: 100 },
                { flavor: "itu", n: 10 },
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

  it("targets the dark member with shadow after a promotion", async () => {
    const writes = new Map<string, string>();
    const io: FlipIo = {
      readFileSync: () =>
        `{ "d1_databases": [{ "binding": "DB", "database_name": "api-relaton-org", "database_id": "committed" }] }`,
      writeFileSync: (p: string, data: string) => void writes.set(p, data),
    };
    const { api } = fakeApi(settingsWith(SHADOW.uuid, "armed"));
    const lane = await renderConfig(
      "wrangler.jsonc",
      "wrangler.deploy.jsonc",
      { shadow: true, io, fetchApi: api },
      env,
    );
    expect(lane.config_target).toBe(LIVE.name);
    const out = JSON.parse(writes.get("wrangler.deploy.jsonc")!);
    expect(out.d1_databases.find((b: { binding: string }) => b.binding === "DB").database_id).toBe(LIVE.uuid);
    expect(out.vars.LIVE_DB_ID).toBe(SHADOW.uuid);
  });
});

type TableCounts = Record<string, Record<string, number>>;


function tableApi(
  initial: CfSettings,
  counts: Record<string, TableCounts>,
  lookups: Record<string, Record<string, Record<string, string>>> = {},
  searchByDb: Record<string, typeof HEALTHY_SEARCH> = {},
) {
  const settings: { current: CfSettings } = { current: initial };
  const queries: { db: string; sql: string; params?: unknown[] }[] = [];
  const api = vi.fn(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
    if (path === "/accounts/acct/d1/database") return [LIVE, SHADOW];
    if (path.endsWith("/settings")) return settings.current;
    const q = path.match(/^\/accounts\/acct\/d1\/database\/([^/]+)\/query$/);
    if (q) {
      const db = q[1]!;
      const { sql, params } = opts.body as { sql: string; params?: unknown[] };
      queries.push({ db, sql, params });
      if (params?.length) {
        const table = sql.includes("JOIN doc_keys")
          ? "doc_keys"
          : sql.includes("JOIN identifiers")
            ? "identifiers"
            : "documents_v2";
        const hit = lookups[db]?.[table]?.[String(params[0])];
        return [{ results: hit ? [{ document: hit }] : [] }];
      }
      if (isSearchHealthQuery(opts.body)) return [{ results: [searchByDb[db] ?? HEALTHY_SEARCH] }];
      const table = sql.match(/FROM (doc_keys|identifiers|document_realizations|documents_v2)/)![1]!;
      const byFlavor = counts[db]?.[table] ?? {};
      return [{ results: Object.entries(byFlavor).map(([flavor, n]) => ({ flavor, n })) }];
    }
    throw new Error(`unexpected path: ${path}`);
  });
  return { api, settings, queries };
}

const fullCounts = (iso: number, itu: number): TableCounts => ({
  documents_v2: { iso, itu },
  doc_keys: { iso, itu },
  identifiers: { iso: iso * 2, itu: itu * 2 },
  document_realizations: { iso, itu },
});

const supersededLive = (): TableCounts => ({
  documents_v2: { iso: 100, ids: 40 },
  doc_keys: { iso: 100, ids: 40 },
  identifiers: { iso: 200, ids: 41 },
  document_realizations: { iso: 100, ids: 40, rfcs: 30 },
});
const sweptDark = (): TableCounts => ({
  documents_v2: { iso: 100 },
  doc_keys: { iso: 100 },
  identifiers: { iso: 200 },
  document_realizations: { iso: 100 },
});

describe("parseArmWaivers", () => {
  it("reads whole-flavor and flavor:table waivers", () => {
    expect(parseArmWaivers("ids, rfcs:document_realizations")).toEqual([
      { flavor: "ids" },
      { flavor: "rfcs", table: "document_realizations" },
    ]);
  });

  it("rejects a table the gate does not count", () => {
    expect(() => parseArmWaivers("rfcs:titles")).toThrow(/unknown table "titles"/);
  });

  it("rejects an empty waiver", () => {
    expect(() => parseArmWaivers("ids,,rfcs")).toThrow(/empty waiver/);
  });
});

describe("arm waivers", () => {
  it("still refuses a superseded live-only flavor without a waiver", async () => {
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "arming"), {
      [SHADOW.uuid]: supersededLive(),
      [LIVE.uuid]: sweptDark(),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /missing flavors live holds: ids/,
    );
    expect(deployed).toHaveLength(0);
  });

  it("arms past the named gaps and reports each waived row", async () => {
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "arming"), {
      [SHADOW.uuid]: supersededLive(),
      [LIVE.uuid]: sweptDark(),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    const r = await arm(
      {
        requireArming: true,
        fetchApi: api,
        waive: parseArmWaivers("ids,rfcs:document_realizations"),
        ...writeOpts,
      },
      env,
    );
    expect(r.armed).toBe(true);
    expect(r.waived).toEqual([
      { table: "documents_v2", flavor: "ids", live: 40, dark: 0 },
      { table: "doc_keys", flavor: "ids", live: 40, dark: 0 },
      { table: "identifiers", flavor: "ids", live: 41, dark: 0 },
      { table: "document_realizations", flavor: "ids", live: 40, dark: 0 },
      { table: "document_realizations", flavor: "rfcs", live: 30, dark: 0 },
    ]);
    expect(deployed).toEqual(["wrangler.flip.jsonc"]);
  });

  it("does not let a table waiver cover the flavor's other tables", async () => {
    const live = supersededLive();
    live.doc_keys = { ...live.doc_keys, rfcs: 30 };
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "arming"), {
      [SHADOW.uuid]: live,
      [LIVE.uuid]: sweptDark(),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(
      arm(
        {
          requireArming: true,
          fetchApi: api,
          waive: parseArmWaivers("ids,rfcs:document_realizations"),
          ...writeOpts,
        },
        env,
      ),
    ).rejects.toThrow(/partial shadow, refusing to arm: doc_keys rfcs 0\/30/);
    expect(deployed).toHaveLength(0);
  });

  it("accepts a waiver for a small live-only flavor below the shortfall tolerance", async () => {
    const live = sweptDark();
    live.documents_v2 = { ...live.documents_v2, rfcsubseries: 4 };
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "arming"), {
      [SHADOW.uuid]: live,
      [LIVE.uuid]: sweptDark(),
    });
    const { writeOpts } = fakeDeploy(settings);
    const r = await arm(
      { requireArming: true, fetchApi: api, waive: parseArmWaivers("rfcsubseries"), ...writeOpts },
      env,
    );
    expect(r.waived).toEqual([{ table: "documents_v2", flavor: "rfcsubseries", live: 4, dark: 0 }]);
  });

  it("refuses a waiver that matches no gap, so a stale waiver cannot hide a later one", async () => {
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "arming"), {
      [SHADOW.uuid]: supersededLive(),
      [LIVE.uuid]: sweptDark(),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(
      arm(
        {
          requireArming: true,
          fetchApi: api,
          waive: parseArmWaivers("ids,rfcs:document_realizations,iso"),
          ...writeOpts,
        },
        env,
      ),
    ).rejects.toThrow(/waiver matches no gap: iso/);
    expect(deployed).toHaveLength(0);
  });
});

describe("arm coverage of realizations", () => {
  it("refuses a dark side whose realizations a skipped wave left empty", async () => {
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "arming"), {
      [SHADOW.uuid]: fullCounts(100, 50),
      [LIVE.uuid]: { ...fullCounts(100, 50), document_realizations: { iso: 100 } },
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /partial shadow, refusing to arm: document_realizations itu 0\/50/,
    );
    expect(deployed).toHaveLength(0);
  });

  it("arms when the dark realizations cover live", async () => {
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "arming"), {
      [SHADOW.uuid]: fullCounts(100, 50),
      [LIVE.uuid]: fullCounts(100, 50),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    const r = await arm({ requireArming: true, fetchApi: api, ...writeOpts }, env);
    expect(r.armed).toBe(true);
    expect(deployed).toEqual(["wrangler.flip.jsonc"]);
  });
});

describe("diff", () => {
  it("reports the flavors where the dark lookup tables lag live", async () => {
    const { api } = tableApi(settingsWith(SHADOW.uuid, "armed"), {
      [SHADOW.uuid]: fullCounts(10, 5),
      [LIVE.uuid]: { ...fullCounts(10, 5), doc_keys: { iso: 4, itu: 5 } },
    });
    const r = await diff({ fetchApi: api }, env);
    expect(r.live).toBe("api-relaton-org-shadow");
    expect(r.dark).toBe("api-relaton-org");
    expect(r.drift).toEqual([{ table: "doc_keys", flavor: "iso", live: 10, dark: 4 }]);
  });

  it("reports a flavor that only one side holds", async () => {
    const { api } = tableApi(settingsWith(SHADOW.uuid, "armed"), {
      [SHADOW.uuid]: fullCounts(10, 5),
      [LIVE.uuid]: { documents_v2: { iso: 10, itu: 5, iana: 3 }, doc_keys: { iso: 10, itu: 5 }, identifiers: { iso: 20, itu: 10 }, document_realizations: { iso: 10, itu: 5 } },
    });
    const r = await diff({ fetchApi: api }, env);
    expect(r.drift).toEqual([{ table: "documents_v2", flavor: "iana", live: 0, dark: 3 }]);
  });

  it("only reads: every query is a SELECT and nothing deploys", async () => {
    const { api, queries } = tableApi(settingsWith(LIVE.uuid, "armed"), {
      [SHADOW.uuid]: fullCounts(10, 5),
      [LIVE.uuid]: fullCounts(10, 5),
    });
    const r = await diff({ fetchApi: api }, env);
    expect(r.drift).toEqual([]);
    expect(queries).toHaveLength(8);
    expect(queries.every((q) => /^SELECT /.test(q.sql))).toBe(true);
  });
});

describe("probe", () => {
  it("runs the route's lookup chain on both databases with bound params", async () => {
    const { api, queries } = tableApi(
      settingsWith(SHADOW.uuid, "armed"),
      {},
      { [LIVE.uuid]: { doc_keys: { "ISO/IEC27001": "ISO/IEC 27001:2022" } } },
    );
    const [r] = await probe(["ISO/IEC 27001"], { fetchApi: api }, env);
    expect(r).toEqual({
      key: "ISO/IEC 27001",
      live: { name: "api-relaton-org-shadow", exact: null, lookup: null, lookup_unhyphenated: null, docid: null },
      dark: { name: "api-relaton-org", exact: null, lookup: "ISO/IEC 27001:2022", lookup_unhyphenated: "ISO/IEC 27001:2022", docid: null },
    });
    expect(queries.every((q) => /^SELECT /.test(q.sql) && !q.sql.includes("27001"))).toBe(true);
  });

  it("decodes the key, strips hyphens for the last lookup, and reads identifiers by the raw key", async () => {
    const { api } = tableApi(
      settingsWith(LIVE.uuid, "armed"),
      {},
      {
        [LIVE.uuid]: {
          documents_v2: { "RFC 8446": "RFC 8446" },
          doc_keys: { RFC8446: "RFC 8446" },
          identifiers: { "RFC-8446": "RFC 8446" },
        },
      },
    );
    const [r] = await probe(["RFC%2D8446"], { fetchApi: api }, env);
    expect(r!.key).toBe("RFC-8446");
    expect(r!.live).toEqual({
      name: "api-relaton-org",
      exact: null,
      lookup: null,
      lookup_unhyphenated: "RFC 8446",
      docid: "RFC 8446",
    });
  });
});

describe("arm search index gate", () => {
  it("refuses a dark side whose search indexes miss rows or triggers", async () => {
    const { api, settings } = tableApi(
      settingsWith(LIVE.uuid, "arming"),
      { [LIVE.uuid]: fullCounts(1000, 500), [SHADOW.uuid]: fullCounts(1000, 500) },
      {},
      { [SHADOW.uuid]: { search_rows: 1500, fts_rows: 0, trigram_rows: 0, triggers: 0 } },
    );
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      "dark search indexes incomplete, refusing to arm: documents_search_fts 0/1500, documents_search_trigram 0/1500, triggers 0/6",
    );
    expect(deployed).toHaveLength(0);
  });

  it("checks the dark side only, and no waiver skips the check", async () => {
    const { api, settings, queries } = tableApi(
      settingsWith(SHADOW.uuid, "arming"),
      { [SHADOW.uuid]: supersededLive(), [LIVE.uuid]: sweptDark() },
      {},
      { [LIVE.uuid]: { search_rows: 1500, fts_rows: 1500, trigram_rows: 1500, triggers: 5 } },
    );
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(
      arm({ requireArming: true, waive: parseArmWaivers("ids,rfcs"), fetchApi: api, ...writeOpts }, env),
    ).rejects.toThrow(/triggers 5\/6/);
    expect(deployed).toHaveLength(0);
    const searchReads = queries.filter((q) => q.sql.includes("documents_search_fts_docsize"));
    expect(searchReads.map((q) => q.db)).toEqual([LIVE.uuid]);
  });
});

describe("arm per flavor and per lookup table", () => {
  it("arms a fresher dark side within the gate on every table", async () => {
    const { api, settings } = tableApi(settingsWith(LIVE.uuid, "arming"), {
      [LIVE.uuid]: fullCounts(1000, 500),
      [SHADOW.uuid]: { ...fullCounts(1010, 500), doc_keys: { iso: 960, itu: 500 } },
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    const r = await arm({ requireArming: true, fetchApi: api, ...writeOpts }, env);
    expect(r).toEqual({ armed: true, flavors: 2, shadow_total: 1510, live_total: 1500, waived: [] });
    expect(deployed).toHaveLength(1);
  });

  it("tolerates a small flavor that lost a few records upstream", async () => {
    const { api, settings } = tableApi(settingsWith(LIVE.uuid, "arming"), {
      [LIVE.uuid]: fullCounts(1000, 30),
      [SHADOW.uuid]: fullCounts(1000, 27),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await arm({ requireArming: true, fetchApi: api, ...writeOpts }, env);
    expect(deployed).toHaveLength(1);
  });

  it("refuses a flavor drop that the total hides", async () => {
    const { api, settings } = tableApi(settingsWith(LIVE.uuid, "arming"), {
      [LIVE.uuid]: fullCounts(1000, 50),
      [SHADOW.uuid]: fullCounts(1000, 10),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /partial shadow.*documents_v2 itu/,
    );
    expect(deployed).toHaveLength(0);
  });

  it("refuses a shadow whose doc_keys lag although its documents are complete", async () => {
    const { api, settings } = tableApi(settingsWith(LIVE.uuid, "arming"), {
      [LIVE.uuid]: fullCounts(100, 50),
      [SHADOW.uuid]: { ...fullCounts(100, 50), doc_keys: { iso: 50, itu: 50 } },
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /partial shadow.*doc_keys iso/,
    );
    expect(deployed).toHaveLength(0);
  });

  it("compares the dark side to live by the binding, not by the database name", async () => {
    const { api, settings } = tableApi(settingsWith(SHADOW.uuid, "degraded"), {
      [SHADOW.uuid]: fullCounts(100, 50),
      [LIVE.uuid]: fullCounts(100, 10),
    });
    const { writeOpts, deployed } = fakeDeploy(settings);
    await expect(arm({ requireArming: true, fetchApi: api, ...writeOpts }, env)).rejects.toThrow(
      /partial shadow/,
    );
    expect(deployed).toHaveLength(0);
  });
});

/**
 * A fake CF API that also emulates the lane lock row in the meta table of
 * the database named api-relaton-org. `onSleep` runs on each lock wait, so a
 * test can let the holder change the settings and then release the lock.
 */
function lockedApi(initial: CfSettings, holder: string | null) {
  const { api: baseApi, settings } = fakeApi(initial);
  const lock: { value: { owner: string; expires_at: number } | null } = {
    value: holder ? { owner: holder, expires_at: Number.MAX_SAFE_INTEGER } : null,
  };
  const api = vi.fn(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
    const body = opts.body as { sql?: string; params?: string[] } | undefined;
    const sql = body?.sql ?? "";
    if (path === `/accounts/acct/d1/database/${LIVE.uuid}/query` && sql.includes("meta")) {
      const params = body?.params ?? [];
      if (sql.startsWith("INSERT INTO meta")) {
        const next = JSON.parse(params[1]!);
        if (!lock.value || lock.value.expires_at < Number(params[2]) || lock.value.owner === params[3]) lock.value = next;
        return [{ results: [] }];
      }
      if (sql.startsWith("SELECT value FROM meta")) {
        return [{ results: lock.value ? [{ value: JSON.stringify(lock.value) }] : [] }];
      }
      if (sql.startsWith("DELETE FROM meta")) {
        if (lock.value?.owner === params[1]) lock.value = null;
        return [{ results: [] }];
      }
    }
    return baseApi(path, opts);
  });
  return { api, settings, lock };
}

function promotedBy(cell: { current: CfSettings }, dbId: string, bluegreen: string) {
  cell.current = {
    ...cell.current,
    bindings: cell.current.bindings.map((b) => {
      if (b.type === "d1" && b.name === "DB") return { ...b, id: dbId };
      if (b.type === "plain_text" && b.name === "LIVE_DB_ID") return { ...b, text: dbId };
      if (b.type === "plain_text" && b.name === "BLUEGREEN") return { ...b, text: bluegreen };
      return b;
    }),
  };
}

const shaVar = (sha: string): CfBinding => ({ type: "plain_text", name: "DEPLOYED_SHA", text: sha });

describe("lane lock around the settings writers", () => {
  it("a state change reads the lane only after it holds the lock", async () => {
    const { api, settings, lock } = lockedApi(settingsWith(LIVE.uuid, "armed"), "gha:9:ingest");
    const { writeOpts } = fakeDeploy(settings);
    const sleep = async () => {
      promotedBy(settings, SHADOW.uuid, "armed");
      lock.value = null;
    };

    await setState("degraded", { fetchApi: api, ...writeOpts, lockOwner: "local:mac", sleep }, env);

    expect(settings.current.bindings.find((b) => b.name === "DB")!.id).toBe(SHADOW.uuid);
    expect(settings.current.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("degraded");
    expect(lock.value).toBeNull();
  });

  it("a deploy keeps a promote that lands while it waits for the lock", async () => {
    const { api, settings, lock } = lockedApi(settingsWith(LIVE.uuid, "armed"), "gha:9:ingest");
    const { writeOpts, writes } = fakeDeploy(settings);
    let isReleased = false;
    const sleep = async () => {
      promotedBy(settings, SHADOW.uuid, "armed");
      lock.value = null;
      isReleased = true;
    };

    const ownersDuringDeploy: Array<string | undefined> = [];
    const deploy: DeployFn = async (configPath) => {
      ownersDuringDeploy.push(lock.value?.owner);
      await writeOpts.deploy(configPath);
    };

    const lane = await deployWorker({ fetchApi: api, ...writeOpts, deploy, lockOwner: "gha:1:deploy", sleep }, env);

    expect(isReleased).toBe(true);
    expect(ownersDuringDeploy).toEqual(["gha:1:deploy"]);
    expect(lock.value).toBeNull();
    expect(lane.live_id).toBe(SHADOW.uuid);
    const shipped = JSON.parse(writes.get("wrangler.flip.jsonc")!);
    expect(shipped.d1_databases.find((b: { binding: string }) => b.binding === "DB").database_id).toBe(SHADOW.uuid);
  });

  it("promote takes the dark side from the lane it reads under the lock", async () => {
    const { api, settings, lock } = lockedApi(settingsWith(LIVE.uuid, "armed"), "gha:9:deploy");
    const { writeOpts } = fakeDeploy(settings);
    const sleep = async () => {
      promotedBy(settings, SHADOW.uuid, "armed");
      lock.value = null;
    };

    const result = await promote({ requireArmed: true, fetchApi: api, ...writeOpts, lockOwner: "gha:2:ingest", sleep }, env);

    expect(result).toEqual({ promoted: "api-relaton-org", previous_live: "api-relaton-org-shadow", bluegreen: "armed" });
  });

  it("takes the lane lock on the surviving database once api-relaton-org is deleted", async () => {
    // After a reclaim promotion retires the old database, only the former
    // shadow remains; the lane lock row lives in it.
    const cell: { current: CfSettings } = { current: settingsWith(SHADOW.uuid, "off") };
    const lock: { value: { owner: string; expires_at: number } | null } = { value: null };
    const queried: string[] = [];
    const api = vi.fn(async (path: string, opts: { method?: string; body?: unknown } = {}) => {
      if (path === "/accounts/acct/d1/database") {
        return [SHADOW, { uuid: "cccc-3333", name: "events-relaton-org" }];
      }
      if (path === "/accounts/acct/workers/scripts/api-relaton-org/settings") return cell.current;
      const q = path.match(/^\/accounts\/acct\/d1\/database\/([^/]+)\/query$/);
      if (q) {
        queried.push(q[1]!);
        const body = opts.body as { sql?: string; params?: string[] } | undefined;
        const sql = body?.sql ?? "";
        const params = body?.params ?? [];
        if (sql.startsWith("INSERT INTO meta")) {
          const next = JSON.parse(params[1]!);
          if (!lock.value || lock.value.expires_at < Number(params[2]) || lock.value.owner === params[3]) lock.value = next;
          return [{ results: [] }];
        }
        if (sql.startsWith("SELECT value FROM meta")) {
          return [{ results: lock.value ? [{ value: JSON.stringify(lock.value) }] : [] }];
        }
        if (sql.startsWith("DELETE FROM meta")) {
          if (lock.value?.owner === params[1]) lock.value = null;
          return [{ results: [] }];
        }
      }
      throw new Error(`unexpected path: ${path}`);
    });
    const { writeOpts } = fakeDeploy(cell);

    await setState("off", { fetchApi: api, ...writeOpts, lockOwner: "local:mac" }, env);

    expect(queried.length).toBeGreaterThan(0);
    expect(new Set(queried)).toEqual(new Set([SHADOW.uuid]));
    expect(lock.value).toBeNull();
    expect(cell.current.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("off");
  });
});

describe("deployed commit guard", () => {
  it("refuses a lane change from a checkout that is not the deployed commit", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "armed", [shaVar("abc123")]));
    const { writeOpts, deployed } = fakeDeploy(settings);

    const refusal = setState("arming", { fetchApi: api, ...writeOpts, localSha: "def456" }, env);

    await expect(refusal).rejects.toThrow(/checkout def456 is not the deployed commit abc123/);
    await expect(refusal).rejects.toBeInstanceOf(StaleCheckoutError);
    expect(deployed).toHaveLength(0);
  });

  it("degrades from any checkout, because a lost degrade is worse than older code", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "armed", [shaVar("abc123")]));
    const { writeOpts, writes } = fakeDeploy(settings);
    const lines: string[] = [];

    await setState(
      "degraded",
      { fetchApi: api, ...writeOpts, localSha: "def456", anyCommit: true, log: (line) => lines.push(line) },
      env,
    );

    expect(settings.current.bindings.find((b) => b.name === "BLUEGREEN")!.text).toBe("degraded");
    expect(JSON.parse(writes.get("wrangler.flip.jsonc")!).vars.DEPLOYED_SHA).toBe("def456");
    expect(lines.join("\n")).toMatch(/deploys def456 in place of abc123/);
  });

  it("keeps the deployed commit in the config of a lane change from the same commit", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "armed", [shaVar("abc123")]));
    const { writeOpts, writes } = fakeDeploy(settings);

    await setState("arming", { fetchApi: api, ...writeOpts, localSha: "abc123" }, env);

    expect(JSON.parse(writes.get("wrangler.flip.jsonc")!).vars.DEPLOYED_SHA).toBe("abc123");
  });

  it("allows a lane change with a warning when no deployed commit is known", async () => {
    const { api, settings } = fakeApi(settingsWith(LIVE.uuid, "armed"));
    const { writeOpts, deployed } = fakeDeploy(settings);
    const lines: string[] = [];

    await setState("arming", { fetchApi: api, ...writeOpts, localSha: "def456", log: (line) => lines.push(line) }, env);

    expect(deployed).toHaveLength(1);
    expect(lines.join("\n")).toMatch(/deployed commit is not known/);
  });

  it("a code deploy replaces the deployed commit and keeps the lane", async () => {
    const { api, settings } = fakeApi(settingsWith(SHADOW.uuid, "arming", [shaVar("abc123")]));
    const { writeOpts, writes } = fakeDeploy(settings);

    const lane = await deployWorker({ fetchApi: api, ...writeOpts, localSha: "def456" }, env);

    const shipped = JSON.parse(writes.get("wrangler.flip.jsonc")!);
    expect(shipped.vars.DEPLOYED_SHA).toBe("def456");
    expect(shipped.vars.BLUEGREEN).toBe("arming");
    expect(lane.live_id).toBe(SHADOW.uuid);
  });

  it("status reports the deployed commit", async () => {
    const { api } = fakeApi(settingsWith(LIVE.uuid, "armed", [shaVar("abc123")]));

    expect((await getStatus({ fetchApi: api }, env)).deployed_sha).toBe("abc123");
  });
});
