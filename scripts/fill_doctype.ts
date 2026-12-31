#!/usr/bin/env node
// Fill the doctype projection (relaton-api-js#368).
//
// deriveSearchRow read a top-level data.doctype that the live records do not
// carry (the value lives in ext.doctype.content), so every row ingested before
// the fix has documents_search.doctype NULL. This drives the worker's
// /admin/fill-doctype route, which reads each stored body from the bucket,
// derives the doctype, and writes only the rows that differ — the UPDATE
// names doctype alone, so the full-text indexes are not rewritten.
//
//   ADMIN_TOKEN=… node --experimental-strip-types scripts/fill_doctype.ts \
//     --worker https://api.relaton.org [--after KEY] [--until KEY] [--limit N] [--rows N]
//
// Resumable: pass `--after` with the last key of an interrupted run. Idempotent:
// a row whose doctype already matches is not written.

interface Argv {
  worker: string;
  after: string;
  until: string;
  limit: number;
  rows: number;
}

function parseArgs(argv: string[]): Argv {
  const out: Argv = { worker: "", after: "", until: "", limit: Number.POSITIVE_INFINITY, rows: 500 };
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    switch (argv[i]) {
      case "--worker": out.worker = (next ?? "").replace(/\/+$/, ""); i++; break;
      case "--after": out.after = next ?? ""; i++; break;
      case "--until": out.until = next ?? ""; i++; break;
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

async function fillViaWorker(): Promise<void> {
  let after = args.after;
  let scanned = 0;
  let updated = 0;
  const started = Date.now();
  while (scanned < args.limit) {
    const url = new URL(`${args.worker}/admin/fill-doctype`);
    url.searchParams.set("limit", String(Math.min(args.rows, 900)));
    if (after) url.searchParams.set("after", after);
    if (args.until) url.searchParams.set("before", args.until);
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } });
    if (!res.ok) throw new Error(`fill-doctype ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const out = await res.json() as { scanned: number; updated: number; after: string; next: string | null };
    scanned += out.scanned;
    updated += out.updated;
    after = out.after;
    console.log(JSON.stringify({ via: args.worker, scanned, updated, after, elapsed_s: Math.round((Date.now() - started) / 1000) }));
    if (!out.next) break;
  }
  console.log(JSON.stringify({ done: true, via: args.worker, after, scanned, updated }));
}

fillViaWorker().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
