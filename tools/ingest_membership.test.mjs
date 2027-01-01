import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ingestMarkerSql, ingestMembership, skippedFlavors, staleFlavors, storedShas, sweepFlavors } from "./ingest_membership.mjs";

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

test("the skipped list is the ingest: false rows, sorted", () => {
  assert.deepEqual(skippedFlavors(configsYaml), ["ids", "itu-r"]);
  assert.deepEqual(skippedFlavors("repos:\n  - { repo: iso }\n"), []);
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

test("a member whose manifest sha differs from the stored sha is stale", () => {
  const stale = staleFlavors(["itu", "iso"], { itu: "new", iso: "same" }, { itu: "old", iso: "same" });
  assert.deepEqual(stale, ["itu"]);
});

test("a member with a manifest and no stored sha is stale", () => {
  assert.deepEqual(staleFlavors(["iala"], { iala: "a1" }, {}), ["iala"]);
});

test("a member with no published manifest is not stale", () => {
  assert.deepEqual(staleFlavors(["wmo"], { wmo: null }, {}), []);
  assert.deepEqual(staleFlavors(["wmo"], {}, { wmo: "a1" }), []);
});

test("only members can be stale, and the result is sorted", () => {
  const stale = staleFlavors(["oiml", "iala"], { oiml: "x", iala: "y", ids: "z" }, {});
  assert.deepEqual(stale, ["iala", "oiml"]);
});

test("storedShas reads the index_sha256 rows of a wrangler --json result", () => {
  const wranglerJson = JSON.stringify([
    { results: [
      { key: "index_sha256:itu", value: "aa" },
      { key: "index_sha256:iala", value: "bb" },
    ] },
  ]);
  assert.deepEqual(storedShas(wranglerJson), { itu: "aa", iala: "bb" });
});

test("the CLI sweep command prints the ingest members as JSON", () => {
  const result = spawnSync(process.execPath, [cliPath, "sweep"], { input: configsYaml, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '["iso","itu"]\n');
});

test("the CLI skipped command prints the ingest: false repos as JSON", () => {
  const result = spawnSync(process.execPath, [cliPath, "skipped"], { input: configsYaml, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '["ids","itu-r"]\n');
});

test("ingestMarkerSql writes one meta row per fleet row: 'false' for the skipped, 'true' for members", () => {
  const sql = ingestMarkerSql(configsYaml);
  assert.equal(sql, [
    "INSERT INTO meta (key, value) VALUES ('ingest:ids', 'false') ON CONFLICT (key) DO UPDATE SET value = excluded.value;",
    "INSERT INTO meta (key, value) VALUES ('ingest:iso', 'true') ON CONFLICT (key) DO UPDATE SET value = excluded.value;",
    "INSERT INTO meta (key, value) VALUES ('ingest:itu', 'true') ON CONFLICT (key) DO UPDATE SET value = excluded.value;",
    "INSERT INTO meta (key, value) VALUES ('ingest:itu-r', 'false') ON CONFLICT (key) DO UPDATE SET value = excluded.value;",
  ].join("\n") + "\n");
});

test("ingestMarkerSql clears a marker when a repo is a member again, and quotes a hostile repo name", () => {
  const sql = ingestMarkerSql("repos:\n  - { repo: \"o'hara\", ingest: true }\n");
  assert.equal(sql, "INSERT INTO meta (key, value) VALUES ('ingest:o''hara', 'true') ON CONFLICT (key) DO UPDATE SET value = excluded.value;\n");
  assert.equal(ingestMarkerSql("repos: []\n"), "");
});

test("ingestMarkerSql refuses a repo name carrying a raw NUL byte (relaton-api-js#155)", () => {
  // The YAML double-quoted \0 escape reads as a raw NUL character.
  assert.throws(
    () => ingestMarkerSql("repos:\n  - { repo: \"a\\0b\", ingest: true }\n"),
    /raw NUL byte.*relaton-api-js#155/s,
  );
});

test("the CLI ingest-markers command prints the marker SQL", () => {
  const result = spawnSync(process.execPath, [cliPath, "ingest-markers"], { input: configsYaml, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, ingestMarkerSql(configsYaml));
  assert.match(result.stdout, /'ingest:ids', 'false'/);
});
