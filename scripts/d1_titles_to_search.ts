#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { getStatus, makeFetchApi, pickPair, queryDb, resolveAccount, type CfDatabase, type CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { dropProjectionTable, moveOtherTitles } from "../packages/relaton-api/src/lib/titles_to_search.ts";

const env: CfEnv & { DATABASE?: string; MODE?: string; AFTER_KEY?: string; PAGE_ROWS?: string; PAGE_WAIT_MS?: string } = process.env;
const fetchApi = makeFetchApi(env);
const { accountId } = resolveAccount(env);
const pair = pickPair((await fetchApi(`/accounts/${accountId}/d1/database?per_page=100`)) as CfDatabase[]);
const database = pair.find((db) => db.name === env.DATABASE);
if (!database) throw new Error(`DATABASE must be one of: ${pair.map((db) => db.name).join(", ")}`);

const query = (sql: string, params?: unknown[]) => queryDb(fetchApi, accountId, database.uuid, sql, params?.map(String));
const waitMs = Number(env.PAGE_WAIT_MS || 200);
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, waitMs));
const pageRows = env.PAGE_ROWS ? Number(env.PAGE_ROWS) : undefined;
const onBatch = (rows: number) => console.error(`${database.name}: ${rows} rows deleted`);

async function requireDeployedCheckout(): Promise<void> {
  const { deployed_sha: deployed } = await getStatus({ fetchApi }, env);
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (deployed !== checkout) throw new Error(`the deployed commit is ${deployed}, not the checkout ${checkout}. Wait for the deploy.`);
}

async function runMode(mode: string | undefined) {
  switch (mode) {
    case "count":
    case "fill":
      return moveOtherTitles(query, {
        isApply: mode === "fill",
        pageRows,
        pause,
        afterKey: env.AFTER_KEY || undefined,
        onPage: (t) => {
          if (t.pages % 20 === 0) console.error(`${database!.name}: ${t.scanned} scanned, ${t.documents} documents, through ${t.last_key}`);
        },
      });
    case "drop-dates":
      return dropProjectionTable(query, "dates", { pause, onBatch });
    case "drop-titles":
      await requireDeployedCheckout();
      return dropProjectionTable(query, "titles", { pause, onBatch });
    default:
      throw new Error("MODE must be one of: count, fill, drop-dates, drop-titles");
  }
}

console.log(JSON.stringify({ database: database.name, mode: env.MODE, ...(await runMode(env.MODE)) }, null, 2));
