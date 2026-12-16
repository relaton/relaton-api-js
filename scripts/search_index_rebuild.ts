#!/usr/bin/env node
import { makeFetchApi, queryDb, resolveAccount, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import {
  rebuildSearchIndexes,
  searchHealth,
  searchHealthProblems,
  type RunQuery,
} from "../packages/relaton-api/src/lib/search_index_rebuild.ts";

const [databaseName, ...flags] = process.argv.slice(2);
if (!databaseName) {
  console.error("usage: search_index_rebuild.ts <database-name> [--check]");
  process.exit(2);
}

const env: CfEnv = process.env;
const fetchApi = makeFetchApi(env);
const { accountId } = resolveAccount(env);
const databases = (await fetchApi(`/accounts/${accountId}/d1/database?per_page=100`)) as Array<{
  uuid: string;
  name: string;
}>;
const database = databases.find((db) => db.name === databaseName);
if (!database) {
  console.error(`no D1 database named ${databaseName}`);
  process.exit(2);
}

const run: RunQuery = (sql) => queryDb(fetchApi, accountId, database.uuid, sql);
const before = await searchHealth(run);
const problems = searchHealthProblems(before);
console.log(`${databaseName}: ${JSON.stringify(before)}`);
if (!problems.length) {
  console.log(`${databaseName}: search indexes complete`);
  process.exit(0);
}
console.log(`${databaseName}: search indexes incomplete: ${problems.join(", ")}`);
if (flags.includes("--check")) process.exit(1);

const after = await rebuildSearchIndexes(run, {
  step: Number(process.env.SEARCH_INDEX_STEP ?? 20_000),
  log: (line) => console.log(`${databaseName}: ${line}`),
});
console.log(`${databaseName}: rebuilt ${JSON.stringify(after)}`);
