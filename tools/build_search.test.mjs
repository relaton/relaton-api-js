import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const test = (name, body) => nodeTest(name, { timeout: 10_000 }, body);

const SCRIPT = fileURLToPath(new URL("./build_search.sh", import.meta.url));

async function withStubApi(respond, run) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://stub");
    requests.push(url.searchParams.get("cursor") ?? "");
    const { status, body } = respond(url, requests.length);
    response.writeHead(status, { "Content-Type": "text/plain" });
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    server.close();
  }
}

function runScript(baseUrl, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn("bash", [SCRIPT], {
      env: { PATH: process.env.PATH, BASE_URL: baseUrl, ADMIN_TOKEN: "token", RETRY_DELAY: "0", ...extraEnv },
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ code, output }));
  });
}

const page = (nextCursor, scanned = 300) => ({ status: 200, body: JSON.stringify({ scanned, nextCursor }) });

test("the walk starts at START_CURSOR", async () => {
  await withStubApi(() => page(null, 5), async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl, { START_CURSOR: "GOST R 22.9.28-2015" });
    assert.equal(code, 0, output);
    assert.deepEqual(requests, ["GOST R 22.9.28-2015"]);
  });
});

test("a failed page is tried again and the walk continues", async () => {
  const respond = (url, count) => {
    if (count === 2) return { status: 500, body: "build-search failed: D1_ERROR: timeout" };
    return url.searchParams.get("cursor") ? page(null, 7) : page("ISO 9001");
  };
  await withStubApi(respond, async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl);
    assert.equal(code, 0, output);
    assert.deepEqual(requests, ["", "ISO 9001", "ISO 9001"]);
    assert.match(output, /D1_ERROR: timeout/);
    assert.match(output, /build-search complete: 307 rows/);
  });
});

test("a cursor with spaces is carried to the next page", async () => {
  const respond = (url) => (url.searchParams.get("cursor") ? page(null, 1) : page("GOST R 22.9.28-2015"));
  await withStubApi(respond, async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl);
    assert.equal(code, 0, output);
    assert.deepEqual(requests, ["", "GOST R 22.9.28-2015"]);
  });
});

test("a cursor with spaces at its ends is carried unchanged", async () => {
  const respond = (url) => (url.searchParams.get("cursor") ? page(null, 1) : page(" ISO 1 "));
  await withStubApi(respond, async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl);
    assert.equal(code, 0, output);
    assert.deepEqual(requests, ["", " ISO 1 "]);
  });
});

test("a client error stops the walk without a retry", async () => {
  await withStubApi(() => ({ status: 403, body: "Forbidden." }), async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl);
    assert.notEqual(code, 0);
    assert.equal(requests.length, 1);
    assert.match(output, /HTTP 403/);
  });
});

test("a response that is not JSON stops the walk", async () => {
  await withStubApi(() => ({ status: 200, body: "<html>" }), async (baseUrl) => {
    const { code, output } = await runScript(baseUrl);
    assert.notEqual(code, 0);
    assert.match(output, /unreadable response/);
    assert.doesNotMatch(output, /build-search complete/);
  });
});

test("a page that keeps failing stops the walk with the error and the cursor", async () => {
  const respond = () => ({ status: 500, body: "build-search failed: D1_ERROR: overloaded" });
  await withStubApi(respond, async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl, { MAX_ATTEMPTS: "3", START_CURSOR: "RFC 8446" });
    assert.notEqual(code, 0);
    assert.equal(requests.length, 3);
    assert.match(output, /D1_ERROR: overloaded/);
    assert.match(output, /RFC 8446/);
  });
});

const dryPage = (nextCursor, scanned, changed, samples = []) =>
  ({ status: 200, body: JSON.stringify({ dryRun: true, scanned, nextCursor, changed, samples }) });

const undatedSample = (key) => ({ key, flavor: "iso", column: "undated_norm", stored: "ISO5", derived: "ISO19115" });

test("DRY_RUN=1 asks for dry-run pages and sums the changed keys", async () => {
  const dryRuns = [];
  const respond = (url) => {
    dryRuns.push(url.searchParams.get("dry_run"));
    return url.searchParams.get("cursor")
      ? dryPage(null, 2, { iso: { rows: 1, norm: 0, undated_norm: 1, allparts_norm: 1 } }, [undatedSample("ISO 2")])
      : dryPage("ISO 1", 300, {
        iso: { rows: 2, norm: 0, undated_norm: 2, allparts_norm: 1 },
        ietf: { rows: 1, norm: 0, undated_norm: 1, allparts_norm: 1 },
      }, [undatedSample("ISO 1")]);
  };
  await withStubApi(respond, async (baseUrl) => {
    const { code, output } = await runScript(baseUrl, { DRY_RUN: "1" });
    assert.equal(code, 0, output);
    assert.deepEqual(dryRuns, ["1", "1"]);
    const summary = JSON.parse(output.match(/^dry run summary: (.*)$/m)[1]);
    assert.deepEqual(summary.changed, {
      iso: { rows: 3, norm: 0, undated_norm: 3, allparts_norm: 2 },
      ietf: { rows: 1, norm: 0, undated_norm: 1, allparts_norm: 1 },
    });
    assert.equal(summary.scanned, 302);
    assert.deepEqual(summary.samples.map((s) => s.key), ["ISO 1", "ISO 2"]);
    assert.match(output, /build-search dry run complete: 302 rows/);
  });
});

test("DRY_RUN=1 keeps at most 5 samples for each flavor and column", async () => {
  const samples = Array.from({ length: 4 }, (_, i) => undatedSample(`ISO ${i}`));
  const otherFlavor = { ...undatedSample("RFC 1"), flavor: "ietf" };
  const respond = (url) => (url.searchParams.get("cursor")
    ? dryPage(null, 1, {}, [...samples, otherFlavor])
    : dryPage("ISO 9", 300, {}, samples));
  await withStubApi(respond, async (baseUrl) => {
    const { code, output } = await runScript(baseUrl, { DRY_RUN: "1" });
    assert.equal(code, 0, output);
    const summary = JSON.parse(output.match(/^dry run summary: (.*)$/m)[1]);
    assert.equal(summary.samples.filter((s) => s.flavor === "iso").length, 5);
    assert.equal(summary.samples.filter((s) => s.flavor === "ietf").length, 1);
  });
});

test("without DRY_RUN the walk does not ask for a dry run", async () => {
  const dryRuns = [];
  const respond = (url) => {
    dryRuns.push(url.searchParams.get("dry_run"));
    return page(null, 3);
  };
  await withStubApi(respond, async (baseUrl) => {
    const { code, output } = await runScript(baseUrl);
    assert.equal(code, 0, output);
    assert.deepEqual(dryRuns, [null]);
    assert.doesNotMatch(output, /dry run summary/);
  });
});

test("the walk logs and totals the rows each page wrote", async () => {
  const respond = (url) => ({
    status: 200,
    body: JSON.stringify(url.searchParams.get("cursor")
      ? { scanned: 4, nextCursor: null, written: 0, datesWritten: 1 }
      : { scanned: 300, nextCursor: "ISO 9001", written: 2, datesWritten: 3 }),
  });
  await withStubApi(respond, async (baseUrl) => {
    const { code, output } = await runScript(baseUrl);
    assert.equal(code, 0, output);
    assert.match(output, /scanned=300 written=2 dates_written=3 total=300/);
    assert.match(output, /build-search complete: 304 rows, 2 written, 4 dates written/);
  });
});

const keyedPage = (lastKey, nextCursor, scanned = 2) => ({
  status: 200,
  body: JSON.stringify({ scanned, lastKey, nextCursor, written: 0, datesWritten: 0 }),
});

test("the walk stops after the page that reaches END_KEY", async () => {
  const respond = (url) => {
    const cursor = url.searchParams.get("cursor");
    if (cursor === "NIST HB") return keyedPage("NIST HB 2", "NIST HB 2");
    if (cursor === "NIST HB 2") return keyedPage("NIST HD 1", "NIST HD 1");
    return keyedPage("ZZZ", null);
  };
  await withStubApi(respond, async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl, { START_CURSOR: "NIST HB", END_KEY: "NIST HC" });
    assert.equal(code, 0, output);
    assert.deepEqual(requests, ["NIST HB", "NIST HB 2"]);
    assert.match(output, /reached END_KEY=NIST HC at NIST HD 1/);
    assert.match(output, /build-search complete: 4 rows/);
  });
});

test("an empty END_KEY walks to the last page", async () => {
  const respond = (url) => (url.searchParams.get("cursor") ? keyedPage("ZZZ", null) : keyedPage("NIST HD 1", "NIST HD 1"));
  await withStubApi(respond, async (baseUrl, requests) => {
    const { code, output } = await runScript(baseUrl, { END_KEY: "" });
    assert.equal(code, 0, output);
    assert.deepEqual(requests, ["", "NIST HD 1"]);
  });
});

test("LIMIT sets the page size of each request", async () => {
  const limits = [];
  const respond = (url) => {
    limits.push(url.searchParams.get("limit"));
    return url.searchParams.get("cursor") ? page(null, 1) : page("ISO 1");
  };
  await withStubApi(respond, async (baseUrl) => {
    const { code, output } = await runScript(baseUrl, { LIMIT: "100" });
    assert.equal(code, 0, output);
    assert.deepEqual(limits, ["100", "100"]);
  });
});

test("PAGE_WAIT waits between pages, not after the last page", async () => {
  const respond = (url) => (url.searchParams.get("cursor") ? page(null, 1) : page("ISO 1"));
  await withStubApi(respond, async (baseUrl) => {
    const started = Date.now();
    const { code, output } = await runScript(baseUrl, { PAGE_WAIT: "1" });
    const elapsed = Date.now() - started;
    assert.equal(code, 0, output);
    assert.ok(elapsed >= 1000, `elapsed ${elapsed} ms`);
    assert.ok(elapsed < 1900, `elapsed ${elapsed} ms`);
  });
});

test("a PAGE_WAIT or LIMIT that is not a whole number stops before the first request", async () => {
  for (const env of [{ PAGE_WAIT: "two" }, { LIMIT: "0" }, { LIMIT: "x" }]) {
    await withStubApi(() => page(null, 1), async (baseUrl, requests) => {
      const { code } = await runScript(baseUrl, env);
      assert.notEqual(code, 0, JSON.stringify(env));
      assert.equal(requests.length, 0, JSON.stringify(env));
    });
  }
});
