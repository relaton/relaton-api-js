#!/usr/bin/env node
// Backfill documents_v2.digest for the store protocol (relaton-api-js#160).
//
// Walks the database in key order through the admin route
// (POST /admin/build-store-digests): the worker computes each document's
// canonical digest and writes it in batched D1 updates. The updates journal
// nothing (migration 0021) — the backfill is the initial epoch snapshot,
// which a client reads from the key listing on its first adopt.
//
// Usage: ADMIN_TOKEN=... node --experimental-strip-types scripts/store_digests.ts [base-url] [live|shadow]

const base = (process.argv[2] ?? process.env.RELATON_API_BASE_URL ?? "https://api.relaton.org").replace(/\/+$/, "");
const target = process.argv[3];
if (target && !["live", "shadow"].includes(target)) {
  console.error("usage: store_digests.ts [base-url] [live|shadow]");
  process.exit(2);
}

const adminToken = process.env.ADMIN_TOKEN;
if (!adminToken) {
  console.error("ADMIN_TOKEN is required");
  process.exit(2);
}

// The route caps a page at 1000 rows.
const STEP = process.env.STORE_DIGEST_STEP ?? "500";

let cursor = "";
let scanned = 0;
let updated = 0;
let pages = 0;
for (;;) {
  const url = new URL("/admin/build-store-digests", base);
  url.searchParams.set("limit", STEP);
  if (cursor) url.searchParams.set("cursor", cursor);
  if (target === "shadow") url.searchParams.set("target", "shadow");
  let res: Response | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` } });
      if (res.ok || res.status < 500 || attempt >= 3) break;
    } catch (e) {
      if (attempt >= 3) throw e;
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  if (!res?.ok) {
    console.error(`build-store-digests failed: ${res?.status} ${(await res?.text())?.slice(0, 300)}`);
    process.exit(1);
  }
  const body = (await res.json()) as { scanned: number; updated: number; next_cursor: string | null };
  scanned += body.scanned;
  updated += body.updated;
  pages += 1;
  if (pages % 10 === 1) console.log(`${base}${target ? ` (${target})` : ""}: scanned ${scanned}, updated ${updated}`);
  if (!body.next_cursor) break;
  cursor = body.next_cursor;
}
console.log(`${base}${target ? ` (${target})` : ""}: done — scanned ${scanned}, updated ${updated}`);
