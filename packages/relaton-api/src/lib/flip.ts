// Blue-green read isolation for api.relaton.org (relaton-api-js#190).
//
// D1's import machinery holds a DATABASE-WIDE lock: while a wave's SQL
// file executes, every read on that database fails, which is why imports
// 500 the whole read path. The fix is two databases: waves land in the
// dark one, then this script promotes it by deploying a patched config
// whose DB binding names the dark side, and the workflow replays the
// same files into the previous live so the pair stays converged.
//
// The Cloudflare script settings are the single source of truth for
// which database is live, the bluegreen state, and the LIVE_DB_ID var
// the status route reports. Every wrangler deploy must ship the
// binding the settings already name (see the `config` mode) — a plain
// `wrangler deploy` would revert the binding to the committed
// wrangler.jsonc and silently undo the last promotion.
//
// State changes ship via wrangler deploy (patched config): the
// standalone script-settings PUT is 10405-blocked for API tokens, while
// deploys carry bindings + vars and this account's tokens accept them.
// Deploys are zero-downtime version rollouts, so a promotion moves
// readers atomically.
//
// State machine (script settings var BLUEGREEN):
//   off      single-database mode: waves land in the live member, whichever
//            database the binding names, and promote --require-armed refuses.
//            `off` is also the state after a reclaim promotion: the fresh
//            database serves while the old one stays dark for rollback.
//   arming   the shadow database is being populated by full sweeps;
//            promote refuses
//   armed    the shadow covers live's corpus (arm verifies, for each
//            flavor and each of documents_v2, doc_keys, identifiers and
//            document_realizations:
//            >=95% of live's rows, or at most 10 rows short); waves
//            promote + catch up
//   degraded a catch-up replay failed after the last promotion; promote
//            refuses (promoting again would regress readers to a stale
//            database). Recover by converging the dark side and running
//            `resume`.
//
// Modes (node --experimental-strip-types scripts/d1_flip.ts <mode>):
//   status                     print the lane as JSON
//   promote [--require-armed]  deploy the config naming the dark database
//   arm                        coverage-gate the shadow, set armed
//   resume                     clear degraded back to armed (after the
//                              dark side was converged by hand)
//   degrade                    set degraded (the workflow calls this when
//                              a catch-up replay exhausts its retries)
//   off                        set off: single-database mode on the database
//                              the binding already names (after a reclaim
//                              promotion, the fresh live database)
//   deploy <src> <dst>         deploy this checkout's code with the lane
//                              that the settings name, under the lane lock
//   config <src> <dst> [--shadow]
//                              emit a wrangler config whose D1 binding
//                              and state vars match live settings; with
//                              --shadow, the entry targets the dark
//                              database instead (for its migrations)
//
// All HTTP goes through a CFApi fetcher the entry points accept, and the
// deploy through a DeployFn, so the logic is testable without Cloudflare.

import { normKey } from "../pubid/norm_key.ts";
import { searchHealth, searchHealthProblems } from "./search_index_rebuild.ts";
import { withLaneLock, type LockQuery } from "./lane_lock.ts";

export const WORKER_NAME = "api-relaton-org";
const ARM_COVERAGE = 0.95;
const ARM_SHORTFALL_TOLERANCE = 10;
export const STATE_VARS = { live: "LIVE_DB_ID", state: "BLUEGREEN" } as const;

/** The Worker var that names the commit whose code is deployed. */
export const DEPLOYED_SHA_VAR = "DEPLOYED_SHA";

/** The lane lock database: api-relaton-org while it exists, else the surviving member of the pair. */
const LANE_LOCK_DATABASE = "api-relaton-org";

export type CfEnv = { CLOUDFLARE_ACCOUNT_ID?: string; CLOUDFLARE_API_TOKEN?: string };

export interface CfDatabase {
  uuid: string;
  name: string;
}

export interface CfBinding {
  type: string;
  name: string;
  id?: string;
  text?: string;
  [k: string]: unknown;
}

export interface CfSettings {
  bindings: CfBinding[];
  [k: string]: unknown;
}

export interface Lane {
  live_name: string;
  live_id: string;
  /** The blue-green shadow database; null once the shadow is retired. */
  dark_name: string | null;
  dark_id: string | null;
  bluegreen: string;
}

export type CFApi = (path: string, opts?: { method?: string; body?: unknown }) => Promise<unknown>;

export function resolveAccount(env: CfEnv): { accountId: string; token: string } {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  }
  return { accountId, token };
}

export function makeFetchApi(env: CfEnv): CFApi {
  const { accountId, token } = resolveAccount(env);
  return async function fetchApi(path, opts = {}) {
    const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      method: opts.method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = (await res.json()) as { success?: boolean; result?: unknown; errors?: unknown };
    if (!res.ok || data.success === false) {
      // The message must stay free of anything derived from the
      // environment (the path carries the account id); the status and the
      // API's own errors array identify the call without leaking it.
      throw new Error(`CF API request failed (${res.status}): ${JSON.stringify(data.errors)}`);
    }
    return data.result;
  };
}

/** The blue-green pair: the live database and its -shadow twin. The shadow
 * is optional: once it is retired (single-database mode) only api-relaton-org
 * exists. The live database is whichever member the worker binding names. */
export function pickPair(databases: CfDatabase[]): CfDatabase[] {
  const pair = databases.filter(
    (db) => db.name === "api-relaton-org" || db.name === "api-relaton-org-shadow",
  );
  if (pair.length === 0 || pair.length > 2) {
    throw new Error(
      `expected api-relaton-org (and optionally its -shadow), got: ${databases.map((d) => d.name).join(", ")}`,
    );
  }
  return pair;
}

export function bindingOf(settings: CfSettings): CfBinding & { id: string } {
  const binding = settings.bindings.find((b) => b.type === "d1" && b.name === "DB");
  if (!binding || typeof binding.id !== "string") {
    throw new Error("no d1 binding named DB in worker settings");
  }
  return binding as CfBinding & { id: string };
}

function varOf(settings: CfSettings, name: string): string | undefined {
  const binding = settings.bindings.find((b) => b.type === "plain_text" && b.name === name);
  return typeof binding?.text === "string" ? binding.text : undefined;
}

export function stateOf(settings: CfSettings): string {
  const vars = settings.bindings.find(
    (b) => b.type === "plain_text" && b.name === STATE_VARS.state,
  );
  return typeof vars?.text === "string" ? vars.text : "off";
}

/**
 * Which database is live, which is dark, and the machine state.
 * LIVE_DB_ID is advisory (reported by /v3/status); the binding decides.
 */
export function laneOf(settings: CfSettings, pair: CfDatabase[]): Lane {
  const bound = bindingOf(settings).id;
  const live = pair.find((db) => db.uuid === bound);
  if (!live) {
    throw new Error(`worker DB binding points at ${bound}, which is not one of the pair`);
  }
  const dark = pair.find((db) => db.uuid !== bound) ?? null;
  return {
    live_name: live.name,
    live_id: live.uuid,
    dark_name: dark?.name ?? null,
    dark_id: dark?.uuid ?? null,
    bluegreen: stateOf(settings),
  };
}

async function listPair(fetchApi: CFApi, accountId: string) {
  const dbs = (await fetchApi(`/accounts/${accountId}/d1/database`)) as CfDatabase[];
  return pickPair(dbs);
}

function requireDark(lane: Lane): { id: string; name: string } {
  if (!lane.dark_id || !lane.dark_name) {
    throw new Error("no shadow database: blue-green is off (single-database mode)");
  }
  return { id: lane.dark_id, name: lane.dark_name };
}

async function getSettings(fetchApi: CFApi, accountId: string): Promise<CfSettings> {
  return (await fetchApi(
    `/accounts/${accountId}/workers/scripts/${WORKER_NAME}/settings`,
  )) as CfSettings;
}

/** Minimal JSONC line-comment stripper (wrangler configs carry // notes). */
export function stripJsonc(raw: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += raw[i + 1] ?? "";
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Rewrite the d1 binding + state vars in a settings payload. */
export function patchSettings(
  settings: CfSettings,
  { dbId, bluegreen }: { dbId: string; bluegreen?: string },
): CfSettings {
  const bindings = settings.bindings.map((b): CfBinding => {
    if (b.type === "d1" && b.name === "DB") return { ...b, id: dbId };
    if (b.type === "plain_text" && b.name === STATE_VARS.live) return { ...b, text: dbId };
    if (b.type === "plain_text" && b.name === STATE_VARS.state) {
      return bluegreen === undefined ? b : { ...b, text: bluegreen };
    }
    return b;
  });
  // A worker deployed before this feature carries neither var; a patch
  // that only rewrote existing bindings would silently keep the state
  // absent, and every later `promote --require-armed` would refuse on
  // "off".
  if (!bindings.some((b) => b.type === "plain_text" && b.name === STATE_VARS.live)) {
    bindings.push({ type: "plain_text", name: STATE_VARS.live, text: dbId });
  }
  if (
    bluegreen !== undefined &&
    !bindings.some((b) => b.type === "plain_text" && b.name === STATE_VARS.state)
  ) {
    bindings.push({ type: "plain_text", name: STATE_VARS.state, text: bluegreen });
  }
  return { ...settings, bindings };
}

export async function getStatus(
  opts: { fetchApi?: CFApi } = {},
  env: CfEnv,
): Promise<Lane & { deployed_sha: string | null }> {
  const fetchApi = opts.fetchApi ?? makeFetchApi(env);
  const { accountId } = resolveAccount(env);
  const pair = await listPair(fetchApi, accountId);
  const settings = await getSettings(fetchApi, accountId);
  return { ...laneOf(settings, pair), deployed_sha: varOf(settings, DEPLOYED_SHA_VAR) ?? null };
}

export interface FlipIo {
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string): void;
}

export type DeployFn = (configPath: string) => Promise<void>;

export interface WriteOpts {
  fetchApi?: CFApi;
  /** Backoff schedule for D1 burst (429) retries on the query lane. */
  retryDelaysMs?: number[];
  /**
   * Ships a mutation by deploying the patched config. Required for state
   * changes: the standalone script-settings PUT is 10405-blocked for API
   * tokens, while wrangler deploy (which carries bindings + vars) is the
   * mechanism this account's tokens accept. The callback receives the
   * path of the emitted config.
   */
  deploy?: DeployFn;
  io?: FlipIo;
  srcPath?: string;
  dstPath?: string;
  /** Takes the lane lock under this owner name before the settings are read. */
  lockOwner?: string;
  lockWaitMs?: number;
  lockPollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The commit of the checkout that deploys; it becomes the DEPLOYED_SHA var. */
  localSha?: string;
  /** Deploys this checkout even when another commit is deployed (for `degrade`). */
  anyCommit?: boolean;
  log?: (line: string) => void;
}

/** The checkout is not the deployed commit; a fresh checkout of that commit can try again. */
export class StaleCheckoutError extends Error {
  override name = "StaleCheckoutError";
}

function writeCtx(opts: WriteOpts, env: CfEnv): { fetchApi: CFApi; accountId: string } {
  const fetchApi = opts.fetchApi ?? makeFetchApi(env);
  return { fetchApi, accountId: resolveAccount(env).accountId };
}

/** Emit a wrangler config from already-patched settings. */
function renderConfigFrom(
  settings: CfSettings,
  lane: Lane,
  pair: CfDatabase[],
  opts: WriteOpts,
): void {
  if (!opts.io || !opts.srcPath || !opts.dstPath) {
    throw new Error("mutations require io/srcPath/dstPath to emit the patched config");
  }
  const config = JSON.parse(stripJsonc(opts.io.readFileSync(opts.srcPath, "utf8"))) as {
    d1_databases: Array<{ binding: string; database_name?: string; database_id: string }>;
    vars?: Record<string, string>;
  };
  const bound = bindingOf(settings).id;
  const target = pair.find((db) => db.uuid === bound);
  if (!target) throw new Error("could not resolve the config target database");
  const binding = config.d1_databases.find((b) => b.binding === "DB");
  if (!binding) throw new Error("source config has no d1 binding DB");
  binding.database_name = target.name;
  binding.database_id = target.uuid;
  config.vars = {
    ...config.vars,
    [STATE_VARS.live]: lane.live_id,
    [STATE_VARS.state]: lane.bluegreen,
    ...(opts.localSha ? { [DEPLOYED_SHA_VAR]: opts.localSha } : {}),
  };
  opts.io.writeFileSync(opts.dstPath, JSON.stringify(config, null, 2) + "\n");
}

function checkDeployedCommit(settings: CfSettings, opts: WriteOpts): void {
  const deployed = varOf(settings, DEPLOYED_SHA_VAR);
  if (!deployed) {
    opts.log?.("the deployed commit is not known (no DEPLOYED_SHA var); deploying this checkout");
    return;
  }
  if (deployed === opts.localSha) return;
  if (opts.anyCommit) {
    opts.log?.(`the lane change deploys ${opts.localSha ?? "(unknown)"} in place of ${deployed}`);
    return;
  }
  throw new StaleCheckoutError(
    `checkout ${opts.localSha ?? "(unknown)"} is not the deployed commit ${deployed}: ` +
      "a lane change would deploy other code. Run git pull and npm ci, or wait for deploy.yml",
  );
}

type Mutation = { dbId: string; bluegreen?: string };

async function mutateViaDeploy(
  plan: (lane: Lane, settings: CfSettings) => Mutation,
  opts: WriteOpts,
  env: CfEnv,
  isCodeDeploy = false,
): Promise<{ before: Lane; after: Lane }> {
  if (!opts.deploy) {
    throw new Error(
      "state changes require a deploy callback — they ship via a patched-config wrangler deploy",
    );
  }
  const deploy = opts.deploy;
  const { fetchApi, accountId } = writeCtx(opts, env);
  const pair = await listPair(fetchApi, accountId);
  const mutate = async () => {
    const settings = await getSettings(fetchApi, accountId);
    const before = laneOf(settings, pair);
    if (!isCodeDeploy) checkDeployedCommit(settings, opts);
    const next = patchSettings(settings, plan(before, settings));
    const lane = laneOf(next, pair);
    renderConfigFrom(next, lane, pair, opts);
    await deploy(opts.dstPath!);
    // The deploy carries the new settings; verify they took (retries cover
    // propagation lag).
    for (let attempt = 0; ; attempt++) {
      const after = await getSettings(fetchApi, accountId);
      const got = laneOf(after, pair);
      if (got.live_id === lane.live_id && got.bluegreen === lane.bluegreen) {
        return { before, after: got };
      }
      if (attempt >= 3) {
        throw new Error(
          `deploy did not take: expected live=${lane.live_id} bluegreen=${lane.bluegreen}, got live=${got.live_id} bluegreen=${got.bluegreen}`,
        );
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  };
  if (!opts.lockOwner) return mutate();
  // The lock lives in api-relaton-org while that database exists; once the
  // old database is deleted after a reclaim, the surviving member (the
  // former shadow) carries it.
  const lockDatabase = pair.find((db) => db.name === LANE_LOCK_DATABASE) ?? pair[0]!;
  const query: LockQuery = (sql, params) => queryDb(fetchApi, accountId, lockDatabase.uuid, sql, params, []);
  return withLaneLock(
    query,
    {
      owner: opts.lockOwner,
      waitMs: opts.lockWaitMs,
      pollMs: opts.lockPollMs,
      now: opts.now,
      sleep: opts.sleep,
      log: opts.log,
    },
    mutate,
  );
}

/**
 * Deploy this checkout's Worker code with the lane that the settings name
 * now. It reads the lane under the lane lock, so a promote or a state
 * change that lands while it waits is kept, not overwritten.
 */
export async function deployWorker(opts: WriteOpts, env: CfEnv): Promise<Lane> {
  const { after } = await mutateViaDeploy(
    (lane) => ({ dbId: lane.live_id, bluegreen: lane.bluegreen }),
    opts,
    env,
    true,
  );
  return after;
}

/**
 * Promote the dark database: deploy the patched config whose DB binding
 * names the dark side, then verify the live settings moved. Readers move
 * atomically with the deploy (zero-downtime version rollout).
 */
export async function promote(
  opts: WriteOpts & { requireArmed?: boolean } = {},
  env: CfEnv,
): Promise<{ promoted: string | null; previous_live: string; bluegreen: string }> {
  const { before } = await mutateViaDeploy(
    (lane) => {
      if (opts.requireArmed && lane.bluegreen !== "armed") {
        throw new Error(`refusing to promote while bluegreen is "${lane.bluegreen}" (need "armed")`);
      }
      return { dbId: requireDark(lane).id };
    },
    opts,
    env,
  );
  return { promoted: before.dark_name, previous_live: before.live_name, bluegreen: before.bluegreen };
}

// The REST query lane trips D1's 10-second CPU window under load — the
// d1-diff probe died on exactly that (relaton-api-js#213). A busy database
// is transient; wait and ask again instead of failing the report.
const QUERY_RETRY_DELAYS_MS = [5000, 10_000, 20_000];

function isBurstError(err: unknown): boolean {
  return /429|D1 DB is overloaded|too many resources consumed/i.test(
    err instanceof Error ? err.message : String(err),
  );
}

export async function queryDb(
  fetchApi: CFApi,
  accountId: string,
  dbId: string,
  sql: string,
  params?: string[],
  delays: number[] = QUERY_RETRY_DELAYS_MS,
): Promise<Array<Record<string, unknown>>> {
  const call = () =>
    fetchApi(`/accounts/${accountId}/d1/database/${dbId}/query`, {
      method: "POST",
      body: params ? { sql, params } : { sql },
    }) as Promise<Array<{ results?: Array<Record<string, unknown>> }>>;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await call();
      return res[0]?.results ?? [];
    } catch (err) {
      if (attempt >= delays.length || !isBurstError(err)) throw err;
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
}

const COUNT_SQL = {
  documents_v2: "SELECT flavor, COUNT(*) AS n FROM documents_v2 GROUP BY flavor ORDER BY flavor",
  doc_keys:
    "SELECT d.flavor AS flavor, COUNT(*) AS n FROM doc_keys AS k JOIN documents_v2 AS d ON d.key = k.document GROUP BY d.flavor ORDER BY d.flavor",
  identifiers:
    "SELECT d.flavor AS flavor, COUNT(*) AS n FROM identifiers AS i JOIN documents_v2 AS d ON d.key = i.document GROUP BY d.flavor ORDER BY d.flavor",
  document_realizations:
    "SELECT flavor, COUNT(*) AS n FROM document_realizations GROUP BY flavor ORDER BY flavor",
} as const;

export type CountedTable = keyof typeof COUNT_SQL;
type FlavorCounts = Record<CountedTable, Map<string, number>>;

export interface TableDrift {
  table: CountedTable;
  flavor: string;
  live: number;
  dark: number;
}

async function countTables(
  fetchApi: CFApi,
  accountId: string,
  dbId: string,
  delays?: number[],
): Promise<FlavorCounts> {
  const counts = {} as FlavorCounts;
  for (const table of Object.keys(COUNT_SQL) as CountedTable[]) {
    const rows = await queryDb(fetchApi, accountId, dbId, COUNT_SQL[table], undefined, delays);
    counts[table] = new Map(rows.map((r) => [String(r.flavor), Number(r.n)]));
  }
  return counts;
}

function driftOf(live: FlavorCounts, dark: FlavorCounts): TableDrift[] {
  const drift: TableDrift[] = [];
  for (const table of Object.keys(COUNT_SQL) as CountedTable[]) {
    const flavors = [...new Set([...live[table].keys(), ...dark[table].keys()])].sort();
    for (const flavor of flavors) {
      const liveCount = live[table].get(flavor) ?? 0;
      const darkCount = dark[table].get(flavor) ?? 0;
      if (liveCount !== darkCount) drift.push({ table, flavor, live: liveCount, dark: darkCount });
    }
  }
  return drift;
}

async function laneCounts(opts: WriteOpts, env: CfEnv) {
  const fetchApi = opts.fetchApi ?? makeFetchApi(env);
  const { accountId } = resolveAccount(env);
  const pair = await listPair(fetchApi, accountId);
  const lane = laneOf(await getSettings(fetchApi, accountId), pair);
  const live = await countTables(fetchApi, accountId, lane.live_id, opts.retryDelaysMs);
  const dark = await countTables(fetchApi, accountId, requireDark(lane).id, opts.retryDelaysMs);
  return { fetchApi, accountId, lane, live, dark };
}

export async function diff(
  opts: { fetchApi?: CFApi } = {},
  env: CfEnv,
): Promise<{ live: string; dark: string | null; bluegreen: string; drift: TableDrift[] }> {
  const { lane, live, dark } = await laneCounts(opts, env);
  return { live: lane.live_name, dark: lane.dark_name, bluegreen: lane.bluegreen, drift: driftOf(live, dark) };
}

export interface KeyLookups {
  name: string;
  exact: string | null;
  lookup: string | null;
  lookup_unhyphenated: string | null;
  docid: string | null;
}

const LOOKUP_SQL = {
  exact: "SELECT key AS document FROM documents_v2 WHERE key = ?1 LIMIT 1",
  lookup:
    "SELECT d.key AS document FROM documents_v2 AS d JOIN doc_keys AS k ON k.document = d.key WHERE k.key = ?1 ORDER BY d.key LIMIT 1",
  docid:
    "SELECT d.key AS document FROM documents_v2 AS d JOIN identifiers AS i ON i.document = d.key WHERE i.raw = ?1 ORDER BY d.key LIMIT 1",
} as const;

async function lookupsOn(
  fetchApi: CFApi,
  accountId: string,
  db: { id: string; name: string },
  key: string,
): Promise<KeyLookups> {
  const first = async (sql: string, param: string): Promise<string | null> => {
    const rows = await queryDb(fetchApi, accountId, db.id, sql, [param]);
    return rows[0] ? String(rows[0].document) : null;
  };
  return {
    name: db.name,
    exact: await first(LOOKUP_SQL.exact, key),
    lookup: await first(LOOKUP_SQL.lookup, normKey(key)),
    lookup_unhyphenated: await first(LOOKUP_SQL.lookup, normKey(key).replace(/-/g, "")),
    docid: await first(LOOKUP_SQL.docid, key),
  };
}

function decodedKey(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

export async function probe(
  keys: string[],
  opts: { fetchApi?: CFApi } = {},
  env: CfEnv,
): Promise<Array<{ key: string; live: KeyLookups; dark: KeyLookups }>> {
  const fetchApi = opts.fetchApi ?? makeFetchApi(env);
  const { accountId } = resolveAccount(env);
  const pair = await listPair(fetchApi, accountId);
  const lane = laneOf(await getSettings(fetchApi, accountId), pair);
  const results = [];
  const dark = requireDark(lane);
  for (const key of keys.map(decodedKey)) {
    results.push({
      key,
      live: await lookupsOn(fetchApi, accountId, { id: lane.live_id, name: lane.live_name }, key),
      dark: await lookupsOn(fetchApi, accountId, dark, key),
    });
  }
  return results;
}

/** A known gap that `arm` accepts: a whole flavor, or one counted table of it. */
export interface ArmWaiver {
  flavor: string;
  table?: CountedTable;
}

/** Parse `flavor[:table],...`, for example `ids,rfcs:document_realizations`. */
export function parseArmWaivers(spec: string): ArmWaiver[] {
  return spec.split(",").map((part) => {
    const [flavor, table] = part.trim().split(":");
    if (!flavor) throw new Error(`empty waiver in "${spec}"`);
    if (table === undefined) return { flavor };
    if (!(table in COUNT_SQL)) throw new Error(`unknown table "${table}" in waiver "${part.trim()}"`);
    return { flavor, table: table as CountedTable };
  });
}

function waiverMatches(waiver: ArmWaiver, table: CountedTable, flavor: string): boolean {
  return waiver.flavor === flavor && (waiver.table === undefined || waiver.table === table);
}

function waiverLabel(waiver: ArmWaiver): string {
  return waiver.table ? `${waiver.flavor}:${waiver.table}` : waiver.flavor;
}

export async function arm(
  opts: WriteOpts & { requireArming?: boolean; waive?: ArmWaiver[] } = {},
  env: CfEnv,
): Promise<{
  armed: boolean;
  flavors: number;
  shadow_total: number;
  live_total: number;
  waived: TableDrift[];
}> {
  const { fetchApi, accountId } = writeCtx(opts, env);
  const pair = await listPair(fetchApi, accountId);
  const settings = await getSettings(fetchApi, accountId);
  const lane = laneOf(settings, pair);
  if (opts.requireArming && lane.bluegreen !== "arming" && lane.bluegreen !== "degraded") {
    throw new Error(
      `refusing to arm from state "${lane.bluegreen}" (need "arming" or "degraded")`,
    );
  }

  const live = await countTables(fetchApi, accountId, lane.live_id, opts.retryDelaysMs);
  const dark = await countTables(fetchApi, accountId, requireDark(lane).id, opts.retryDelaysMs);

  const waivers = opts.waive ?? [];
  const isWaived = (table: CountedTable, flavor: string) =>
    waivers.some((w) => waiverMatches(w, table, flavor));

  const absent = [...live.documents_v2.keys()].filter((f) => !dark.documents_v2.has(f));
  const missing = absent.filter((f) => !isWaived("documents_v2", f));
  if (missing.length) {
    throw new Error(`dark database is missing flavors live holds: ${missing.join(", ")}`);
  }
  const isGap = (d: TableDrift) =>
    (d.dark < d.live * ARM_COVERAGE && d.live - d.dark > ARM_SHORTFALL_TOLERANCE) ||
    (d.table === "documents_v2" && absent.includes(d.flavor));
  const gaps = driftOf(live, dark).filter(isGap);
  const waived = gaps.filter((d) => isWaived(d.table, d.flavor));
  const unused = waivers.filter((w) => !waived.some((d) => waiverMatches(w, d.table, d.flavor)));
  if (unused.length) {
    throw new Error(`waiver matches no gap: ${unused.map(waiverLabel).join(", ")}`);
  }
  const short = gaps.filter((d) => !isWaived(d.table, d.flavor));
  if (short.length) {
    const detail = short.map((d) => `${d.table} ${d.flavor} ${d.dark}/${d.live}`).join(", ");
    throw new Error(`partial shadow, refusing to arm: ${detail}`);
  }
  const darkSearch = await searchHealth((sql) =>
    queryDb(fetchApi, accountId, requireDark(lane).id, sql, undefined, opts.retryDelaysMs),
  );
  const searchProblems = searchHealthProblems(darkSearch);
  if (searchProblems.length) {
    throw new Error(`dark search indexes incomplete, refusing to arm: ${searchProblems.join(", ")}`);
  }
  const total = (counts: Map<string, number>) => [...counts.values()].reduce((acc, n) => acc + n, 0);
  await mutateViaDeploy(
    (locked) => {
      if (locked.live_id !== lane.live_id) {
        throw new Error("the live database changed while arm checked the dark side; run arm again");
      }
      return { dbId: locked.live_id, bluegreen: "armed" };
    },
    opts,
    env,
  );
  return {
    armed: true,
    flavors: dark.documents_v2.size,
    shadow_total: total(dark.documents_v2),
    live_total: total(live.documents_v2),
    waived,
  };
}

export async function setState(
  bluegreen: string,
  opts: WriteOpts = {},
  env: CfEnv,
): Promise<{ bluegreen: string }> {
  await mutateViaDeploy((_lane, settings) => ({ dbId: bindingOf(settings).id, bluegreen }), opts, env);
  return { bluegreen };
}

/**
 * Emit a wrangler config whose D1 binding and state vars match the live
 * settings, so deploys never revert a promotion. With --shadow the entry
 * targets the dark database member instead (used to apply its
 * migrations). Missing vars are added if the source config does not
 * declare them yet.
 */
export async function renderConfig(
  srcPath: string,
  dstPath: string,
  opts: { shadow?: boolean; io: FlipIo; fetchApi?: CFApi },
  env: CfEnv,
): Promise<Lane & { config_target: string }> {
  const fetchApi = opts.fetchApi ?? makeFetchApi(env);
  const { accountId } = resolveAccount(env);
  const pair = await listPair(fetchApi, accountId);
  const settings = await getSettings(fetchApi, accountId);
  const lane = laneOf(settings, pair);

  const target = opts.shadow
    ? pair.find((db) => db.uuid === requireDark(lane).id)
    : pair.find((db) => db.uuid === lane.live_id);
  if (!target) throw new Error("could not resolve the config target database");

  const config = JSON.parse(stripJsonc(opts.io.readFileSync(srcPath, "utf8"))) as {
    d1_databases: Array<{ binding: string; database_name?: string; database_id: string }>;
    vars?: Record<string, string>;
  };
  const binding = config.d1_databases.find((b) => b.binding === "DB");
  if (!binding) throw new Error("source config has no d1 binding DB");
  binding.database_name = target.name;
  binding.database_id = target.uuid;
  config.vars = {
    ...config.vars,
    [STATE_VARS.live]: lane.live_id,
    [STATE_VARS.state]: lane.bluegreen,
  };
  opts.io.writeFileSync(dstPath, JSON.stringify(config, null, 2) + "\n");
  return { ...lane, config_target: target.name };
}
