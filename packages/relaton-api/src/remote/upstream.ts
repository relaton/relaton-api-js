// Bounded upstream HTTP for the remote cache (relaton-api-js#308).
//
// The write path is the only place this Worker calls an upstream metadata
// service, and it runs inside a public read, so every call is bounded:
//
// - a per-attempt timeout and an overall budget, so one slow upstream cannot
//   hold a request open indefinitely;
// - at most `maxAttempts` attempts, retried only on a throttle, a 5xx or a
//   transport failure — never on a 4xx, which is an answer;
// - a backoff that honors `Retry-After` (delta-seconds only: an HTTP-date
//   would hand its day-of-month to a delay, exactly as the gem's
//   `Parser#retry_after_seconds` refuses it) and Crossref's
//   `X-Rate-Limit-Interval`, with a floor of one second so a throttle that
//   carries neither header never degenerates into an immediate retry. A
//   `Retry-After` longer than the inline cap is obeyed rather than
//   overridden: the call is abandoned, the caller serves stale, and the
//   upstream gets the quiet it asked for;
// - a per-host concurrency limit and minimum request gap, so a burst of cold
//   keys cannot fan out into a burst against one host;
// - a per-host circuit breaker, so a failing upstream is left alone for a
//   cooldown instead of being retried by every request that arrives.
//
// The gem's equivalents are `Relaton::Doi::Http`, `Relaton::Doi::Crossref`
// and `Relaton::Doi::Parser#fetch_crossref` (lib/relaton/doi/); the
// classification is deliberately the same, so this cache and a `relaton`
// client agree on what a failure means.

export interface UpstreamBudget {
  /** The wall-clock instant the whole adapter fetch must be done by. */
  deadlineAt: number;
}

export interface UpstreamResponse {
  status: number;
  headers: Headers;
  text: string;
  /** Attempts this answer took, including the first. */
  attempts: number;
  /** Time spent in pacing and backoff. */
  waitedMs: number;
}

export type UpstreamFailure =
  | { kind: "timeout"; detail: string }
  | { kind: "network"; detail: string }
  | { kind: "busy"; detail: string }
  | { kind: "breaker_open"; detail: string }
  | { kind: "status"; status: number; detail: string };

export type UpstreamOutcome =
  | { ok: true; response: UpstreamResponse }
  | { ok: false; failure: UpstreamFailure; attempts: number };

export interface UpstreamClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  maxBackoffMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface HostLimit {
  concurrency: number;
  gapMs: number;
}

// Crossref's polite pool asks for a bounded rate and a identifying agent;
// doi.org's registration-agency lookup is cheap but not free. These are per
// isolate, so a fleet of isolates multiplies them — the point is to stop one
// isolate's burst, not to police the world.
const HOST_LIMITS: Readonly<Record<string, HostLimit>> = {
  "api.crossref.org": { concurrency: 3, gapMs: 100 },
  "doi.org": { concurrency: 2, gapMs: 100 },
  // OpenLibrary is a volunteer-run service: one request per record, paced
  // like Crossref's.
  "openlibrary.org": { concurrency: 2, gapMs: 200 },
};
const DEFAULT_HOST_LIMIT: HostLimit = { concurrency: 2, gapMs: 200 };

const BREAKER_THRESHOLD = 5;
const BREAKER_COOLDOWN_MS = 30_000;
// How long a request may wait for a per-host slot before it gives up and the
// caller serves stale or answers 503.
const MAX_QUEUE_WAIT_MS = 1_000;
const SLOT_POLL_MS = 25;

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 6_000;
export const DEFAULT_UPSTREAM_MAX_BACKOFF_MS = 2_000;
export const DEFAULT_UPSTREAM_MAX_ATTEMPTS = 3;

export const UPSTREAM_USER_AGENT =
  "Relaton-API/3.0 (https://api.relaton.org; mailto:open.source@ribose.com)";

interface HostState {
  inFlight: number;
  lastRequestAt: number;
  consecutiveFailures: number;
  openUntil: number;
}

const hostStates = new Map<string, HostState>();

function hostStateOf(host: string): HostState {
  let state = hostStates.get(host);
  if (!state) {
    state = { inFlight: 0, lastRequestAt: 0, consecutiveFailures: 0, openUntil: 0 };
    hostStates.set(host, state);
  }
  return state;
}

function hostLimitOf(host: string): HostLimit {
  return HOST_LIMITS[host] ?? DEFAULT_HOST_LIMIT;
}

/** Test seam: forget every per-host counter, queue and breaker. */
export function resetUpstreamState(): void {
  hostStates.clear();
}

/** The per-host breaker and load, for a status surface. */
export function upstreamHostSnapshot(
  now: number = Date.now(),
): { host: string; inFlight: number; failures: number; open: boolean }[] {
  return [...hostStates].map(([host, state]) => ({
    host,
    inFlight: state.inFlight,
    failures: state.consecutiveFailures,
    open: state.openUntil > now,
  }));
}

/**
 * `Retry-After` as delta-seconds, else the digits of Crossref's
 * `X-Rate-Limit-Interval` (`"1s"`), else null.
 */
export function retryAfterSecondsOf(headers: Headers): number | null {
  const after = (headers.get("retry-after") ?? "").trim();
  if (/^\d+$/.test(after)) return Number(after);
  const interval = (headers.get("x-rate-limit-interval") ?? "").match(/\d+/);
  return interval ? Number(interval[0]) : null;
}

function sleepBy(sleep: ((ms: number) => Promise<void>) | undefined, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return sleep ? sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The retry delay of a throttled or failed attempt: the upstream's own
 * interval when it sends one, else one second, times the attempt, capped.
 */
export function backoffMsOf(retryAfterSeconds: number | null, attempt: number, capMs: number): number {
  const base = Math.max(retryAfterSeconds ?? 1, 1) * 1000;
  return Math.min(base * attempt, capMs);
}

export class UpstreamClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;

  constructor(options: UpstreamClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_UPSTREAM_MAX_ATTEMPTS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_UPSTREAM_MAX_BACKOFF_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep;
  }

  /**
   * One bounded GET: the answer, or the failure that means "the upstream did
   * not answer". A 4xx is an answer — the caller classifies it.
   *
   * `options` narrows this call's own bound: an optional enrichment may give
   * up sooner (a shorter `timeoutMs` or fewer `maxAttempts`) than the
   * client's default without changing the client for the rest of the fetch.
   */
  async get(
    url: string,
    budget: UpstreamBudget,
    headers: Record<string, string> = {},
    options: { timeoutMs?: number; maxAttempts?: number } = {},
  ): Promise<UpstreamOutcome> {
    const host = hostNameOf(url);
    const state = hostStateOf(host);
    const limit = hostLimitOf(host);
    const maxAttempts = Math.max(1, options.maxAttempts ?? this.maxAttempts);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let attempts = 0;
    let waitedMs = 0;

    for (;;) {
      const gate = await this.acquire(host, state, limit);
      if ("failure" in gate) return { ok: false, failure: gate.failure, attempts };
      waitedMs += gate.waitedMs;

      let outcome: Awaited<ReturnType<typeof this.attempt>>;
      try {
        outcome = await this.attempt(url, budget, headers, timeoutMs);
      } finally {
        gate.release();
      }
      attempts++;
      waitedMs += outcome.waitedMs;

      if (outcome.kind === "response") {
        const { status, responseHeaders, text } = outcome;
        // A throttle or a server failure is worth one more attempt; anything
        // else is what the upstream has to say about this identifier.
        if (status !== 429 && status < 500) {
          this.recordSuccess(state);
          return { ok: true, response: { status, headers: responseHeaders, text, attempts, waitedMs } };
        }
        if (attempts >= maxAttempts) {
          this.recordFailure(state);
          return {
            ok: false,
            failure: { kind: "status", status, detail: `${host} answered ${status}` },
            attempts,
          };
        }
        const retryAfter = retryAfterSecondsOf(responseHeaders);
        const delay = backoffMsOf(retryAfter, attempts, this.maxBackoffMs);
        if (retryAfter !== null && retryAfter * 1000 > this.maxBackoffMs) {
          // Obey the upstream's backoff instead of retrying inside it.
          this.recordFailure(state);
          return {
            ok: false,
            failure: { kind: "status", status, detail: `${host} asked for a ${retryAfter}s backoff (${status})` },
            attempts,
          };
        }
        await sleepBy(this.sleep, delay);
        waitedMs += delay;
        continue;
      }

      this.recordFailure(state);
      if (attempts >= maxAttempts) {
        return { ok: false, failure: outcome.failure, attempts };
      }
      const delay = backoffMsOf(null, attempts, this.maxBackoffMs);
      await sleepBy(this.sleep, delay);
      waitedMs += delay;
    }
  }

  private async attempt(
    url: string,
    budget: UpstreamBudget,
    headers: Record<string, string>,
    timeoutMsCap: number = this.timeoutMs,
  ): Promise<
    | { kind: "response"; status: number; responseHeaders: Headers; text: string; waitedMs: number }
    | { kind: "failure"; failure: UpstreamFailure; waitedMs: number }
  > {
    const remaining = budget.deadlineAt - this.now();
    if (remaining <= 0) {
      return { kind: "failure", failure: { kind: "timeout", detail: "upstream budget exhausted" }, waitedMs: 0 };
    }
    const timeoutMs = Math.min(timeoutMsCap, remaining);
    try {
      const res = await this.fetchImpl(url, {
        headers: { "User-Agent": UPSTREAM_USER_AGENT, Accept: "application/json", ...headers },
        signal: AbortSignal.timeout(timeoutMs),
        // An upstream answer is data, not a shared edge entry: never let a
        // fetch populate the Workers cache under this request's own key.
        cf: { cacheTtl: 0, cacheEverything: false },
        redirect: "follow",
      });
      const text = await res.text();
      return { kind: "response", status: res.status, responseHeaders: res.headers, text, waitedMs: 0 };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const timedOut = /aborted|timed? ?out/i.test(detail) || err instanceof Error && err.name === "TimeoutError";
      return {
        kind: "failure",
        failure: timedOut
          ? { kind: "timeout", detail: `no answer within ${timeoutMs}ms` }
          : { kind: "network", detail },
        waitedMs: 0,
      };
    }
  }

  /**
   * A per-host slot: refused while the breaker is open, bounded by the
   * concurrency cap and paced by the minimum gap.
   */
  private async acquire(
    host: string,
    state: HostState,
    limit: HostLimit,
  ): Promise<{ release: () => void; waitedMs: number } | { failure: UpstreamFailure }> {
    const now = this.now();
    if (state.openUntil > now) {
      return { failure: { kind: "breaker_open", detail: `${host} circuit open` } };
    }
    // Half-open: the cooldown is over, so let one probe through — and trip
    // again on the very next failure.
    if (state.openUntil > 0) {
      state.openUntil = 0;
      state.consecutiveFailures = Math.max(BREAKER_THRESHOLD - 1, 0);
    }

    const queueDeadline = now + MAX_QUEUE_WAIT_MS;
    let waitedMs = 0;
    while (state.inFlight >= limit.concurrency) {
      if (this.now() >= queueDeadline) {
        return { failure: { kind: "busy", detail: `${host} at its ${limit.concurrency} request limit` } };
      }
      await sleepBy(this.sleep, SLOT_POLL_MS);
      waitedMs += SLOT_POLL_MS;
    }
    // The slot is taken before the pacing wait, not after: a request that has
    // passed the check and is waiting out its gap already occupies the host.
    state.inFlight++;
    const gap = limit.gapMs - (this.now() - state.lastRequestAt);
    if (gap > 0) {
      await sleepBy(this.sleep, gap);
      waitedMs += gap;
    }
    state.lastRequestAt = this.now();
    return {
      release: () => {
        state.inFlight = Math.max(0, state.inFlight - 1);
      },
      waitedMs,
    };
  }

  private recordSuccess(state: HostState): void {
    state.consecutiveFailures = 0;
    state.openUntil = 0;
  }

  private recordFailure(state: HostState): void {
    state.consecutiveFailures++;
    if (state.consecutiveFailures >= BREAKER_THRESHOLD) {
      state.openUntil = this.now() + BREAKER_COOLDOWN_MS;
    }
  }
}

function hostNameOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url;
  }
}
