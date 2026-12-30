#!/usr/bin/env node
// The ingest size gate (relaton-api-js#356): exit 1 when a D1 database is at
// or over D1_SIZE_GATE_BYTES, so an ingest stops before D1's hard 10 GB wall
// turns its imports into code 7500. D1_SIZE_GATE_BYTES overrides the
// threshold (bytes).
// Usage: node --experimental-strip-types scripts/d1_size_gate.ts <database>
import { makeFetchApi, resolveAccount, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { D1_SIZE_GATE_BYTES, sizeGate } from "../packages/relaton-api/src/lib/db_sizes.ts";

const name = process.argv[2];
if (!name) {
  console.error("usage: d1_size_gate.ts <database>");
  process.exit(2);
}
const env: CfEnv = process.env;
const fetchApi = makeFetchApi(env);
const { accountId } = resolveAccount(env);
const databases = (await fetchApi(`/accounts/${accountId}/d1/database?per_page=100`)) as Array<{
  uuid: string;
  name: string;
  file_size?: number;
}>;
const db = databases.find((d) => d.name === name);
if (!db) {
  console.error(`size gate: database ${name} not found`);
  process.exit(2);
}
const limitBytes = Number(process.env.D1_SIZE_GATE_BYTES ?? undefined) || D1_SIZE_GATE_BYTES;
const gate = sizeGate({ file_bytes: db.file_size ?? null }, limitBytes);
console.log(JSON.stringify({ database: name, ...gate }, null, 2));
if (gate.over) {
  console.error(`size gate: ${name} is ${gate.file_bytes} bytes, at or over the ${gate.limit_bytes} byte gate`);
  process.exit(1);
}
