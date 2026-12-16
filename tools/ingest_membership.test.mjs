import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ingestMembership, sweepFlavors } from "./ingest_membership.mjs";

const configsYaml = `
repos:
  - { repo: itu,   display: ITU,   branch: v2 }
  - { repo: itu-r, display: ITU-R, branch: v2, ingest: false }
  - { repo: iso,   display: ISO,   branch: v2, ingest: true }
  - repo: ids
    branch: v2
    ingest: false
`;

const cliPath = fileURLToPath(new URL("./ingest_membership.mjs", import.meta.url));

function runCli(flavor) {
  return spawnSync(process.execPath, [cliPath, "member", flavor], { input: configsYaml, encoding: "utf8" });
}

test("a row with ingest: false is not an ingest member", () => {
  assert.equal(ingestMembership(configsYaml, "itu-r").ingest, false);
  assert.equal(ingestMembership(configsYaml, "ids").ingest, false);
});

test("a row without the ingest key is an ingest member", () => {
  assert.equal(ingestMembership(configsYaml, "itu").ingest, true);
});

test("a row with ingest: true is an ingest member", () => {
  assert.equal(ingestMembership(configsYaml, "iso").ingest, true);
});

test("a flavor with no row is an ingest member", () => {
  const membership = ingestMembership(configsYaml, "unknown");
  assert.equal(membership.ingest, true);
  assert.match(membership.reason, /no row/);
});

test("the sweep lists only the ingest members, sorted", () => {
  assert.deepEqual(sweepFlavors(configsYaml), ["iso", "itu"]);
});

test("the YAML 1.1 false words remove a row, as in the sweep's PyYAML", () => {
  for (const word of ["no", "No", "NO", "off", "Off", "OFF"]) {
    const yamlText = `repos:\n  - { repo: ids, ingest: ${word} }\n`;
    assert.equal(ingestMembership(yamlText, "ids").ingest, false, word);
  }
});

test("a null or zero ingest value removes a row, as Python truthiness does", () => {
  assert.equal(ingestMembership("repos:\n  - { repo: ids, ingest: }\n", "ids").ingest, false);
  assert.equal(ingestMembership("repos:\n  - { repo: ids, ingest: 0 }\n", "ids").ingest, false);
});

test("a duplicate key keeps the last value, as PyYAML does", () => {
  const yamlText = "repos:\n  - repo: ids\n    favicon: a\n    favicon: b\n    ingest: false\n";
  assert.equal(ingestMembership(yamlText, "ids").ingest, false);
});

test("the CLI prints ingest=false for a row with ingest: false", () => {
  const result = runCli("itu-r");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "ingest=false\n");
  assert.match(result.stderr, /itu-r/);
});

test("the CLI prints ingest=true for an ingest member", () => {
  const result = runCli("itu");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "ingest=true\n");
});
