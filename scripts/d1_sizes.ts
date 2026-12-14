#!/usr/bin/env node
import { getStatus, makeFetchApi, queryDb, resolveAccount, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { backfillHeadroom, measureDatabase, type RunQuery } from "../packages/relaton-api/src/lib/db_sizes.ts";

const CHUNK_ROWS = Number(process.env.CHUNK_ROWS ?? 5_000);

const env: CfEnv = process.env;
const fetchApi = makeFetchApi(env);
const { accountId } = resolveAccount(env);
const lane = await getStatus({ fetchApi }, env);
const databases = (await fetchApi(`/accounts/${accountId}/d1/database?per_page=100`)) as Array<{
  uuid: string;
  name: string;
  file_size?: number;
}>;

const reports = [];
for (const [role, name, id] of [
  ["dark", lane.dark_name, lane.dark_id],
  ["live", lane.live_name, lane.live_id],
] as const) {
  const runQuery: RunQuery = (sql, params) => {
    console.error(`${name}: ${sql.replace(/\s+/g, " ").slice(0, 120)}`);
    return queryDb(fetchApi, accountId, id, sql, params?.map(String));
  };
  const fileBytes = databases.find((db) => db.uuid === id)?.file_size ?? null;
  const report = await measureDatabase(runQuery, { chunkRows: CHUNK_ROWS, fileBytes });
  reports.push({ role, database: name, ...report, backfill_188: backfillHeadroom(report) });
}
console.log(JSON.stringify(reports, null, 2));
