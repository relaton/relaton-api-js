#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const LATENCY_BUDGETS_MS = {
  "/v3/documents": 200, "/v3/documents/:key/timeline": 200, "/v3/resolve": 200, "/v3/search": 200,
};
export const MIN_REQUESTS = 50;

export function rowsOf(answer) {
  if (!Array.isArray(answer?.data)) throw new Error(`the AE SQL answer has no data array: ${JSON.stringify(answer).slice(0, 200)}`);
  return answer.data;
}

function edgeHitPercentOf(edgeHits, requests) {
  const percent = Math.round((100 * Number(edgeHits)) / requests);
  return Number.isFinite(percent) ? percent : null;
}

export function latencyVerdicts(rows, budgets = LATENCY_BUDGETS_MS, minRequests = MIN_REQUESTS) {
  return Object.entries(budgets).map(([route, budget]) => {
    const row = rows.find((candidate) => candidate.route === route);
    if (!row) return { route, budget, p95: null, requests: 0, edgeHitPercent: null, outcome: "no_data" };
    const p95 = Math.round(Number(row.p95));
    const requests = Number(row.requests);
    if (row.p95 === null || !Number.isFinite(p95)) throw new Error(`unreadable p95 for ${route}: ${JSON.stringify(row.p95)}`);
    const outcome = requests < minRequests ? "too_few_requests" : p95 > budget ? "over" : "ok";
    return { route, budget, p95, requests, edgeHitPercent: edgeHitPercentOf(row.edge_hits, requests), outcome };
  });
}

export function overBudgetRoutes(verdicts) {
  return verdicts.filter((verdict) => verdict.outcome === "over");
}

export function budgetOutcome(verdicts) {
  if (overBudgetRoutes(verdicts).length) return "over";
  if (verdicts.every((verdict) => verdict.outcome === "ok")) return "in_budget";
  if (verdicts.every((verdict) => verdict.outcome === "no_data")) return "no_data";
  return "inconclusive";
}

export function verdictTable(verdicts) {
  const rows = verdicts.map(({ route, p95, budget, requests, edgeHitPercent, outcome }) =>
    `| \`${route}\` | ${p95 ?? "-"} | ${budget} | ${requests} | ${edgeHitPercent === null ? "-" : `${edgeHitPercent}%`} | ${outcome} |`);
  return ["| route | p95 (ms) | budget (ms) | requests | edge hits | outcome |", "|---|---|---|---|---|---|", ...rows].join("\n");
}

const EXIT_CODES = { in_budget: 0, over: 1, inconclusive: 3, no_data: 4 };
const EXIT_UNREADABLE_ANSWER = 2;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let verdicts;
  try {
    verdicts = latencyVerdicts(rowsOf(JSON.parse(readFileSync(0, "utf8"))));
  } catch (error) {
    console.error(error.message);
    process.exit(EXIT_UNREADABLE_ANSWER);
  }
  process.stdout.write(`${verdictTable(verdicts)}\n`);
  process.exit(EXIT_CODES[budgetOutcome(verdicts)]);
}
