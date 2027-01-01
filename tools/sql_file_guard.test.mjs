import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { guardSqlFile, nulByteLine } from "./sql_file_guard.mjs";

const cliPath = fileURLToPath(new URL("./sql_file_guard.mjs", import.meta.url));

function withTempSql(name, content, run) {
  const dir = mkdtempSync(join(tmpdir(), "sql-guard-"));
  try {
    const path = join(dir, name);
    writeFileSync(path, content);
    return run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("nulByteLine finds the first raw NUL byte and its line", () => {
  assert.equal(nulByteLine(Buffer.from("INSERT INTO t VALUES ('a');\n")), null);
  assert.equal(nulByteLine(Buffer.from("line one\nline two\n")), null);
  // The 2026-11-12 case: a literal with a NUL between two letters.
  assert.equal(nulByteLine(Buffer.from("INSERT INTO t VALUES ('durin\u0000g');\nINSERT INTO t VALUES ('after');\n")), 1);
  assert.equal(nulByteLine(Buffer.from("a\nb\nINSERT INTO t VALUES ('x\u0000y');\n")), 3);
  // A NUL after other multi-byte UTF-8 must count lines on bytes, not chars.
  assert.equal(nulByteLine(Buffer.from("é\né\u0000")), 2);
});

test("guardSqlFile passes a clean file and refuses one with a NUL byte", () => {
  withTempSql("clean.sql", "INSERT INTO t (v) VALUES ('during');\n", (path) => {
    assert.doesNotThrow(() => guardSqlFile(path));
  });
  withTempSql("nul.sql", "INSERT INTO t (v) VALUES ('before');\nINSERT INTO t (v) VALUES ('durin\u0000g');\n", (path) => {
    assert.throws(() => guardSqlFile(path), /raw NUL byte at line 2.*relaton-api-js#155/s);
  });
});

test("the CLI exits non-zero naming the file and line, and 0 for clean files", () => {
  const clean = withTempSql("clean.sql", "SELECT 1;\n", (path) => spawnSync(process.execPath, [cliPath, path], { encoding: "utf8" }));
  assert.equal(clean.status, 0);
  const bad = withTempSql(
    "bad.sql",
    "INSERT INTO t VALUES ('ok');\nINSERT INTO t VALUES ('a\u0000b');\nINSERT INTO t VALUES ('after');\n",
    (path) => spawnSync(process.execPath, [cliPath, path], { encoding: "utf8" }),
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /bad\.sql: raw NUL byte at line 2/);
});
