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
 * The fleet rows marked `ingest: false`: datasets a combined dataset supersedes,
 * which the sweep deliberately never re-ingests. Their `indexed_at` stops
 * moving, so the freshness census must not count them as stale.
 * @param {string} configsYaml The text of relaton/support data-index/configs.yml.
 * @returns {string[]} The skipped repo slugs, sorted.
 */
export function skippedFlavors(configsYaml) {
  return fleetRows(configsYaml).filter((row) => !isIngestMember(row)).map((row) => row.repo).sort();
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

const INDEX_SHA_PREFIX = "index_sha256:";
const INGEST_PREFIX = "ingest:";

/**
 * SQL that records the fleet's ingest membership in the meta table, one
 * `ingest:<flavor>` row per fleet row: 'false' for a dataset configs.yml
 * marks `ingest: false` (a combined dataset supersedes it, so the sweep
 * never re-ingests it and its `indexed_at` stays where the last wave left
 * it), 'true' for a member. `/v3/flavors` and `/v3/updates` read the marker
 * to report the dataset as no longer ingested: a frozen indexed_at is a
 * deliberate state, not a stale flavor (relaton-api-js#311 - the `ids` row
 * read as stale for ten days after the ietf unified dataset took it over).
 * @param {string} configsYaml The text of relaton/support data-index/configs.yml.
 * @returns {string} The SQL script, one upsert per fleet row.
 */
export function ingestMarkerSql(configsYaml) {
  const literals = (value) => String(value).replaceAll("'", "''");
  const rows = fleetRows(configsYaml)
    .map((row) => [row.repo, isIngestMember(row) ? "true" : "false"])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sql = rows
    .map(([flavor, value]) =>
      `INSERT INTO meta (key, value) VALUES ('${INGEST_PREFIX}${literals(flavor)}', '${value}') ` +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value;")
    .join("\n") + (rows.length ? "\n" : "");
  // wrangler d1 execute --remote --file truncates its import stream at a raw
  // NUL byte and exits 0, dropping every statement after it (relaton-api-js#155).
  if (sql.includes("\u0000")) {
    throw new Error("ingest-markers SQL contains a raw NUL byte: wrangler d1 execute --remote --file would " +
      "silently drop every statement after it (relaton-api-js#155)");
  }
  return sql;
}

/**
 * The ingest members whose published machine index changed since their last full wave.
 * A member with no published manifest is not stale: there is nothing to ingest.
 * @param {string[]} members The ingest member flavors.
 * @param {Record<string, string | null>} manifestShas The sha256 of each published manifest, null when none.
 * @param {Record<string, string>} storedShas The index_sha256 value of each flavor in the meta table.
 * @returns {string[]} The stale flavors, sorted.
 */
export function staleFlavors(members, manifestShas, storedShas) {
  return members
    .filter((flavor) => manifestShas[flavor] && manifestShas[flavor] !== storedShas[flavor])
    .sort();
}

/**
 * The stored index generations, read from a `wrangler d1 execute --json` result of the meta table.
 * @param {string} wranglerJson The wrangler output for `SELECT key, value FROM meta WHERE key LIKE 'index_sha256:%'`.
 * @returns {Record<string, string>} The stored sha256 of each flavor.
 */
export function storedShas(wranglerJson) {
  const rows = JSON.parse(wranglerJson)[0].results;
  return Object.fromEntries(
    rows
      .filter((row) => row.key.startsWith(INDEX_SHA_PREFIX))
      .map((row) => [row.key.slice(INDEX_SHA_PREFIX.length), row.value]),
  );
}

async function manifestSha(flavor) {
  const response = await fetch(`https://relaton.github.io/relaton-data-${flavor}/index/manifest.json`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${flavor}: manifest HTTP ${response.status}`);
  return (await response.json()).sha256 ?? null;
}

async function readableManifestShas(flavors) {
  const entries = await Promise.all(
    flavors.map(async (flavor) => {
      try {
        return [flavor, await manifestSha(flavor)];
      } catch (error) {
        process.stderr.write(`${flavor}: manifest read failed (${error.message}) - not stale this time\n`);
        return [flavor, null];
      }
    }),
  );
  return Object.fromEntries(entries);
}

const USAGE = "usage: ingest_membership.mjs member <flavor> | sweep | skipped | ingest-markers | stale <wrangler-meta.json>  (configs.yml on stdin)\n";

async function runCli([command, argument]) {
  const configsYaml = readFileSync(0, "utf8");
  if (command === "member" && argument) {
    const membership = ingestMembership(configsYaml, argument);
    process.stdout.write(`ingest=${membership.ingest}\n`);
    process.stderr.write(`${membership.reason}\n`);
  } else if (command === "sweep") {
    process.stdout.write(`${JSON.stringify(sweepFlavors(configsYaml))}\n`);
  } else if (command === "skipped") {
    process.stdout.write(`${JSON.stringify(skippedFlavors(configsYaml))}\n`);
  } else if (command === "ingest-markers") {
    process.stdout.write(ingestMarkerSql(configsYaml));
  } else if (command === "stale" && argument) {
    const stored = storedShas(readFileSync(argument, "utf8"));
    const members = sweepFlavors(configsYaml);
    const stale = staleFlavors(members, await readableManifestShas(members), stored);
    for (const flavor of stale) process.stderr.write(`${flavor}: manifest changed since the last full wave\n`);
    process.stdout.write(`${JSON.stringify(stale)}\n`);
  } else {
    process.stderr.write(USAGE);
    process.exit(2);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await runCli(process.argv.slice(2));
