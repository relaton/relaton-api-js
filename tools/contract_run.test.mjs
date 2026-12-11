import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../packages/relaton-api/contract/run.mjs", import.meta.url));
const OVERLOADED = "https://api.relaton.org/problems/overloaded";

function problem(type, status) {
  return { status, headers: { "content-type": "application/problem+json", "retry-after": "0" }, body: JSON.stringify({ type, status }) };
}

const OK = { status: 200, headers: { "content-type": "application/json" }, body: '{"items":[]}' };

async function runAgainst(answers) {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    res.writeHead(answer.status, answer.headers);
    res.end(answer.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "contract-"));
  const fixtures = join(dir, "fixtures.json");
  await writeFile(fixtures, JSON.stringify({
    version: "test",
    fixtures: [{ name: "collection", path: "/v3/documents", expect: { status: 200, bodyContains: ['"items"'] } }],
  }));
  const child = spawn(process.execPath, [runner], {
    env: { ...process.env, RELATON_API_BASE_URL: `http://127.0.0.1:${server.address().port}`, RELATON_CONTRACT_FIXTURES: fixtures },
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  server.close();
  return { code, output, calls: calls.length };
}

test("a pass reports the status and the time", async () => {
  const { code, output, calls } = await runAgainst([OK]);
  assert.equal(code, 0);
  assert.equal(calls, 1);
  assert.match(output, /^ok {3}collection \[200, \d+ ms\]$/m);
});

test("an overloaded 503 is tried twice more and passes on a correct answer", async () => {
  const { code, output, calls } = await runAgainst([problem(OVERLOADED, 503), OK]);
  assert.equal(code, 0);
  assert.equal(calls, 2);
  assert.match(output, /^ok {3}collection \[200, \d+ ms, retried after 503 .*overloaded\]$/m);
});

test("an overloaded 503 is retried the documented backoff twice, then fails with the problem type", async () => {
  const { code, output, calls } = await runAgainst([problem(OVERLOADED, 503)]);
  assert.equal(code, 1);
  // 1 initial call + RETRY_ATTEMPTS (2): an import window holds the
  // database for minutes, so a single 15 s-bound retry landed mid-window
  // and failed whichever fixtures crossed it (relaton-api-js#235).
  assert.equal(calls, 3);
  assert.match(output, /^FAIL collection .*\n {5}status 503 != 200 \(https:\/\/api\.relaton\.org\/problems\/overloaded, \d+ ms\)$/m);
});

test("any other failure is not tried again", async () => {
  const { code, calls } = await runAgainst([problem("about:blank", 404), OK]);
  assert.equal(code, 1);
  assert.equal(calls, 1);
});
