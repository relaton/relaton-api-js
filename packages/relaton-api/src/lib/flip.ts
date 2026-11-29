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
//   off      single-database mode; promote refuses
//   arming   the shadow database is being populated by full sweeps;
//            promote refuses
//   armed    the shadow covers live's corpus (arm verifies: every flavor
//            present, >=95% of records); waves promote + catch up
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
//   config <src> <dst> [--shadow]
//                              emit a wrangler config whose D1 binding
//                              and state vars match live settings; with
//                              --shadow, the entry targets the shadow
//                              database instead (for its migrations)
//
// All HTTP goes through a CFApi fetcher the entry points accept, and the
// deploy through a DeployFn, so the logic is testable without Cloudflare.

export const WORKER_NAME = "api-relaton-org";
export const STATE_VARS = { live: "LIVE_DB_ID", state: "BLUEGREEN" } as const;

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
  dark_name: string;
  dark_id: string;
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

/** The blue-green pair: the live database and its -shadow twin. */
export function pickPair(databases: CfDatabase[]): [CfDatabase, CfDatabase] {
  const pair = databases.filter(
    (db) => db.name === "api-relaton-org" || db.name === "api-relaton-org-shadow",
  );
  if (pair.length !== 2) {
    throw new Error(
      `expected the api-relaton-org pair, got: ${databases.map((d) => d.name).join(", ")}`,
    );
  }
  return [pair[0]!, pair[1]!];
}

export function bindingOf(settings: CfSettings): CfBinding & { id: string } {
  const binding = settings.bindings.find((b) => b.type === "d1" && b.name === "DB");
  if (!binding || typeof binding.id !== "string") {
    throw new Error("no d1 binding named DB in worker settings");
  }
  return binding as CfBinding & { id: string };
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
export function laneOf(settings: CfSettings, pair: [CfDatabase, CfDatabase]): Lane {
  const bound = bindingOf(settings).id;
  const live = pair.find((db) => db.uuid === bound);
  if (!live) {
    throw new Error(`worker DB binding points at ${bound}, which is not one of the pair`);
  }
  const dark = pair.find((db) => db.uuid !== bound)!;
  return {
    live_name: live.name,
    live_id: live.uuid,
    dark_name: dark.name,
    dark_id: dark.uuid,
    bluegreen: stateOf(settings),
  };
}

async function listPair(fetchApi: CFApi, accountId: string) {
  const dbs = (await fetchApi(`/accounts/${accountId}/d1/database`)) as CfDatabase[];
  return pickPair(dbs);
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
): Promise<Lane> {
  const fetchApi = opts.fetchApi ?? makeFetchApi(env);
  const { accountId } = resolveAccount(env);
  const pair = await listPair(fetchApi, accountId);
  const settings = await getSettings(fetchApi, accountId);
  return laneOf(settings, pair);
}

export interface FlipIo {
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string): void;
}

export type DeployFn = (configPath: string) => Promise<void>;

export interface WriteOpts {
  fetchApi?: CFApi;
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
}

function writeCtx(opts: WriteOpts, env: CfEnv): { fetchApi: CFApi; accountId: string } {
  const fetchApi = opts.fetchApi ?? makeFetchApi(env);
  return { fetchApi, accountId: resolveAccount(env).accountId };
}

/** Emit a wrangler config from already-patched settings. */
function renderConfigFrom(
  settings: CfSettings,
  lane: Lane,
  pair: [CfDatabase, CfDatabase],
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
  };
  opts.io.writeFileSync(opts.dstPath, JSON.stringify(config, null, 2) + "\n");
}

async function mutateViaDeploy(
  mut: { dbId: string; bluegreen?: string },
  opts: WriteOpts,
  env: CfEnv,
): Promise<Lane> {
  if (!opts.deploy) {
    throw new Error(
      "state changes require a deploy callback — they ship via a patched-config wrangler deploy",
    );
  }
  const { fetchApi, accountId } = writeCtx(opts, env);
  const pair = await listPair(fetchApi, accountId);
  const settings = await getSettings(fetchApi, accountId);
  const next = patchSettings(settings, mut);
  const lane = laneOf(next, pair);
  renderConfigFrom(next, lane, pair, opts);
  await opts.deploy(opts.dstPath!);
  // The deploy carries the new settings; verify they took (retries cover
  // propagation lag).
  for (let attempt = 0; ; attempt++) {
    const after = await getSettings(fetchApi, accountId);
    const got = laneOf(after, pair);
    if (got.live_id === lane.live_id && got.bluegreen === lane.bluegreen) {
      return got;
    }
    if (attempt >= 3) {
      throw new Error(
        `deploy did not take: expected live=${lane.live_id} bluegreen=${lane.bluegreen}, got live=${got.live_id} bluegreen=${got.bluegreen}`,
      );
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/**
 * Promote the dark database: deploy the patched config whose DB binding
 * names the dark side, then verify the live settings moved. Readers move
 * atomically with the deploy (zero-downtime version rollout).
 */
export async function promote(
  opts: WriteOpts & { requireArmed?: boolean } = {},
  env: CfEnv,
): Promise<{ promoted: string; previous_live: string; bluegreen: string }> {
  const { fetchApi, accountId } = writeCtx(opts, env);
  const pair = await listPair(fetchApi, accountId);
  const lane = laneOf(await getSettings(fetchApi, accountId), pair);
  if (opts.requireArmed && lane.bluegreen !== "armed") {
    throw new Error(`refusing to promote while bluegreen is "${lane.bluegreen}" (need "armed")`);
  }
  await mutateViaDeploy({ dbId: lane.dark_id }, opts, env);
  return { promoted: lane.dark_name, previous_live: lane.live_name, bluegreen: lane.bluegreen };
}

async function queryDb(
  fetchApi: CFApi,
  accountId: string,
  dbId: string,
  sql: string,
): Promise<Array<Record<string, unknown>>> {
  const res = (await fetchApi(`/accounts/${accountId}/d1/database/${dbId}/query`, {
    method: "POST",
    body: { sql },
  })) as Array<{ results?: Array<Record<string, unknown>> }>;
  return res[0]?.results ?? [];
}

/**
 * Arm the lane. During arming the live database deliberately stays a
 * sweep behind the shadow (readers keep serving the old corpus while the
 * shadow fills), so exact equality is impossible to reach and wrong to
 * demand. The gate instead catches the catastrophic failure mode — a
 * PARTIAL shadow: the shadow must cover every flavor the live database
 * knows, and hold at least 95% of its records. Fresher is expected:
 * arming sweeps carry the current corpus, live carries last sweep's.
 */
export async function arm(
  opts: WriteOpts & { requireArming?: boolean } = {},
  env: CfEnv,
): Promise<{ armed: boolean; flavors: number; shadow_total: number; live_total: number }> {
  const { fetchApi, accountId } = writeCtx(opts, env);
  const pair = await listPair(fetchApi, accountId);
  const settings = await getSettings(fetchApi, accountId);
  const lane = laneOf(settings, pair);
  if (opts.requireArming && lane.bluegreen !== "arming" && lane.bluegreen !== "degraded") {
    throw new Error(
      `refusing to arm from state "${lane.bluegreen}" (need "arming" or "degraded")`,
    );
  }

  const shadow = pair.find((db) => db.name.endsWith("-shadow"))!;
  const live = pair.find((db) => !db.name.endsWith("-shadow"))!;
  const countSql =
    "SELECT flavor, COUNT(*) AS n FROM documents_v2 GROUP BY flavor ORDER BY flavor";
  const shadowRows = await queryDb(fetchApi, accountId, shadow.uuid, countSql);
  const liveRows = await queryDb(fetchApi, accountId, live.uuid, countSql);

  const shadowBy = new Map(shadowRows.map((r) => [String(r.flavor), Number(r.n)]));
  const missing = liveRows.map((r) => String(r.flavor)).filter((f) => !shadowBy.has(f));
  if (missing.length) {
    throw new Error(`shadow database is missing flavors live holds: ${missing.join(", ")}`);
  }
  const shadowTotal = shadowRows.reduce((acc, r) => acc + Number(r.n), 0);
  const liveTotal = liveRows.reduce((acc, r) => acc + Number(r.n), 0);
  if (shadowTotal < liveTotal * 0.95) {
    throw new Error(
      `shadow holds ${shadowTotal} records vs live ${liveTotal} — partial shadow, refusing to arm`,
    );
  }
  await mutateViaDeploy({ dbId: lane.live_id, bluegreen: "armed" }, opts, env);
  return { armed: true, flavors: shadowRows.length, shadow_total: shadowTotal, live_total: liveTotal };
}

export async function setState(
  bluegreen: string,
  opts: WriteOpts = {},
  env: CfEnv,
): Promise<{ bluegreen: string }> {
  const { fetchApi, accountId } = writeCtx(opts, env);
  const settings = await getSettings(fetchApi, accountId);
  await mutateViaDeploy({ dbId: bindingOf(settings).id, bluegreen }, opts, env);
  return { bluegreen };
}

/**
 * Emit a wrangler config whose D1 binding and state vars match the live
 * settings, so deploys never revert a promotion. With --shadow the entry
 * targets the shadow database member instead (used to apply its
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
    ? pair.find((db) => db.name.endsWith("-shadow"))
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
