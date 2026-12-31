import { describe, expect, it } from "vitest";
import { READ_RETRY_ATTEMPTS, retryingRead, retryingReadDb } from "../src/lib/d1_retry";

// relaton-api-js#387: the read path retries a retryable D1 read failure
// (overload / import window) a couple of times before the 503.

describe("retryingRead", () => {
  it("retries a retryable overload twice with a 50-150 ms jittered wait, then returns the answer", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const value = await retryingRead(async () => {
      calls++;
      if (calls <= READ_RETRY_ATTEMPTS) throw new Error("D1_ERROR: D1 DB is overloaded");
      return "ok";
    }, async (ms) => {
      sleeps.push(ms);
    });
    expect(value).toBe("ok");
    expect(calls).toBe(3);
    expect(sleeps).toHaveLength(2);
    for (const ms of sleeps) {
      expect(ms).toBeGreaterThanOrEqual(50);
      expect(ms).toBeLessThan(150);
    }
  });

  it("gives up after the bounded retries and rethrows the last error", async () => {
    let calls = 0;
    await expect(retryingRead(async () => {
      calls++;
      throw new Error("D1_ERROR: D1 DB is overloaded");
    }, async () => {})).rejects.toThrow("overloaded");
    expect(calls).toBe(3);
  });

  it("does not retry an error that is not a retryable read failure", async () => {
    let calls = 0;
    await expect(retryingRead(async () => {
      calls++;
      throw new Error("no such column: other_titles");
    }, async () => {})).rejects.toThrow("no such column");
    expect(calls).toBe(1);
  });

  it("wraps a session binding so a statement retries the overload", async () => {
    let failures = 1;
    const fakeStmt = {
      bind: () => fakeStmt,
      all: async () => {
        if (failures-- > 0) throw new Error("D1_ERROR: too many resources consumed within a 10 second window");
        return { results: [{ n: 1 }], success: true, meta: {} };
      },
      first: async () => null,
      run: async () => ({ results: [], success: true, meta: {} }),
      raw: async () => [],
    };
    const fakeSession = { prepare: () => fakeStmt, batch: async () => [], getBookmark: () => null };
    const db = retryingReadDb(fakeSession as never);
    const res = await db.prepare("SELECT 1 AS n").bind().all<{ n: number }>();
    expect(res.results).toEqual([{ n: 1 }]);
    expect(failures).toBe(-1);
  });
});
