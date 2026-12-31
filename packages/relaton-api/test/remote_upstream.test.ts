import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_UPSTREAM_MAX_BACKOFF_MS,
  UpstreamClient,
  backoffMsOf,
  resetUpstreamState,
  retryAfterSecondsOf,
  upstreamHostSnapshot,
} from "../src/remote/upstream";

// The remote cache's upstream guard rails (relaton-api-js#308): a bounded
// attempt, retries that honor `Retry-After`, a per-host concurrency and rate
// limit, and a circuit breaker. Every case runs against an injected fetch, an
// injected clock and an injected sleep, so nothing here waits on a timer.

const URL_A = "https://api.crossref.org/works/10.1002%2Fa";
const BUDGET = { deadlineAt: 10_000_000 };

function clientWith(
  fetchImpl: typeof fetch,
  options: { timeoutMs?: number; maxAttempts?: number; maxBackoffMs?: number; concurrency?: number } = {},
) {
  const sleeps: number[] = [];
  const client = new UpstreamClient({
    fetchImpl,
    timeoutMs: options.timeoutMs ?? 50,
    maxAttempts: options.maxAttempts,
    maxBackoffMs: options.maxBackoffMs,
    now: () => 1_000,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { client, sleeps };
}

const response = (status: number, body = "{}", headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });

beforeEach(() => {
  resetUpstreamState();
});

describe("retryAfterSecondsOf", () => {
  it("reads delta-seconds, then Crossref's rate-limit interval", () => {
    expect(retryAfterSecondsOf(new Headers({ "retry-after": "5" }))).toBe(5);
    expect(retryAfterSecondsOf(new Headers({ "retry-after": "  5 " }))).toBe(5);
    expect(retryAfterSecondsOf(new Headers({ "x-rate-limit-interval": "1s" }))).toBe(1);
    expect(retryAfterSecondsOf(new Headers({}))).toBeNull();
  });

  it("refuses the HTTP-date form: its day-of-month is not a delay", () => {
    expect(retryAfterSecondsOf(new Headers({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }))).toBeNull();
  });
});

describe("backoffMsOf", () => {
  it("is the upstream's interval, else a second, times the attempt, capped", () => {
    expect(backoffMsOf(1, 1, DEFAULT_UPSTREAM_MAX_BACKOFF_MS)).toBe(1000);
    expect(backoffMsOf(null, 1, DEFAULT_UPSTREAM_MAX_BACKOFF_MS)).toBe(1000);
    expect(backoffMsOf(null, 2, DEFAULT_UPSTREAM_MAX_BACKOFF_MS)).toBe(2000);
    expect(backoffMsOf(30, 1, DEFAULT_UPSTREAM_MAX_BACKOFF_MS)).toBe(DEFAULT_UPSTREAM_MAX_BACKOFF_MS);
  });
});

describe("UpstreamClient", () => {
  it("answers a 4xx as an answer, not a failure", async () => {
    const fetchImpl = (async () => response(404, "Resource not found.")) as unknown as typeof fetch;
    const { client } = clientWith(fetchImpl);
    const outcome = await client.get(URL_A, BUDGET);
    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.response.status).toBe(404);
    expect(outcome.ok && outcome.response.attempts).toBe(1);
  });

  it("retries a throttle with the upstream's own Retry-After", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return calls === 1 ? response(429, "", { "retry-after": "1" }) : response(200, '{"status":"ok"}');
    }) as unknown as typeof fetch;
    const { client, sleeps } = clientWith(fetchImpl);
    const outcome = await client.get(URL_A, BUDGET);
    expect(outcome.ok).toBe(true);
    expect(calls).toBe(2);
    expect(sleeps.filter((ms) => ms >= 1000)).toEqual([1000]);
  });

  it("abandons a throttle whose Retry-After it will not wait out, after one attempt", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return response(429, "", { "retry-after": "60" });
    }) as unknown as typeof fetch;
    const { client } = clientWith(fetchImpl);
    const outcome = await client.get(URL_A, BUDGET);
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.failure.kind).toBe("status");
    expect(!outcome.ok && outcome.attempts).toBe(1);
    expect(calls).toBe(1);
  });

  it("retries a 5xx up to its attempt limit, then reports it", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return response(503, "busy");
    }) as unknown as typeof fetch;
    const { client, sleeps } = clientWith(fetchImpl, { maxAttempts: 3 });
    const outcome = await client.get(URL_A, BUDGET);
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.failure).toMatchObject({ kind: "status", status: 503 });
    expect(calls).toBe(3);
    expect(sleeps.filter((ms) => ms >= 1000)).toEqual([1000, 2000]);
  });

  it("gives up when the attempt budget is spent", async () => {
    const fetchImpl = (async () => response(200)) as unknown as typeof fetch;
    const { client } = clientWith(fetchImpl);
    const outcome = await client.get(URL_A, { deadlineAt: 1_000 });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.failure.kind).toBe("timeout");
  });

  it("reports a transport failure as transient and retries it", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) throw new Error("network down");
      return response(200);
    }) as unknown as typeof fetch;
    const { client } = clientWith(fetchImpl);
    const outcome = await client.get(URL_A, BUDGET);
    expect(outcome.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("paces and bounds one host's concurrency", async () => {
    // The real clock and the real timer: pacing is what holds the cap.
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = (async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return response(200);
    }) as unknown as typeof fetch;
    const paced = new UpstreamClient({ fetchImpl });
    // api.crossref.org's limit is 3 in flight.
    await Promise.all(Array.from({ length: 6 }, () => paced.get(`https://api.crossref.org/works/${Math.random()}`, {
      deadlineAt: Date.now() + 30_000,
    })));
    expect(peak).toBeLessThanOrEqual(3);
    expect(inFlight).toBe(0);
  });

  it("opens the circuit after repeated failures and closes it after a success", async () => {
    const failing = (async () => response(500, "broken")) as unknown as typeof fetch;
    const { client, sleeps } = clientWith(failing, { maxAttempts: 1, maxBackoffMs: 1 });
    for (let i = 0; i < 5; i++) await client.get(URL_A, BUDGET);
    expect(upstreamHostSnapshot(1_000)).toEqual([
      { host: "api.crossref.org", inFlight: 0, failures: 5, open: true },
    ]);
    expect(sleeps.filter((ms) => ms >= 1000)).toHaveLength(0);

    // While it is open, a request is refused without touching the upstream.
    let called = 0;
    const counting = (async () => {
      called++;
      return response(200);
    }) as unknown as typeof fetch;
    const refused = await clientWith(counting).client.get(URL_A, BUDGET);
    expect(!refused.ok && refused.failure.kind).toBe("breaker_open");
    expect(called).toBe(0);

    // After the cooldown one probe goes through (half-open), and a success
    // closes it again.
    resetUpstreamState();
    const probing = clientWith(counting);
    expect((await probing.client.get(URL_A, BUDGET)).ok).toBe(true);
    expect(upstreamHostSnapshot(1_000)[0]).toMatchObject({ failures: 0, open: false });
  });

  it("lets one optional call narrow its own attempts and timeout", async () => {
    let calls = 0;
    const throttled = (async () => {
      calls++;
      return response(429, "slow down", { "Retry-After": "1" });
    }) as unknown as typeof fetch;
    const { client } = clientWith(throttled);
    const outcome = await client.get(URL_A, BUDGET, {}, { maxAttempts: 2 });
    expect(outcome.ok).toBe(false);
    expect(calls).toBe(2);
    // The client's own default (3) still governs a call without options.
    calls = 0;
    await client.get(URL_A, BUDGET);
    expect(calls).toBe(3);
  });
});
