import { describe, expect, it } from "vitest";
import { PhaseTimings, isColdIsolate, recordedTimings, timingsFor } from "../src/lib/timing";
import { recordRequest } from "../src/lib/obs";
import type { Env } from "../src/env";

function steppingClock(steps: number[]): () => number {
  let index = 0;
  return () => steps[Math.min(index++, steps.length - 1)]!;
}

function d1Result(duration: number, rowsRead: number): D1Result {
  return { success: true, results: [], meta: { duration, rows_read: rowsRead } } as unknown as D1Result;
}

describe("PhaseTimings", () => {
  it("sums the wall time of each phase and keeps the result of the work", async () => {
    const timings = new PhaseTimings(steppingClock([100, 112, 200, 203]));
    const first = await timings.measure("identity", async () => "rows");
    await timings.measure("identity", async () => "more rows");
    expect(first).toBe("rows");
    expect(timings.serverTiming()).toBe("identity;dur=15");
  });

  it("records the time of a phase that fails, and lets the error through", async () => {
    const timings = new PhaseTimings(steppingClock([10, 14]));
    await expect(timings.measure("prefilter", async () => { throw new Error("D1 down"); })).rejects.toThrow("D1 down");
    expect(timings.serverTiming()).toBe("prefilter;dur=4");
  });

  it("sums the D1 duration and the rows read of single results and batches", () => {
    const timings = new PhaseTimings();
    timings.d1(d1Result(1.5, 10));
    timings.d1([d1Result(2, 5), d1Result(0.25, 1)]);
    timings.d1({ success: true, results: [] } as unknown as D1Result);
    expect(timings.totals()).toEqual({ grammarsTried: 0, enginesLoaded: 0, d1Ms: 3.75, rowsRead: 16 });
    expect(timings.serverTiming()).toBe("d1;dur=3.75;desc=\"rows_read=16\"");
  });

  it("writes the counters as metrics with a description", () => {
    const timings = new PhaseTimings();
    timings.add("grammars", 39);
    timings.add("engines", 2);
    timings.add("engines");
    expect(timings.totals()).toMatchObject({ grammarsTried: 39, enginesLoaded: 3 });
    expect(timings.serverTiming()).toBe("grammars;desc=\"39\", engines;desc=\"3\"");
  });

  it("writes the phases, then the D1 totals, then the counters", async () => {
    const timings = new PhaseTimings(steppingClock([0, 7]));
    timings.add("grammars", 1);
    timings.d1(d1Result(3, 4));
    await timings.measure("parse", async () => null);
    expect(timings.serverTiming()).toBe("parse;dur=7, d1;dur=3;desc=\"rows_read=4\", grammars;desc=\"1\"");
  });
});

describe("request timings", () => {
  it("keeps one PhaseTimings for each request", () => {
    const request = new Request("http://localhost/v3/resolve?q=x");
    expect(recordedTimings(request)).toBeUndefined();
    const timings = timingsFor(request);
    expect(timingsFor(request)).toBe(timings);
    expect(recordedTimings(request)).toBe(timings);
    expect(recordedTimings(new Request("http://localhost/"))).toBeUndefined();
  });

  it("reports a cold isolate only once", () => {
    isColdIsolate();
    expect(isColdIsolate()).toBe(false);
  });
});

describe("recordRequest", () => {
  function capture(): { env: Env; points: AnalyticsEngineDataPoint[] } {
    const points: AnalyticsEngineDataPoint[] = [];
    const env = { AE: { writeDataPoint: (p: AnalyticsEngineDataPoint) => points.push(p) } } as unknown as Env;
    return { env, points };
  }

  it("keeps the first fields and adds the cold, cache and phase totals at the end", () => {
    const { env, points } = capture();
    recordRequest(env, {
      route: "/v3/resolve", method: "GET", status: 200, ms: 123.4, flavor: "iso", key: null,
      cold: true, cacheHit: false,
      totals: { grammarsTried: 39, enginesLoaded: 2, d1Ms: 7.25, rowsRead: 120 },
    });
    expect(points).toEqual([{
      indexes: ["/v3/resolve"],
      blobs: ["GET", "", "iso", "cold", "miss"],
      doubles: [200, 123, 39, 2, 7.25, 120],
    }]);
  });

  it("writes empty and zero fields when a request has no timings", () => {
    const { env, points } = capture();
    recordRequest(env, { route: "/v3/flavors", method: "GET", status: 200, ms: 5 });
    expect(points[0]!.blobs).toEqual(["GET", "", "", "warm", ""]);
    expect(points[0]!.doubles).toEqual([200, 5, 0, 0, 0, 0]);
  });
});
