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
