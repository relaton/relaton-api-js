#!/usr/bin/env node
// Move secondary realization bodies from D1 to R2 (relaton-api-js#370).
//
// A secondary row of document_realizations kept its body inline in D1; the
// readers now resolve a body from R2 under the record digest (data = '' with
// digest set, the documents_v2 shape of #320). This drives the worker's
// /admin/offload-realizations route, which reads each inline body, puts it
// under its digest through the bucket binding, and clears the inline copy.
//
//   ADMIN_TOKEN=… node --experimental-strip-types scripts/offload_realizations.ts \
//     --worker https://api.relaton.org [--after ROWID] [--limit N] [--rows N]
//
// Resumable: pass `--after` with the last rowid of an interrupted run.
// Idempotent: a row already offloaded (data = '') is never selected.

interface Argv {
  worker: string;
  after: string;
  limit: number;
  rows: number;
}

function parseArgs(argv: string[]): Argv {
  const out: Argv = { worker: "", after: "", limit: Number.POSITIVE_INFINITY, rows: 500 };
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    switch (argv[i]) {
      case "--worker": out.worker = (next ?? "").replace(/\/+$/, ""); i++; break;
      case "--after": out.after = next ?? ""; i++; break;
      case "--limit": out.limit = Number(next ?? 0) || out.limit; i++; break;
      case "--rows": out.rows = Number(next ?? 0) || out.rows; i++; break;
      default: break;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const adminToken = process.env.ADMIN_TOKEN ?? "";
if (!args.worker) throw new Error("--worker https://api.relaton.org is required");
if (!adminToken) throw new Error("ADMIN_TOKEN is required");

async function offloadViaWorker(): Promise<void> {
  let after = args.after;
  let scanned = 0;
  let offloaded = 0;
  let bytes = 0;
  const started = Date.now();
  while (scanned < args.limit) {
    const url = new URL(`${args.worker}/admin/offload-realizations`);
    url.searchParams.set("limit", String(Math.min(args.rows, 900)));
    if (after) url.searchParams.set("after", after);
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } });
    if (!res.ok) throw new Error(`offload-realizations ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const out = await res.json() as { scanned: number; offloaded: number; bytes: number; after: string; next: string | null };
    scanned += out.scanned;
    offloaded += out.offloaded;
    bytes += out.bytes;
    after = out.after;
    console.log(JSON.stringify({ via: args.worker, scanned, offloaded, bytes, after, elapsed_s: Math.round((Date.now() - started) / 1000) }));
    if (!out.next) break;
  }
  console.log(JSON.stringify({ done: true, via: args.worker, after, scanned, offloaded, bytes }));
}

offloadViaWorker().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
