import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleFiles, bundleSyntaxErrors, describeSyntaxError } from "./check_bundle.mjs";

const VALID_BUNDLE = [
  "var answer = 42;",
  "export default { fetch() { return answer; } };",
  "/*! Bundled license information:",
  "",
  "some-package/index.js:",
  "  (*! a legal comment with supp_* and no terminator *)",
  "*/",
  "",
].join("\n");

const LEGAL_COMMENT_WITH_TERMINATOR = [
  "var answer = 42;",
  "export default { fetch() { return answer; } };",
  "/*! Bundled license information:",
  "",
  "@pubid/pubid/dist/flavors/iec/grammar.worker.js:",
  "  (*! Its captures are the artifact's DECLARED wire (the position-scoped *)",
  "  (*! supplement layers supp_*/supp2_*, the collected arrays *)",
  "*/",
  "",
].join("\n");

const BROKEN_CODE = ["export default {};", "var answer = ;", ""].join("\n");

function bundleDirWith(files) {
  const dir = mkdtempSync(join(tmpdir(), "check-bundle-"));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source);
  return dir;
}

test("a valid bundle has no syntax errors", () => {
  const dir = bundleDirWith({ "index.js": VALID_BUNDLE, "README.md": "not code" });
  assert.deepEqual(bundleSyntaxErrors(dir), []);
});

test("a legal comment that contains */ is reported inside the license block", () => {
  const dir = bundleDirWith({ "index.js": LEGAL_COMMENT_WITH_TERMINATOR });
  const [error, ...rest] = bundleSyntaxErrors(dir);
  assert.equal(rest.length, 0);
  assert.equal(error.file, join(dir, "index.js"));
  assert.equal(error.line, 7);
  assert.match(error.sourceLine, /supp_\*\/supp2_\*/);
  assert.equal(error.isInLegalComments, true);
  assert.match(describeSyntaxError(error), /\/\/! comment .* contains \*\//);
});

test("a syntax error in code is reported without the legal-comment hint", () => {
  const dir = bundleDirWith({ "index.js": BROKEN_CODE });
  const [error] = bundleSyntaxErrors(dir);
  assert.equal(error.line, 2);
  assert.equal(error.isInLegalComments, false);
  assert.doesNotMatch(describeSyntaxError(error), /\/\/! comment/);
});

test("a bundle directory without code has no bundle files", () => {
  const dir = bundleDirWith({ "README.md": "not code" });
  assert.deepEqual(bundleFiles(dir), []);
});
