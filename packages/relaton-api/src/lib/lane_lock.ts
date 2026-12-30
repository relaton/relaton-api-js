export type LockQuery = (sql: string, params: string[]) => Promise<Array<Record<string, unknown>>>;

export interface LaneLockOptions {
  owner: string;
  ttlMs?: number;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

interface LockHolder {
  owner: string;
  expires_at: number;
}

/** The `meta` row that holds the blue-green lane lock (in api-relaton-org while it exists, else in the surviving database). */
export const LANE_LOCK_KEY = "lane_lock";

const ACQUIRE_SQL = `INSERT INTO meta (key, value) VALUES (?1, ?2)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value
  WHERE json_extract(meta.value, '$.expires_at') < CAST(?3 AS INTEGER)
     OR json_extract(meta.value, '$.owner') = ?4`;

const RELEASE_SQL = "DELETE FROM meta WHERE key = ?1 AND json_extract(value, '$.owner') = ?2";

const BUSY_DATABASE_ERROR = /429|7429|D1 DB is overloaded|too many resources consumed|long-running import|import is in progress/i;

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function timeOf(ms: number | undefined): string {
  const date = new Date(ms ?? Number.NaN);
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString();
}

async function holderOf(query: LockQuery): Promise<LockHolder | null> {
  const [row] = await query("SELECT value FROM meta WHERE key = ?1", [LANE_LOCK_KEY]);
  return typeof row?.value === "string" ? (JSON.parse(row.value) as LockHolder) : null;
}

async function tryAcquire(query: LockQuery, owner: string, now: number, ttlMs: number): Promise<LockHolder | null> {
  const value = JSON.stringify({ owner, expires_at: now + ttlMs });
  await query(ACQUIRE_SQL, [LANE_LOCK_KEY, value, String(now), owner]);
  return holderOf(query);
}

/**
 * Run `work` while this owner holds the lane lock. Every writer of the
 * Worker's D1 binding and lane vars (a deploy, a promote, a state change)
 * takes it, so none of them overwrites another's settings. A holder that
 * crashed loses the lock when its TTL ends.
 */
export async function withLaneLock<T>(query: LockQuery, options: LaneLockOptions, work: () => Promise<T>): Promise<T> {
  const ttlMs = options.ttlMs ?? 15 * 60_000;
  const waitMs = options.waitMs ?? 20 * 60_000;
  const pollMs = options.pollMs ?? 15_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  const log = options.log ?? (() => {});

  const deadline = now() + waitMs;
  let holder: LockHolder | null = null;
  for (;;) {
    try {
      holder = await tryAcquire(query, options.owner, now(), ttlMs);
      if (holder?.owner === options.owner) break;
      log(`lane lock is held by ${holder?.owner} until ${timeOf(holder?.expires_at)}, waiting`);
    } catch (err) {
      if (!BUSY_DATABASE_ERROR.test(err instanceof Error ? err.message : String(err))) throw err;
      log(`lane lock query failed (${String(err)}), waiting`);
    }
    if (now() + pollMs > deadline) {
      throw new Error(
        `lane lock is held by ${holder?.owner ?? "an unknown owner"}; gave up after ${Math.round(waitMs / 1000)} s`,
      );
    }
    await sleep(pollMs);
  }

  log(`lane lock taken by ${options.owner}`);
  try {
    return await work();
  } finally {
    try {
      await query(RELEASE_SQL, [LANE_LOCK_KEY, options.owner]);
      log(`lane lock released by ${options.owner}`);
    } catch (err) {
      log(`lane lock release failed (${String(err)}); it ends at its TTL`);
    }
  }
}
