import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoteUnsafeLegalComments, demoteUnsafeLegalCommentsIn } from "./unsafe_legal_comments.mjs";

test("a //! line that contains */ becomes a plain line comment", () => {
  assert.equal(
    demoteUnsafeLegalComments("  //! supplement layers supp_*/supp2_*, the arrays\n"),
    "  // supplement layers supp_*/supp2_*, the arrays\n",
  );
});

test("a //! line without */ stays a legal comment", () => {
  const source = "//! The iec worker engine: a pure-TS transcription\n";
  assert.equal(demoteUnsafeLegalComments(source), source);
});

test("code that contains */ is not changed", () => {
  const source = 'const glob = "supp_*/x"; //! note */\nexport { glob };\n';
  assert.equal(demoteUnsafeLegalComments(source), source);
});

test("only the unsafe lines of a comment block change", () => {
  const source = "//! layers supp_*/supp2_*,\n//! the collected arrays\nexport const a = 1;\n";
  assert.equal(
    demoteUnsafeLegalComments(source),
    "// layers supp_*/supp2_*,\n//! the collected arrays\nexport const a = 1;\n",
  );
});

test("the directory pass rewrites the unsafe .js files and reports them", () => {
  const packageDist = mkdtempSync(join(tmpdir(), "unsafe-legal-comments-"));
  try {
    mkdirSync(join(packageDist, "flavors", "iec"), { recursive: true });
    const unsafe = join(packageDist, "flavors", "iec", "grammar.worker.js");
    const safe = join(packageDist, "index.js");
    const declarations = join(packageDist, "index.d.ts");
    writeFileSync(unsafe, "//! supp_*/supp2_*\nexport {};\n");
    writeFileSync(safe, "//! safe\nexport {};\n");
    writeFileSync(declarations, "//! supp_*/supp2_*\n");

    assert.deepEqual(demoteUnsafeLegalCommentsIn(packageDist), [unsafe]);
    assert.equal(readFileSync(unsafe, "utf8"), "// supp_*/supp2_*\nexport {};\n");
    assert.equal(readFileSync(safe, "utf8"), "//! safe\nexport {};\n");
    assert.equal(readFileSync(declarations, "utf8"), "//! supp_*/supp2_*\n");
    assert.deepEqual(demoteUnsafeLegalCommentsIn(packageDist), []);
  } finally {
    rmSync(packageDist, { recursive: true, force: true });
  }
});
