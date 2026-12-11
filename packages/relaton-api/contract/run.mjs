#!/usr/bin/env node
// Contract runner (TODO.api/12): runs contract/fixtures.json against a base
// URL and exits non-zero on drift. Plain node, no framework, so the Ruby
// gem's CI can run the same file.
//   RELATON_API_BASE_URL=https://api.relaton.org node contract/run.mjs
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const base = (process.env.RELATON_API_BASE_URL ?? "https://api.relaton.org").replace(/\/+$/, "");
const only = process.argv[2];

const fixturesPath = process.env.RELATON_CONTRACT_FIXTURES ?? join(dir, "fixtures.json");
const { version, fixtures } = JSON.parse(await readFile(fixturesPath, "utf8"));

const RETRYABLE_PROBLEMS = new Set([
  "https://api.relaton.org/problems/overloaded",
  "https://api.relaton.org/problems/importing",
]);
// The API answers a retryable 503 with Retry-After: 60 - its own documented
// backoff. Waiting less re-reads mid-window (an import can hold the database
// minutes), so the runner sleeps what it is told, and tries again; two
// retries outlast any ordinary import window.
const RETRY_ATTEMPTS = 2;
const FALLBACK_RETRY_WAIT_SECONDS = 15;

async function call(url, init) {
  const started = performance.now();
  const res = await fetch(url, init);
  const body = await res.text();
  const ms = Math.round(performance.now() - started);
  return { res, body, ms, problemType: problemTypeOf(res, body) };
}

function problemTypeOf(res, body) {
  if (!(res.headers.get("content-type") ?? "").includes("problem+json")) return null;
  try {
    return JSON.parse(body).type ?? null;
  } catch {
    return null;
  }
}

function retryWaitMs(res) {
  const header = res.headers.get("retry-after");
  const seconds = header === null ? Number.NaN : Number(header);
  return (Number.isFinite(seconds) && seconds >= 0 ? seconds : FALLBACK_RETRY_WAIT_SECONDS) * 1000;
}

function isRetryable(answer) {
  return answer.res.status === 503 && RETRYABLE_PROBLEMS.has(answer.problemType);
}
console.log(`relaton-api contract v${version}: ${fixtures.length} fixtures against ${base}\n`);

let failed = 0;
for (const fixture of fixtures) {
  if (only && !fixture.name.includes(only)) continue;
  const url = `${base}${fixture.path}`;
  try {
    // A fixture is a GET unless it names a method; a `body` is sent as JSON.
    const init = { method: fixture.method ?? "GET", headers: { ...(fixture.headers ?? {}) } };
    if (fixture.body !== undefined) {
      init.body = JSON.stringify(fixture.body);
      if (!Object.keys(init.headers).some((h) => h.toLowerCase() === "content-type")) {
        init.headers["content-type"] = "application/json";
      }
    }
    let answer = await call(url, init);
    let retried = null;
    for (
      let attempt = 0;
      attempt < RETRY_ATTEMPTS &&
      isRetryable(answer) && answer.res.status !== fixture.expect?.status;
      attempt++
    ) {
      retried = `retried after ${answer.res.status} ${answer.problemType}`;
      await new Promise((resolve) => setTimeout(resolve, retryWaitMs(answer.res)));
      answer = await call(url, init);
    }
    const { res, body, ms, problemType } = answer;
    const problems = [];
    const want = fixture.expect ?? {};

    if (want.status !== undefined && res.status !== want.status) {
      problems.push(`status ${res.status} != ${want.status} (${problemType ?? "no problem type"}, ${ms} ms)`);
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (want.contentType !== undefined && contentType !== want.contentType) {
      problems.push(`content-type ${contentType} != ${want.contentType}`);
    }
    for (const needle of want.bodyContains ?? []) {
      if (!body.includes(needle)) problems.push(`body lacks ${JSON.stringify(needle)}`);
    }
    for (const [path, test] of Object.entries(want.json ?? {})) {
      const value = path.split(".").reduce((acc, key) => acc?.[key], JSON.parse(body));
      if (test === ">0" ? !(value > 0) : String(value) !== test) {
        problems.push(`json ${path}=${value} fails ${test}`);
      }
    }

    if (problems.length) {
      failed += 1;
      console.error(`FAIL ${fixture.name} (${url})`);
      for (const problem of problems) console.error(`     ${problem}`);
    } else {
      console.log(`ok   ${fixture.name} [${[res.status, `${ms} ms`, retried].filter(Boolean).join(", ")}]`);
    }
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${fixture.name} (${url})`);
    console.error(`     ${error.cause?.code ?? error.message}`);
  }
}

console.log(`\ncontract v${version}: ${fixtures.length - failed}/${fixtures.length} fixtures pass against ${base}`);
process.exit(failed ? 1 : 0);
