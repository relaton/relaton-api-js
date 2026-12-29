import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LATENCY_BUDGETS_MS, budgetOutcome, latencyVerdicts, overBudgetRoutes, rowsOf, verdictTable } from "./latency_budget.mjs";

const budgets = { "/v3/documents": 200, "/v3/resolve": 200 };

test("a route under its budget passes", () => {
  const verdicts = latencyVerdicts([{ route: "/v3/resolve", p95: "120", requests: "500" }], budgets, 50);
  assert.deepEqual(verdicts.find((verdict) => verdict.route === "/v3/resolve"), {
    route: "/v3/resolve", budget: 200, p95: 120, requests: 500, edgeHitPercent: null, outcome: "ok",
  });
});

test("a route over its budget fails", () => {
  const verdicts = latencyVerdicts([{ route: "/v3/documents", p95: 850.4, requests: 90 }], budgets, 50);
  assert.equal(verdicts.find((verdict) => verdict.route === "/v3/documents").outcome, "over");
  assert.deepEqual(overBudgetRoutes(verdicts).map((verdict) => verdict.route), ["/v3/documents"]);
});

test("a route with too few requests is not judged", () => {
  const verdicts = latencyVerdicts([{ route: "/v3/documents", p95: 9000, requests: 12 }], budgets, 50);
  assert.equal(verdicts.find((verdict) => verdict.route === "/v3/documents").outcome, "too_few_requests");
  assert.deepEqual(overBudgetRoutes(verdicts), []);
});

test("a budgeted route without data is reported, not failed", () => {
  const verdicts = latencyVerdicts([], budgets, 50);
  assert.deepEqual(verdicts.map((verdict) => verdict.outcome), ["no_data", "no_data"]);
  assert.deepEqual(overBudgetRoutes(verdicts), []);
});

test("routes without a budget are ignored", () => {
  const verdicts = latencyVerdicts([{ route: "/v3/flavors", p95: 5000, requests: 900 }], budgets, 50);
  assert.deepEqual(verdicts.map((verdict) => verdict.route), ["/v3/documents", "/v3/resolve"]);
});

test("the default budgets hold search, resolve and the timeline to 200 ms", () => {
  assert.deepEqual(LATENCY_BUDGETS_MS, {
    "/v3/documents": 200, "/v3/documents/:key/timeline": 200, "/v3/resolve": 200, "/v3/search": 200,
  });
});

test("the workflow reads every budgeted route", () => {
  const workflow = readFileSync(new URL("../.github/workflows/latency-budget.yml", import.meta.url), "utf8");
  for (const route of Object.keys(LATENCY_BUDGETS_MS)) assert.ok(workflow.includes(`'${route}'`), route);
});

test("an unreadable p95 is an error, not a pass", () => {
  assert.throws(() => latencyVerdicts([{ route: "/v3/resolve", p95: null, requests: 500 }], budgets, 50), /unreadable p95/);
});

test("the budget outcome is in_budget only when every route is ok", () => {
  const ok = { route: "/v3/resolve", p95: 100, requests: 90 };
  assert.equal(budgetOutcome(latencyVerdicts([ok, { ...ok, route: "/v3/documents" }], budgets, 50)), "in_budget");
  assert.equal(budgetOutcome(latencyVerdicts([ok], budgets, 50)), "inconclusive");
  assert.equal(budgetOutcome(latencyVerdicts([ok, { route: "/v3/documents", p95: 100, requests: 3 }], budgets, 50)), "inconclusive");
  assert.equal(budgetOutcome(latencyVerdicts([], budgets, 50)), "no_data");
  assert.equal(budgetOutcome(latencyVerdicts([{ ...ok, p95: 999 }], budgets, 50)), "over");
});

test("rowsOf reads the AE SQL JSON answer", () => {
  assert.deepEqual(rowsOf({ meta: [], data: [{ route: "/v3/resolve" }], rows: 1 }), [{ route: "/v3/resolve" }]);
});

test("rowsOf rejects an answer without a data array", () => {
  assert.throws(() => rowsOf({ errors: ["bad query"] }), /no data array/);
});

test("the edge hits are a share of the requests", () => {
  const [verdict] = latencyVerdicts([{ route: "/v3/resolve", p95: 90, requests: "200", edge_hits: "50" }], { "/v3/resolve": 200 }, 50);
  assert.equal(verdict.edgeHitPercent, 25);
  assert.match(verdictTable([verdict]), /^\| `\/v3\/resolve` \| 90 \| 200 \| 200 \| 25% \| ok \|$/m);
});

test("the edge hits do not change the outcome", () => {
  const row = { route: "/v3/resolve", p95: 250, requests: 200 };
  const outcomes = ["0", "200", undefined].map((edge_hits) =>
    latencyVerdicts([{ ...row, edge_hits }], { "/v3/resolve": 200 }, 50)[0].outcome);
  assert.deepEqual(outcomes, ["over", "over", "over"]);
});

test("the workflow reads the edge hits", () => {
  const workflow = readFileSync(new URL("../.github/workflows/latency-budget.yml", import.meta.url), "utf8");
  assert.match(workflow, /blob5 = 'hit'.* AS edge_hits/);
});

test("verdictTable renders one markdown row per budgeted route", () => {
  const table = verdictTable(latencyVerdicts([{ route: "/v3/resolve", p95: 250, requests: 60 }], budgets, 50));
  assert.match(table, /^\| route \| p95 \(ms\) \| budget \(ms\) \| requests \| edge hits \| outcome \|$/m);
  assert.match(table, /^\| `\/v3\/resolve` \| 250 \| 200 \| 60 \| - \| over \|$/m);
  assert.match(table, /^\| `\/v3\/documents` \| - \| 200 \| 0 \| - \| no_data \|$/m);
});
