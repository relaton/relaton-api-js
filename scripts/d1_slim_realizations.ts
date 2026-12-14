#!/usr/bin/env node
import { makeFetchApi, pickPair, queryDb, resolveAccount, type CfDatabase, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { slimRealizations } from "../packages/relaton-api/src/lib/realization_slim.ts";

const env: CfEnv & { DATABASE?: string; APPLY?: string; AFTER_ROWID?: string; BATCH_ROWS?: string } = process.env;
const fetchApi = makeFetchApi(env);
const { accountId } = resolveAccount(env);
const pair = pickPair((await fetchApi(`/accounts/${accountId}/d1/database?per_page=100`)) as CfDatabase[]);
const database = pair.find((db) => db.name === env.DATABASE);
if (!database) throw new Error(`DATABASE must be one of: ${pair.map((db) => db.name).join(", ")}`);

const isApply = env.APPLY === "1";
const totals = await slimRealizations(
  (sql, params) => queryDb(fetchApi, accountId, database.uuid, sql, params?.map(String)),
  {
    apply: isApply,
    batchRows: env.BATCH_ROWS ? Number(env.BATCH_ROWS) : undefined,
    afterRowid: env.AFTER_ROWID || undefined,
    onBatch: (t) => console.error(`${database.name}: batch ${t.batches}, rowid <= ${t.last_rowid}, ${t.rows} rows, ${t.bytes} bytes`),
  },
);
console.log(JSON.stringify({ database: database.name, applied: isApply, ...totals }, null, 2));
