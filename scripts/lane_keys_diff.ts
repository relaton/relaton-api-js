#!/usr/bin/env node
import { getStatus, makeFetchApi, queryDb, resolveAccount, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { tallyStoredRows, type StoredSearchRow } from "../packages/relaton-api/src/lib/lane_key_changes.ts";
import { nodeLaneKeys } from "../packages/relaton-api/src/pubid/node_lane_keys.ts";
import { laneKeysModeOf } from "../packages/relaton-api/src/pubid/stored_lane_keys.ts";

const PAGE_SIZE = Number(process.env.PAGE_SIZE ?? 5000);
const PAGE_SQL = `SELECT key, flavor, docid, norm, undated_norm, allparts_norm
  FROM documents_search WHERE key > ?1 ORDER BY key LIMIT ?2`;

const env: CfEnv = process.env;
const fetchApi = makeFetchApi(env);
const { accountId } = resolveAccount(env);
const lane = await getStatus({ fetchApi }, env);

const readPage = async (cursor: string, limit: number) => {
  const rows = await queryDb(fetchApi, accountId, lane.live_id, PAGE_SQL, [cursor, String(limit)]);
  console.error(`read ${rows.length} rows after ${JSON.stringify(cursor.slice(0, 40))}`);
  return rows as unknown as StoredSearchRow[];
};

const tally = await tallyStoredRows(readPage, nodeLaneKeys(laneKeysModeOf(process.env.LANE_KEYS)), PAGE_SIZE);
console.log(JSON.stringify({ database: lane.live_name, ...tally }, null, 2));
