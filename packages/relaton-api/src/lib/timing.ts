export interface TimingTotals {
  grammarsTried: number;
  enginesLoaded: number;
  d1Ms: number;
  rowsRead: number;
}

const GRAMMARS = "grammars";
const ENGINES = "engines";

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The phases of one request: wall time per phase, D1 totals from the
 * result meta, and counters. The Workers clock moves only on I/O, so a
 * phase of pure CPU reads 0 ms there: count that work instead. */
export class PhaseTimings {
  private readonly phases = new Map<string, number>();
  private readonly counters = new Map<string, number>();
  private d1Ms = 0;
  private rowsRead = 0;
  private hasD1 = false;

  constructor(private readonly clock: () => number = Date.now) {}

  async measure<T>(name: string, work: () => Promise<T>): Promise<T> {
    const started = this.clock();
    try {
      return await work();
    } finally {
      this.phases.set(name, (this.phases.get(name) ?? 0) + this.clock() - started);
    }
  }

  add(name: string, count = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + count);
  }

  d1(results: D1Result | readonly D1Result[]): void {
    for (const result of Array.isArray(results) ? results : [results as D1Result]) {
      const meta = result?.meta as Partial<D1Meta> | undefined;
      this.hasD1 = true;
      this.d1Ms += meta?.duration ?? 0;
      this.rowsRead += meta?.rows_read ?? 0;
    }
  }

  totals(): TimingTotals {
    return {
      grammarsTried: this.counters.get(GRAMMARS) ?? 0,
      enginesLoaded: this.counters.get(ENGINES) ?? 0,
      d1Ms: rounded(this.d1Ms),
      rowsRead: this.rowsRead,
    };
  }

  serverTiming(): string {
    const metrics = [...this.phases].map(([name, ms]) => `${name};dur=${rounded(ms)}`);
    if (this.hasD1) metrics.push(`d1;dur=${rounded(this.d1Ms)};desc="rows_read=${this.rowsRead}"`);
    for (const [name, count] of this.counters) metrics.push(`${name};desc="${count}"`);
    return metrics.join(", ");
  }
}

const requestTimings = new WeakMap<Request, PhaseTimings>();

export function timingsFor(request: Request): PhaseTimings {
  let timings = requestTimings.get(request);
  if (!timings) {
    timings = new PhaseTimings();
    requestTimings.set(request, timings);
  }
  return timings;
}

export function recordedTimings(request: Request): PhaseTimings | undefined {
  return requestTimings.get(request);
}

let isolateServedRequest = false;

export function isColdIsolate(): boolean {
  const isCold = !isolateServedRequest;
  isolateServedRequest = true;
  return isCold;
}

export const PARSE_COUNTERS = { grammars: GRAMMARS, engines: ENGINES } as const;
