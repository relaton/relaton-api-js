import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

function runWithoutNodeModules(script) {
  const copy = mkdtempSync(join(tmpdir(), "flip-imports-"));
  try {
    cpSync(join(REPO, "scripts"), join(copy, "scripts"), { recursive: true });
    cpSync(join(REPO, "packages/relaton-api/src"), join(copy, "packages/relaton-api/src"), { recursive: true });
    return spawnSync(process.execPath, ["--experimental-strip-types", join(copy, script), "status"], {
      cwd: copy,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    });
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

for (const script of ["scripts/d1_flip.ts", "scripts/search_index_rebuild.ts"]) {
  test(`${script} loads without node_modules, as the workflows without npm ci run it`, () => {
    const result = runWithoutNodeModules(script);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
  });
}
