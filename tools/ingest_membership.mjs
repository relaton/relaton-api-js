import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { load as loadYaml } from "js-yaml";

const YAML_1_1_FALSE_WORDS = new Set(["no", "No", "NO", "off", "Off", "OFF"]);

function fleetRows(configsYaml) {
  return loadYaml(configsYaml, { json: true })?.repos ?? [];
}

function isIngestMember(row) {
  if (!("ingest" in row)) return true;
  if (YAML_1_1_FALSE_WORDS.has(row.ingest)) return false;
  return Boolean(row.ingest);
}

/**
 * The flavors that the weekly sweep ingests: every fleet row that does not set `ingest: false`.
 * @param {string} configsYaml The text of relaton/support data-index/configs.yml.
 * @returns {string[]} The repo slugs, sorted.
 */
export function sweepFlavors(configsYaml) {
  return fleetRows(configsYaml).filter(isIngestMember).map((row) => row.repo).sort();
}

/**
 * Whether a dispatch for one flavor ingests. A flavor with no fleet row ingests.
 * @param {string} configsYaml The text of relaton/support data-index/configs.yml.
 * @param {string} flavor The relaton-data-<flavor> repo slug.
 * @returns {{ ingest: boolean, reason: string }}
 */
export function ingestMembership(configsYaml, flavor) {
  const row = fleetRows(configsYaml).find((candidate) => candidate.repo === flavor);
  if (!row) return { ingest: true, reason: `${flavor}: no row in configs.yml - ingesting` };
  if (isIngestMember(row)) return { ingest: true, reason: `${flavor}: an ingest member - ingesting` };
  return { ingest: false, reason: `${flavor}: ingest: false in relaton/support configs.yml - skipping` };
}

function runCli([command, flavor]) {
  if (command !== "member" || !flavor) {
    process.stderr.write("usage: ingest_membership.mjs member <flavor> < configs.yml\n");
    process.exit(2);
  }
  const membership = ingestMembership(readFileSync(0, "utf8"), flavor);
  process.stdout.write(`ingest=${membership.ingest}\n`);
  process.stderr.write(`${membership.reason}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) runCli(process.argv.slice(2));
