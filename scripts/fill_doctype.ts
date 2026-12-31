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
//     --worker https://api.relaton.org [--after KEY] [--until KEY] [--limit N] [--rows N] [--wait MS]
//
// Resumable: pass `--after` with the last key of an interrupted run. Idempotent:
// a row whose doctype already matches is not written. A page is retried with
// backoff when D1 answers "Dataset busy" (503/429/5xx): the route is
// idempotent, so a retry repeats only the page, and `--wait` (default 400 ms)
// paces the pages so a full run stays under D1's 10-second budget.

interface Argv {
  worker: string;
  after: string;
  until: string;
  limit: number;
  rows: number;
  wait: number;
}

function parseArgs(argv: string[]): Argv {
  const out: Argv = { worker: "", after: "", until: "", limit: Number.POSITIVE_INFINITY, rows: 500, wait: 400 };
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    switch (argv[i]) {
      case "--worker": out.worker = (next ?? "").replace(/\/+$/, ""); i++; break;
      case "--after": out.after = next ?? ""; i++; break;
      case "--until": out.until = next ?? ""; i++; break;
      case "--limit": out.limit = Number(next ?? 0) || out.limit; i++; break;
      case "--rows": out.rows = Number(next ?? 0) || out.rows; i++; break;
      case "--wait": out.wait = Number(next ?? NaN) || out.wait; i++; break;
      default: break;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const adminToken = process.env.ADMIN_TOKEN ?? "";
if (!args.worker) throw new Error("--worker https://api.relaton.org is required");
if (!adminToken) throw new Error("ADMIN_TOKEN is required");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 8;

async function postPage(url: URL): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let res: Response | null = null;
    try {
      res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } });
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error;
      const waitMs = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
      console.error(JSON.stringify({ retry: "network", wait_ms: waitMs, attempt, error: String(error) }));
      await sleep(waitMs);
      continue;
    }
    if (res.ok || !RETRY_STATUS.has(res.status)) return res;
    const body = (await res.text()).slice(0, 200);
    if (attempt >= MAX_ATTEMPTS) throw new Error(`fill-doctype ${res.status}: ${body}`);
    const retryAfter = Number(res.headers.get("retry-after"));
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(60_000, retryAfter * 1000)
      : Math.min(30_000, 2_000 * 2 ** (attempt - 1));
    console.error(JSON.stringify({ retry: res.status, wait_ms: waitMs, attempt, detail: body }));
    await sleep(waitMs);
  }
}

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
    const res = await postPage(url);
    if (!res.ok) throw new Error(`fill-doctype ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const out = await res.json() as { scanned: number; updated: number; after: string; next: string | null };
    scanned += out.scanned;
    updated += out.updated;
    after = out.after;
    console.log(JSON.stringify({ via: args.worker, scanned, updated, after, elapsed_s: Math.round((Date.now() - started) / 1000) }));
    if (!out.next) break;
    if (args.wait > 0) await sleep(args.wait);
  }
  console.log(JSON.stringify({ done: true, via: args.worker, after, scanned, updated }));
}

fillViaWorker().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
