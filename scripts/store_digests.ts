#!/usr/bin/env node
// Backfill documents_v2.digest for the store protocol (relaton-api-js#160).
//
// Walks the database in key order, computes each document's canonical digest
// (lib/store_protocol), and writes it where it differs (a NULL digest, or one
// computed before a canonicalization change). The updates fire the
// store_journal triggers, so the journal gains one put per existing key —
// the initial epoch snapshot. Run against both blue-green databases.
import { makeFetchApi, queryDb, resolveAccount, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { canonicalJson, digestOfCanonical } from "../packages/relaton-api/src/lib/store_protocol.ts";

const databaseName = process.argv[2];
if (!databaseName) {
  console.error("usage: store_digests.ts <database-name>");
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

const STEP = Number(process.env.STORE_DIGEST_STEP ?? 200);
const BATCH = Number(process.env.STORE_DIGEST_BATCH ?? 40);

async function applyBatch(updates: { key: string; digest: string }[]): Promise<void> {
  for (let i = 0; i < updates.length; i += BATCH) {
    const group = updates.slice(i, i + BATCH);
    const values = group.map((_, j) => `(?${j * 2 + 1}, ?${j * 2 + 2})`).join(", ");
    await queryDb(
      fetchApi,
      accountId,
      database!.uuid,
      `WITH incoming(key, digest) AS (VALUES ${values})
       UPDATE documents_v2
          SET digest = (SELECT digest FROM incoming WHERE incoming.key = documents_v2.key)
        WHERE key IN (SELECT key FROM incoming)`,
      group.flatMap((u) => [u.key, u.digest]),
    );
  }
}

let cursor = "";
let scanned = 0;
let updated = 0;
for (;;) {
  const rows = await queryDb(
    fetchApi,
    accountId,
    database.uuid,
    "SELECT key, digest, data FROM documents_v2 WHERE key > ?1 ORDER BY key LIMIT ?2",
    [cursor, String(STEP)],
  );
  if (!rows.length) break;
  const updates: { key: string; digest: string }[] = [];
  for (const row of rows) {
    const key = String(row.key);
    const digest = await digestOfCanonical(canonicalJson(JSON.parse(String(row.data))));
    if (row.digest !== digest) updates.push({ key, digest });
    cursor = key;
    scanned += 1;
  }
  if (updates.length) {
    await applyBatch(updates);
    updated += updates.length;
  }
  console.log(`${databaseName}: scanned ${scanned}, updated ${updated}`);
}
console.log(`${databaseName}: done — scanned ${scanned}, updated ${updated}`);
