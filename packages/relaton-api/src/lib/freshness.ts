// The freshness SLA of the indexed flavors (relaton-api-js#358).
//
// `GET /v3/flavors` reports, per flavor, the dataset's last commit
// (`last_modified`), the index generation that ingested it (`indexed_at`),
// and whether the fleet still ingests the dataset (`ingest`). The dataset
// horizon a 404 reports (relaton-api-js#354) is only as fresh as that row:
// an ingest-enabled flavor whose index lags its dataset, or whose index has
// not been refreshed, lets an authoritative negative outlive the source.
//
// The SLA applies to `ingest: true` flavors:
//   - lag: `indexed_at` is more than FRESHNESS_LAG_HOURS after the
//     dataset's own horizon (`last_modified`, a date read at UTC midnight).
//   - age: `indexed_at` is more than FRESHNESS_AGE_HOURS old — the hourly
//     stale sweep touches `indexed_at` when an unchanged dataset is
//     verified, so only a flavor that stopped being swept fails this.
export const FRESHNESS_LAG_HOURS = 48;
export const FRESHNESS_AGE_HOURS = 26;

export interface FreshnessFlavor {
  flavor: string;
  last_modified: string | null;
  indexed_at: string;
  ingest: boolean;
}

export interface FreshnessProblem {
  flavor: string;
  problem: "lag" | "age";
  detail: string;
  hours: number;
}

export interface FreshnessSla {
  lag_hours: number;
  age_hours: number;
}

export const FRESHNESS_SLA: FreshnessSla = {
  lag_hours: FRESHNESS_LAG_HOURS,
  age_hours: FRESHNESS_AGE_HOURS,
};

function hours(fromMs: number, toMs: number): number {
  return Math.round(((toMs - fromMs) / 3_600_000) * 10) / 10;
}

/**
 * The SLA breaches of a flavor list, at `now`. A row whose `indexed_at` is
 * not a parseable instant cannot be measured and is skipped (the ingest
 * always stamps a valid ISO instant).
 */
export function freshnessProblems(
  flavors: FreshnessFlavor[],
  now: Date = new Date(),
  sla: FreshnessSla = FRESHNESS_SLA,
): FreshnessProblem[] {
  const problems: FreshnessProblem[] = [];
  for (const flavor of flavors) {
    if (!flavor.ingest) continue;
    const indexedMs = Date.parse(flavor.indexed_at);
    if (!Number.isFinite(indexedMs)) continue;
    const ageHours = hours(indexedMs, now.getTime());
    if (ageHours > sla.age_hours) {
      problems.push({
        flavor: flavor.flavor,
        problem: "age",
        detail: `indexed_at ${flavor.indexed_at} is ${ageHours} h old (SLA ${sla.age_hours} h)`,
        hours: ageHours,
      });
    }
    if (flavor.last_modified) {
      const modifiedMs = Date.parse(flavor.last_modified);
      if (Number.isFinite(modifiedMs) && indexedMs > modifiedMs) {
        const lagHours = hours(modifiedMs, indexedMs);
        if (lagHours > sla.lag_hours) {
          problems.push({
            flavor: flavor.flavor,
            problem: "lag",
            detail: `indexed_at ${flavor.indexed_at} lags last_modified ${flavor.last_modified} by ${lagHours} h (SLA ${sla.lag_hours} h)`,
            hours: lagHours,
          });
        }
      }
    }
  }
  return problems;
}
