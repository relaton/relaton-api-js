#!/usr/bin/env node
import { makeFetchApi, pickPair, queryDb, resolveAccount, type CfDatabase, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { dedupeTitleRows } from "../packages/relaton-api/src/lib/search_trim.ts";

const env: CfEnv & { DATABASE?: string; APPLY?: string; AFTER_KEY?: string; BATCH_ROWS?: string } = process.env;
const fetchApi = makeFetchApi(env);
const { accountId } = resolveAccount(env);
const pair = pickPair((await fetchApi(`/accounts/${accountId}/d1/database?per_page=100`)) as CfDatabase[]);
const database = pair.find((db) => db.name === env.DATABASE);
if (!database) throw new Error(`DATABASE must be one of: ${pair.map((db) => db.name).join(", ")}`);

const isApply = env.APPLY === "1";
const totals = await dedupeTitleRows(
  (sql, params) => queryDb(fetchApi, accountId, database.uuid, sql, params?.map(String)),
  {
    apply: isApply,
    batchRows: env.BATCH_ROWS ? Number(env.BATCH_ROWS) : undefined,
    afterKey: env.AFTER_KEY || undefined,
    onBatch: (t) => console.error(`${database.name}: batch ${t.batches}, through ${t.last_key}, ${t.rows} rows`),
  },
);
console.log(JSON.stringify({ database: database.name, applied: isApply, ...totals }, null, 2));
