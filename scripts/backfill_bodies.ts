#!/usr/bin/env node
// Backfill document bodies from D1 to R2 (relaton-api-js#320).
//
// Walks documents_v2 in key order and, for every row still holding an inline
// body, stores the body in the BUCKET content-addressed by the row's digest
// (docs/<hex[0:2]>/<hex>.json) and clears the inline copy (data = ''). The
// read path resolves both shapes (lib/doc_bodies), so the switch is per row
// and a run that stops mid-way resumes at its cursor. Idempotent: an already
// offloaded row is skipped and a re-put object is the same bytes.
//
//   CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… \
//     node --experimental-strip-types scripts/backfill_bodies.ts \
//       --database api-relaton-org [--after KEY] [--limit N] [--rows 200] [--verify 20]
//
//   # or drive the worker's own /admin/offload-bodies route (its R2 binding;
//   # the object API's request rate is the slow path for a corpus this size):
//   ADMIN_TOKEN=… node --experimental-strip-types scripts/backfill_bodies.ts \
//     --worker https://api.relaton.org [--after KEY] [--limit N]
//
// --limit caps the rows handled by this run (ids resume via --after <last key>);
// --verify re-reads N offloaded objects and checks the parsed body's canonical
// digest equals the row digest (a byte-identical round trip).

import type { CfEnv } from "../packages/relaton-api/src/lib/flip.ts";
import { digestOf } from "../packages/relaton-api/src/lib/store_protocol.ts";
import { digestHex, docBodyKey } from "../packages/relaton-api/src/lib/doc_bodies.ts";

const BUCKET = "relaton-api-data"; // the worker's BUCKET binding (wrangler.jsonc)

interface Argv {
  database: string;
  after: string;
  limit: number;
  rows: number;
  verify: number;
  concurrency: number;
  worker: string;
  until: string;
}

function parseArgs(argv: string[]): Argv {
  const out: Argv = { database: "api-relaton-org", after: "", limit: Number.POSITIVE_INFINITY, rows: 1000, verify: 20, concurrency: 64, worker: "", until: "" };
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    switch (argv[i]) {
      case "--database": out.database = next ?? out.database; i++; break;
      case "--after": out.after = next ?? ""; i++; break;
      case "--limit": out.limit = Number(next ?? 0) || out.limit; i++; break;
      case "--rows": out.rows = Number(next ?? 0) || out.rows; i++; break;
      case "--verify": out.verify = Number(next ?? 0) || 0; i++; break;
      case "--concurrency": out.concurrency = Number(next ?? 0) || out.concurrency; i++; break;
      case "--worker": out.worker = (next ?? "").replace(/\/+$/, ""); i++; break;
      case "--until": out.until = next ?? ""; i++; break;
      default: break;
    }
  }
  return out;
}

const env = process.env as CfEnv & { CLOUDFLARE_R2_BUCKET?: string };
const accountId = env.CLOUDFLARE_ACCOUNT_ID ?? "";
const token = env.CLOUDFLARE_API_TOKEN ?? "";
const bucketName = env.CLOUDFLARE_R2_BUCKET ?? BUCKET;
const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
const args = parseArgs(process.argv.slice(2));

async function apiJson(url: string, init: RequestInit = {}): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
    const text = await res.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch { /* non-JSON error body */ }
    if (res.ok && data?.success !== false) return data?.result;
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      continue;
    }
    throw new Error(`CF API ${res.status}: ${JSON.stringify(data?.errors ?? text.slice(0, 200))}`);
  }
}

async function dbQuery(dbId: string, sql: string, params?: string[]): Promise<Array<Record<string, unknown>>> {
  const result = await apiJson(`${api}/d1/database/${dbId}/query`, {
    method: "POST",
    body: JSON.stringify(params ? { sql, params } : { sql }),
  });
  return (result?.[0]?.results ?? []) as Array<Record<string, unknown>>;
}

function r2Url(key: string): string {
  return `${api}/r2/buckets/${bucketName}/objects/${key.split("/").map(encodeURIComponent).join("/")}`;
}

async function putBody(key: string, body: string): Promise<void> {
  const url = r2Url(key);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { method: "PUT", headers: { Authorization: `Bearer ${token}` }, body });
    if (res.ok) return;
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      continue;
    }
    throw new Error(`R2 put ${key} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function mapPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]!);
    }
  });
  await Promise.all(workers);
}

// Drive the worker's /admin/offload-bodies route: same move, but the R2
// puts go through the worker's bucket binding, not the rate-limited object
// API.
async function offloadViaWorker(): Promise<void> {
  const adminToken = env.ADMIN_TOKEN ?? "";
  if (!adminToken) throw new Error("ADMIN_TOKEN is required with --worker");
  let after = args.after;
  let handled = 0;
  let skipped = 0;
  let bytes = 0;
  const started = Date.now();
  while (handled < args.limit) {
    const url = new URL(`${args.worker}/admin/offload-bodies`);
    url.searchParams.set("limit", String(Math.min(args.rows, 900)));
    if (after) url.searchParams.set("after", after);
    if (args.until) url.searchParams.set("before", args.until);
    // D1 answers 503 "Dataset busy" when the page budget is momentarily
    // spent (a parallel wave or an ingest): wait and retry, honouring
    // Retry-After, instead of dropping the range.
    let out: { scanned: number; offloaded: number; bytes: number; after: string; next: string | null };
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } });
      if (res.ok) {
        out = await res.json() as typeof out;
        break;
      }
      const body = await res.text();
      if ((res.status === 429 || res.status === 503) && attempt < 12) {
        const retryAfter = Number(res.headers.get("Retry-After") ?? "") || Math.min(60, 5 * 2 ** attempt);
        await new Promise((r) => setTimeout(r, Math.min(retryAfter, 60) * 1000));
        continue;
      }
      throw new Error(`offload-bodies ${res.status}: ${body.slice(0, 200)}`);
    }
    await new Promise((r) => setTimeout(r, 400));
    handled += out.offloaded;
    skipped += out.scanned - out.offloaded;
    bytes += out.bytes;
    after = out.after;
    console.log(JSON.stringify({ via: args.worker, handled, skipped, bytes, after, elapsed_s: Math.round((Date.now() - started) / 1000) }));
    if (!out.next) break;
  }
  console.log(JSON.stringify({ done: true, via: args.worker, after, handled, skipped, bytes }));
}

async function main(): Promise<void> {
  if (args.worker) return offloadViaWorker();
  if (!accountId || !token) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required (or pass --worker)");
  const databases = await apiJson(`${api}/d1/database?per_page=100`) as Array<{ name: string; uuid: string }>;
  const database = databases.find((d) => d.name === args.database);
  if (!database) throw new Error(`no database named ${args.database} (have: ${databases.map((d) => d.name).join(", ")})`);
  const dbId = database.uuid;

  let after = args.after;
  let handled = 0;
  let skipped = 0;
  let bytes = 0;
  const started = Date.now();
  while (handled < args.limit) {
    const batch = Math.min(args.rows, args.limit - handled);
    const rows = await dbQuery(
      dbId,
      "SELECT key, data, digest FROM documents_v2 WHERE key > ?1 AND data <> '' ORDER BY key LIMIT ?2",
      [after, String(batch)],
    ) as Array<{ key: string; data: string; digest: string | null }>;
    if (!rows.length) break;

    const offload: Array<{ key: string; hex: string }> = [];
    for (const row of rows) {
      const hex = digestHex(row.digest);
      if (!hex || typeof row.data !== "string" || row.data === "") { skipped++; continue; }
      offload.push({ key: row.key, hex });
    }
    await mapPool(offload, args.concurrency, async (item) => {
      const row = rows.find((r) => r.key === item.key)!;
      await putBody(docBodyKey(item.hex), row.data);
      bytes += row.data.length;
    });

    if (offload.length) {
      // One UPDATE for the whole chunk: D1 runs a single statement per
      // request, and 200 single-row UPDATEs cost 200 sequential writes.
      const list = offload.map((item) => sqlText(item.key)).join(", ");
      await dbQuery(dbId, `UPDATE documents_v2 SET data = '' WHERE data <> '' AND key IN (${list})`);
    }
    handled += offload.length;
    after = rows[rows.length - 1]!.key;
    console.log(JSON.stringify({
      database: args.database,
      handled,
      skipped,
      bytes,
      after,
      elapsed_s: Math.round((Date.now() - started) / 1000),
    }));
  }

  const remaining = await dbQuery(dbId, "SELECT COUNT(*) AS n FROM documents_v2 WHERE data <> ''")
    .then((r) => Number(r[0]?.n ?? 0));
  let verified = 0;
  if (args.verify > 0) {
    const sample = await dbQuery(
      dbId,
      "SELECT key, digest FROM documents_v2 WHERE data = '' AND digest IS NOT NULL ORDER BY key LIMIT ?1",
      [String(args.verify)],
    ) as Array<{ key: string; digest: string }>;
    for (const row of sample) {
      const hex = digestHex(row.digest);
      if (!hex) continue;
      const res = await fetch(r2Url(docBodyKey(hex)), { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`verify: R2 object missing for ${row.key} (${res.status})`);
      const body = await res.text();
      const digest = await digestOf(JSON.parse(body));
      if (digest !== row.digest) throw new Error(`verify: ${row.key} body digest ${digest} != row digest ${row.digest}`);
      verified++;
    }
  }
  console.log(JSON.stringify({ done: true, remaining_inline: remaining, verified, after, handled, skipped, bytes }));
}

main().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
