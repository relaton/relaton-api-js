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
//     --worker https://api.relaton.org [--after ROWID] [--limit N] [--rows N] [--wait MS]
//
// Resumable: pass `--after` with the last rowid of an interrupted run.
// Idempotent: a row already offloaded (data = '') is never selected. A page is
// retried with backoff when D1 answers "Dataset busy" (503/429/5xx); `--wait`
// (default 400 ms) paces the pages so a full run stays under D1's 10-second
// budget.

interface Argv {
  worker: string;
  after: string;
  limit: number;
  rows: number;
  wait: number;
}

function parseArgs(argv: string[]): Argv {
  const out: Argv = { worker: "", after: "", limit: Number.POSITIVE_INFINITY, rows: 500, wait: 400 };
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    switch (argv[i]) {
      case "--worker": out.worker = (next ?? "").replace(/\/+$/, ""); i++; break;
      case "--after": out.after = next ?? ""; i++; break;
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
    if (attempt >= MAX_ATTEMPTS) throw new Error(`offload-realizations ${res.status}: ${body}`);
    const retryAfter = Number(res.headers.get("retry-after"));
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(60_000, retryAfter * 1000)
      : Math.min(30_000, 2_000 * 2 ** (attempt - 1));
    console.error(JSON.stringify({ retry: res.status, wait_ms: waitMs, attempt, detail: body }));
    await sleep(waitMs);
  }
}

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
    const res = await postPage(url);
    if (!res.ok) throw new Error(`offload-realizations ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const out = await res.json() as { scanned: number; offloaded: number; bytes: number; after: string; next: string | null };
    scanned += out.scanned;
    offloaded += out.offloaded;
    bytes += out.bytes;
    after = out.after;
    console.log(JSON.stringify({ via: args.worker, scanned, offloaded, bytes, after, elapsed_s: Math.round((Date.now() - started) / 1000) }));
    if (!out.next) break;
    if (args.wait > 0) await sleep(args.wait);
  }
  console.log(JSON.stringify({ done: true, via: args.worker, after, scanned, offloaded, bytes }));
}

offloadViaWorker().catch((error) => {
  console.error(String(error));
  process.exit(1);
});
