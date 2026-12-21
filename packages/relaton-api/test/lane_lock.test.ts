import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { LANE_LOCK_KEY, withLaneLock, type LockQuery } from "../src/lib/lane_lock";

const query: LockQuery = async (sql, params) =>
  (await env.DB.prepare(sql).bind(...params).all<Record<string, unknown>>()).results ?? [];

async function lockRow(): Promise<{ owner: string; expires_at: number } | null> {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?1").bind(LANE_LOCK_KEY).first<{ value: string }>();
  return row ? JSON.parse(row.value) : null;
}

async function holdLock(owner: string, expiresAt: number) {
  await env.DB
    .prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .bind(LANE_LOCK_KEY, JSON.stringify({ owner, expires_at: expiresAt }))
    .run();
}

function fakeClock(start = 1_000_000) {
  const clock = { now: start, sleeps: [] as number[] };
  return {
    clock,
    now: () => clock.now,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      clock.now += ms;
    },
  };
}

describe("lane lock", () => {
  beforeAll(async () => {
    await env.DB.batch(splitSqlStatements(schemaSql).map((statement) => env.DB.prepare(statement)));
  });

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM meta WHERE key = ?1").bind(LANE_LOCK_KEY).run();
  });

  it("runs the work while it holds the lock, then releases it", async () => {
    const { now, sleep } = fakeClock();
    let heldDuringWork: { owner: string } | null = null;

    const result = await withLaneLock(query, { owner: "gha:1:deploy", now, sleep }, async () => {
      heldDuringWork = await lockRow();
      return "done";
    });

    expect(result).toBe("done");
    expect(heldDuringWork).toMatchObject({ owner: "gha:1:deploy" });
    expect(await lockRow()).toBeNull();
  });

  it("waits while another owner holds the lock, and takes it after the expiry", async () => {
    const { clock, now, sleep } = fakeClock();
    await holdLock("gha:2:ingest", clock.now + 40_000);

    await withLaneLock(query, { owner: "gha:1:deploy", now, sleep, pollMs: 15_000 }, async () => {
      expect(await lockRow()).toMatchObject({ owner: "gha:1:deploy" });
    });

    expect(clock.sleeps).toEqual([15_000, 15_000, 15_000]);
  });

  it("gives up after the wait limit and names the holder", async () => {
    const { clock, now, sleep } = fakeClock();
    await holdLock("local:mac", clock.now + 3_600_000);

    await expect(
      withLaneLock(query, { owner: "gha:1:deploy", now, sleep, pollMs: 15_000, waitMs: 60_000 }, async () => "never"),
    ).rejects.toThrow(/lane lock is held by local:mac/);
    expect(await lockRow()).toMatchObject({ owner: "local:mac" });
  });

  it("does not delete a lock that another owner took over", async () => {
    const { clock, now, sleep } = fakeClock();

    await withLaneLock(query, { owner: "gha:1:deploy", now, sleep }, async () => {
      await holdLock("gha:3:ingest", clock.now + 60_000);
    });

    expect(await lockRow()).toMatchObject({ owner: "gha:3:ingest" });
  });

  it("releases the lock when the work fails", async () => {
    const { now, sleep } = fakeClock();

    await expect(
      withLaneLock(query, { owner: "gha:1:deploy", now, sleep }, async () => {
        throw new Error("wrangler deploy exited 1");
      }),
    ).rejects.toThrow("wrangler deploy exited 1");
    expect(await lockRow()).toBeNull();
  });

  it("waits while an import runs on the lock database", async () => {
    const { clock, now, sleep } = fakeClock();
    let isFirstCall = true;
    const importing: LockQuery = async (sql, params) => {
      if (isFirstCall) {
        isFirstCall = false;
        throw new Error("D1_ERROR: Currently processing a long-running import.");
      }
      return query(sql, params);
    };

    await withLaneLock(importing, { owner: "gha:1:deploy", now, sleep, pollMs: 15_000 }, async () => {});

    expect(clock.sleeps).toEqual([15_000]);
  });

  it("tries again when D1 is overloaded during the acquire", async () => {
    const { clock, now, sleep } = fakeClock();
    let isFirstCall = true;
    const busy: LockQuery = async (sql, params) => {
      if (isFirstCall) {
        isFirstCall = false;
        throw new Error("D1 DB is overloaded. Too many requests queued. [code: 7429]");
      }
      return query(sql, params);
    };

    await withLaneLock(busy, { owner: "gha:1:deploy", now, sleep, pollMs: 15_000 }, async () => {});

    expect(clock.sleeps).toEqual([15_000]);
  });
});
