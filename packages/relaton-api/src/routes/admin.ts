import { Hono } from "hono";
import type { AppEnv } from "../env";
import { buildIngestStatements, buildReconcileStatements, EMBED_FRESHNESS_SET, type SqlStatement } from "../lib/ingest_sql";
import { bumpFlavorEpoch } from "../lib/edge_doc_alias";
import {
  isSearchRowChanged,
  STORED_SEARCH_SELECT,
  storedSearchRowOf,
  UPDATED_SEARCH_COLUMNS,
} from "../lib/build_search_changes";
import { emptyTally, tallyRow, type StoredLaneKeys } from "../lib/lane_key_changes";
import { workerLaneKeys } from "../pubid/lanes";
import { tokenMatches } from "../lib/admin_auth";
import { digestOf } from "../lib/store_protocol";
import { docBodyOf, digestHex, putDocBody } from "../lib/doc_bodies";
import { WARM_MAX_IDENTIFIERS, remoteCacheStatus, warmRemoteEntries } from "../remote/warm";
import { FRESHNESS_SLA, freshnessProblems } from "../lib/freshness";
import {
  doctypeOf,
  projectClassifications,
  projectContributors,
  projectIdentifiers,
  projectRelations,
  projectTitles,
  SEARCH_ROW_COLUMNS,
  searchRowOf,
  searchRowValues,
} from "../lib/storage2";

export const adminRoutes = new Hono<AppEnv>();

// Storage v2 ingest (TODO.api/02): rows carry the lossless model JSON and
// the dataset-provided lookup keys; the projection tables are rebuilt
// mechanically from `data` here, so a schema projection change never needs
// a producer change — re-post the same chunks.
interface IngestV2Row {
  key: string;
  file: string;
  data: Record<string, unknown>;
  keys: string[];
}

interface IngestV2Chunk {
  flavor: string;
  repo: string;
  final?: boolean;
  lastModified?: string | null;
  relatonVersion?: string;
  rows: IngestV2Row[];
  blobs: Record<string, string>;
}

adminRoutes.post("/admin/ingest-v2/:flavor", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }

  const flavor = c.req.param("flavor").replace(/[^a-z0-9-]/gi, "");
  const chunk = await c.req.json<IngestV2Chunk>();
  if (chunk.flavor !== flavor) return c.text("Flavor mismatch.", 400);

  const ingestedAt = new Date().toISOString();

  // The ingest write shape lives in lib/ingest_sql.ts - one builder, two
  // consumers: this route executes the statements through D1 batched
  // prepared statements, and the CLI's --dump-sql mode renders the same
  // statements as literals for `wrangler d1 execute --remote --file` (relaton-api-js#137).
  // The body goes to the BUCKET content-addressed by the row's digest and
  // documents_v2 keeps the key row (relaton-api-js#320): one pass, bodies
  // first so a D1 failure can only leave an unreferenced object.
  const stmts: SqlStatement[] = await buildIngestStatements(chunk, ingestedAt, workerLaneKeys(), {
    put: async (digest, data) => {
      await putDocBody(c.env.BUCKET, digest, data);
    },
  });
  const d1Stmts = stmts.map((st) => c.env.DB.prepare(st.sql).bind(...st.binds));

  try {
    for (let i = 0; i < stmts.length; i += 90) {
      await c.env.DB.batch(d1Stmts.slice(i, i + 90));
    }
  } catch (e) {
    console.error(`ingest-v2 batch failed for flavor ${flavor}: ${String(e)}`);
    return c.text(`Ingest failed: ${String(e)}`, 500);
  }

  await putBlobs(c.env.BUCKET, chunk.blobs);
  // A re-ingest changes the records' indexed_at: bump the flavour epoch so
  // edge-cache document aliases minted before it no longer answer
  // (relaton-api-js#388).
  await bumpFlavorEpoch(flavor);

  return c.json({ ok: true, rows: chunk.rows.length, blobs: Object.keys(chunk.blobs).length });
});

// Edge-cache invalidation for a flavour (relaton-api-js#388): bumps the
// flavour epoch so document alias pointers minted before it stop answering.
// For manual D1 edits that bypass ingest (and tests that mutate rows directly).
adminRoutes.post("/admin/invalidate-edge/:flavor", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const flavor = c.req.param("flavor").replace(/[^a-z0-9-]/gi, "");
  await bumpFlavorEpoch(flavor);
  return c.body(null, 204);
});

// One document body into the content-addressed bucket, for the CLI's
// --dump-sql path: the Cloudflare REST object API throttles the burst of
// PUTs a corpus-sized dump makes, so the CLI posts each body here and the
// worker writes it through its BUCKET binding (the same write putDocBody
// performs on the ingest-v2 path).
adminRoutes.post("/admin/doc-bodies", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const item = await c.req.json<{ digest?: unknown; data?: unknown }>();
  if (typeof item?.digest !== "string" || typeof item?.data !== "string") {
    return c.text("A body needs a digest and data.", 400);
  }
  const stored = await putDocBody(c.env.BUCKET, item.digest, item.data);
  return c.json({ ok: stored, stored: stored ? 1 : 0 });
});

function parseRecord(json: string): Record<string, unknown> | null {
  try {
    const data: unknown = JSON.parse(json);
    return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

interface BuildSearchSource {
  key: string;
  flavor: string;
  file: string;
  data: string;
}

function parsedRecords<T extends BuildSearchSource>(scanned: T[]): (T & { record: Record<string, unknown> })[] {
  return scanned.flatMap((r) => {
    const data = parseRecord(r.data);
    return data ? [{ ...r, record: data }] : [];
  });
}

function pageOf(scanned: BuildSearchSource[], cursor: string, limit: number) {
  const lastKey = scanned.at(-1)?.key ?? cursor;
  return { scanned: scanned.length, lastKey, nextCursor: scanned.length === limit ? lastKey : null };
}

// Query-projection backfill (migration 0009): walks documents_v2 in key
// order and rebuilds documents_search rows from the stored JSON — the
// same derivation the ingest uses, so existing production data needs no
// re-crawl. Paged: pass ?cursor= (last key) to continue.
adminRoutes.post("/admin/build-search", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const limit = Math.min(500, Number(c.req.query("limit") ?? "300") || 300);
  const cursor = c.req.query("cursor") ?? "";
  const laneKeysFor = workerLaneKeys();

  // documents_v2.data is the empty string once the body lives in R2 (#320):
  // every scan row resolves its body through the bucket.
  const hydrate = async <T extends { data: string | null; digest?: string | null }>(
    rows: T[],
  ): Promise<(T & { data: string })[]> => Promise.all(rows.map(async (r) => ({
    ...r,
    data: (await docBodyOf(c.env.BUCKET, r)) ?? "",
  })));

  if (c.req.query("dry_run") === "1") {
    const { results } = await c.env.DB.prepare(
      `SELECT d.key, d.flavor, d.file, d.data, d.digest,
         s.key AS stored_key, s.norm, s.undated_norm, s.allparts_norm
       FROM documents_v2 AS d LEFT JOIN documents_search AS s ON s.key = d.key
       WHERE d.key > ?1 ORDER BY d.key LIMIT ?2`,
    ).bind(cursor, limit).all<BuildSearchSource & StoredLaneKeys & { stored_key: string | null; digest?: string | null }>();
    const scanned = await hydrate(results ?? []);
    const tally = emptyTally();
    for (const r of parsedRecords(scanned)) {
      const row = await searchRowOf(r.key, r.flavor, r.file, r.record, laneKeysFor);
      const stored = r.stored_key === null ? null : { norm: r.norm, undated_norm: r.undated_norm, allparts_norm: r.allparts_norm };
      tallyRow(tally, r.key, r.flavor, stored,
        { dated: row.norm, undated: row.undated_norm, all_parts: row.allparts_norm });
    }
    return c.json({ dryRun: true, ...pageOf(scanned, cursor, limit), ...tally });
  }

  const { results } = await c.env.DB.prepare(
    `SELECT d.key, d.flavor, d.file, d.data, d.digest, ${STORED_SEARCH_SELECT}
     FROM documents_v2 AS d LEFT JOIN documents_search AS s ON s.key = d.key
     WHERE d.key > ?1 ORDER BY d.key LIMIT ?2`,
  ).bind(cursor, limit).all<BuildSearchSource & Record<string, unknown> & { digest?: string | null }>();

  const scanned = await hydrate(results ?? []);

  const BIND_CAP = 90;
  const columns: readonly string[] = SEARCH_ROW_COLUMNS;
  const perStmt = Math.max(1, Math.floor(BIND_CAP / columns.length));
  const rowSql = `(${columns.map(() => "?").join(", ")})`;
  const updateSet = [
    ...UPDATED_SEARCH_COLUMNS.map((col) => `${col} = excluded.${col}`),
    EMBED_FRESHNESS_SET,
  ].join(", ");
  const stmts: D1PreparedStatement[] = [];
  const tuples: (string | number | null)[][] = [];
  for (const r of parsedRecords(scanned)) {
    const row = await searchRowOf(r.key, r.flavor, r.file, r.record, laneKeysFor);
    if (isSearchRowChanged(storedSearchRowOf(r), row)) tuples.push(searchRowValues(row));
  }
  for (let i = 0; i < tuples.length; i += perStmt) {
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO documents_search (${columns.join(", ")}) VALUES ${tuples.slice(i, i + perStmt).map(() => rowSql).join(", ")}
         ON CONFLICT (key) DO UPDATE SET ${updateSet}`,
      ).bind(...tuples.slice(i, i + perStmt).flat()),
    );
  }
  try {
    for (let i = 0; i < stmts.length; i += 90) {
      await c.env.DB.batch(stmts.slice(i, i + 90));
    }
  } catch (e) {
    console.error(`build-search batch failed at cursor ${cursor}: ${String(e)}`);
    return c.text(`build-search failed: ${String(e)}`, 500);
  }

  return c.json({ ...pageOf(scanned, cursor, limit), written: tuples.length });
});

// Embedding coverage (issue #179): how much of the census the semantic
// lane can reach — per flavor, rows with a current vector (embedded_at set)
// against all rows. Read-only; the embed-search walk is what moves it.
adminRoutes.get("/admin/embed-coverage", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT flavor, COUNT(*) AS total, COUNT(embedded_at) AS embedded
     FROM documents_search GROUP BY flavor ORDER BY flavor`,
  ).all<{ flavor: string; total: number; embedded: number }>();
  const flavors = results ?? [];
  return c.json({
    total: flavors.reduce((n, f) => n + f.total, 0),
    embedded: flavors.reduce((n, f) => n + f.embedded, 0),
    flavors,
  });
});

// Vector backfill for the v2 projection: embeds documents_search rows
// (docid + title + abstract) into Vectorize keyed by the document, with
// { key, flavor } metadata — no numeric id indirection. embedded_at is
// the cursor, so completed flavors re-run for nothing.
adminRoutes.post("/admin/embed-search", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const limit = Math.min(200, Number(c.req.query("limit") ?? "100") || 100);
  const cursor = c.req.query("cursor") ?? "";

  const { results } = await c.env.DB.prepare(
    `SELECT key, flavor, docid, title, abstract FROM documents_search
     WHERE key > ?1 AND embedded_at IS NULL ORDER BY key LIMIT ?2`,
  ).bind(cursor, limit).all<{ key: string; flavor: string; docid: string | null; title: string | null; abstract: string | null }>();

  const rows = (results ?? []).filter((r) => r.title !== null || r.abstract !== null || r.docid !== null);
  if (!(results ?? []).length) return c.json({ embedded: 0, lastKey: cursor, nextCursor: null });

  const { recordText, embedTexts } = await import("../lib/semantic");
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50);
    const embeddings = await embedTexts(c.env, batch.map((r) => recordText(r.docid, r.title, r.abstract)));
    if (embeddings.length !== batch.length) {
      return c.json({ error: "embedding count mismatch", expected: batch.length, got: embeddings.length }, 502);
    }
    const upserts = await Promise.all(batch.map(async (row, j) => {
      const values = embeddings[j];
      if (!values) return null;
      // Vectorize ids cap at 44 bytes: a digest of flavor/key is
      // collision-free and length-stable; the metadata carries the key.
      const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${row.flavor}/${row.key}`));
      const id = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
      return { id, values, metadata: { key: row.key, flavor: row.flavor } };
    })).then((list) => list.filter((u) => u !== null));
    await c.env.VECTORIZE.upsert(upserts);
  }

  // Stamp the page (all scanned rows, not only embedded ones, so the walk
  // advances a full page even through gaps).
  const stamped = (results ?? []).map((r) => r.key);
  const now = new Date().toISOString();
  for (let i = 0; i < stamped.length; i += 90) {
    await c.env.DB.prepare(
      `UPDATE documents_search SET embedded_at = ?1 WHERE key IN (${stamped.slice(i, i + 90).map(() => "?").join(", ")})`,
    ).bind(now, ...stamped.slice(i, i + 90)).run();
  }

  const lastKey = (results ?? []).at(-1)!.key;
  return c.json({
    embedded: rows.length, lastKey,
    nextCursor: (results?.length ?? 0) === limit ? lastKey : null,
  });
});

// Paged walk over documents_search for node-side tooling: the pubid
// component backfill runs the @pubid/pubid grammar engine, which needs
// a real filesystem and cannot load inside the worker. ?flavor= scopes
// the walk (e.g. a re-run after an IHO grammar release).
adminRoutes.get("/admin/page-search", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const limit = Math.min(1000, Number(c.req.query("limit") ?? "500") || 500);
  const cursor = c.req.query("cursor") ?? "";
  const flavor = c.req.query("flavor");
  const { results } = flavor
    ? await c.env.DB.prepare(
      `SELECT key, docid FROM documents_search WHERE flavor = ?1 AND key > ?2 ORDER BY key LIMIT ?3`,
    ).bind(flavor, cursor, limit).all<{ key: string; docid: string | null }>()
    : await c.env.DB.prepare(
      `SELECT key, docid FROM documents_search WHERE key > ?1 ORDER BY key LIMIT ?2`,
    ).bind(cursor, limit).all<{ key: string; docid: string | null }>();
  const lastKey = (results ?? []).at(-1)?.key ?? cursor;
  return c.json({
    scanned: results?.length ?? 0,
    rows: results ?? [],
    nextCursor: (results?.length ?? 0) === limit ? lastKey : null,
  });
});

interface ComponentUpdate {
  key: string;
  publisher: string | null;
  number: string | null;
  part: string | null;
}

// Component updates from the engine backfill. Batched as CASE statements
// (~9 binds per row), so a page of 500 rows is ~56 statements. Columns
// are held by the projection upserts, so only this route writes them.
adminRoutes.post("/admin/set-components", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const body = await c.req.json<{ components?: ComponentUpdate[] }>().catch(() => null);
  if (!body?.components?.length) return c.text("Expected { components: [{ key, publisher, number, part }] }.", 400);

  const rows = body.components.filter((r) => typeof r.key === "string" && r.key.length > 0);
  const stmts: D1PreparedStatement[] = [];
  const PER_STMT = 10;
  for (let i = 0; i < rows.length; i += PER_STMT) {
    const group = rows.slice(i, i + PER_STMT);
    const cases = ["publisher", "number", "part"].map((col) => {
      const branches = group.map(() => `WHEN ? THEN ?`).join(" ");
      return `${col} = CASE key ${branches} END`;
    }).join(", ");
    const binds: unknown[] = [];
    for (const col of ["publisher", "number", "part"] as const) {
      for (const r of group) binds.push(r.key, r[col] ?? null);
    }
    stmts.push(
      c.env.DB.prepare(
        `UPDATE documents_search SET ${cases} WHERE key IN (${group.map(() => "?").join(", ")})`,
      ).bind(...binds, ...group.map((r) => r.key)),
    );
  }
  try {
    for (let i = 0; i < stmts.length; i += 90) {
      await c.env.DB.batch(stmts.slice(i, i + 90));
    }
  } catch (e) {
    console.error(`set-components batch failed: ${String(e)}`);
    return c.text(`set-components failed: ${String(e)}`, 500);
  }
  return c.json({ ok: true, updated: rows.length });
});

// Storage v2 ghost cleanup: same semantics as the v1 reconcile, over the
// v2 tables — documents_v2 rows of the flavor the wave never re-stamped.
adminRoutes.post("/admin/reconcile-v2/:flavor", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }

  const flavor = c.req.param("flavor").replace(/[^a-z0-9-]/gi, "");
  const { before } = await c.req.json<{ before?: string }>();
  if (!before) return c.text("before timestamp is required.", 400);
  const cutoff = Date.parse(before);
  if (Number.isNaN(cutoff)) return c.text("before is not a timestamp.", 400);
  if (cutoff > Date.now() + 5 * 60_000) return c.text("before must not be in the future.", 400);

  const stale = "flavor = ?1 AND (indexed_at IS NULL OR indexed_at < ?2)";
  const doomed = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM documents_v2 WHERE ${stale}`,
  ).bind(flavor, before).first<{ n: number }>();

  // Same bounded-delete shape the bulk path renders (ingest_sql.ts): a
  // flavor-wide DELETE with cascades is too heavy in one statement.
  const stmts = buildReconcileStatements(flavor, before).map((st) =>
    c.env.DB.prepare(st.sql).bind(...st.binds),
  );
  for (let i = 0; i < stmts.length; i += 50) {
    await c.env.DB.batch(stmts.slice(i, i + 50));
  }

  return c.json({ flavor, before, deleted: doomed?.n ?? 0 });
});

// Store-protocol digest backfill (relaton-api-js#160): walks documents_v2 in
// key order, computes each document's canonical digest and writes it where
// it is missing or differs. Paged — the script loops with the returned
// cursor. Migration 0021 makes a NULL → digest write journal nothing: the
// backfill is the initial epoch snapshot, read from the key listing, not a
// stream of journal puts.
adminRoutes.post("/admin/build-store-digests", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  if (c.req.query("target") === "shadow") return c.text("no shadow binding.", 400);
  const target = c.env.DB;
  const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit") ?? "200") || 200));
  const cursor = c.req.query("cursor") ?? "";
  const { results } = await target.prepare(
    "SELECT key, digest, data FROM documents_v2 WHERE key > ?1 ORDER BY key LIMIT ?2",
  ).bind(cursor, limit).all<{ key: string; digest: string | null; data: string | null }>();
  const rows = results ?? [];

  const computed = await Promise.all(rows.map(async (row) => {
    try {
      const body = await docBodyOf(c.env.BUCKET, row);
      return [row.key, await digestOf(JSON.parse(body ?? ""))] as const;
    } catch {
      return [row.key, null] as const;
    }
  }));
  const updates = computed.filter(([, digest], i) => digest !== null && digest !== rows[i]!.digest) as [string, string][];

  // Multi-row conditional UPDATEs: 45 pairs × 2 binds = 90 binds per statement.
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < updates.length; i += 45) {
    const group = updates.slice(i, i + 45);
    const values = group.map((_, j) => `(?${j * 2 + 1}, ?${j * 2 + 2})`).join(", ");
    stmts.push(
      target.prepare(
        `WITH incoming(key, digest) AS (VALUES ${values})
         UPDATE documents_v2
            SET digest = (SELECT digest FROM incoming WHERE incoming.key = documents_v2.key)
          WHERE key IN (SELECT key FROM incoming)`,
      ).bind(...group.flat()),
    );
  }
  for (let i = 0; i < stmts.length; i += 90) {
    await target.batch(stmts.slice(i, i + 90));
  }

  const lastKey = rows.length ? rows[rows.length - 1]!.key : null;
  return c.json({
    scanned: rows.length,
    updated: updates.length,
    next_cursor: rows.length === limit ? lastKey : null,
  });
});

// Store protocol generation bump (relaton-api-js#160): a quality, fidelity
// or scheme correction of the served corpus opens a new epoch. Clients that
// see a generation they do not hold adopt the corrected generation wholesale
// instead of merging records across epochs. The marker rides the journal in
// wire order (key and digest null).
// Document body offload (relaton-api-js#320): moves inline bodies of
// documents_v2 into the BUCKET, content-addressed by the row's digest, and
// clears the inline copy — the same move scripts/backfill_bodies.ts makes
// over the Cloudflare API, but through the worker's own R2 binding (the
// object API's request rate makes the HTTP path the slow one). Paged by
// `after` (last key), so a run resumes where it stopped; idempotent — a row
// already offloaded (data = '') is never selected. One invocation handles at
// most 900 rows: the R2 puts are the invocation's subrequests.
function offloadKeyList(keys: string[]): string {
  return keys.map((key) => `'${key.replaceAll("'", "''")}'`).join(", ");
}

adminRoutes.post("/admin/offload-bodies", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const limit = Math.min(900, Math.max(1, Number(c.req.query("limit") ?? "500") || 500));
  const after = c.req.query("after") ?? "";
  // `before` bounds the walk to a key range, so several drivers can offload
  // disjoint ranges of the corpus at once without racing the same keys.
  const before = c.req.query("before") ?? "";
  const { results } = await c.env.DB.prepare(
    "SELECT key, data, digest FROM documents_v2 WHERE key > ?1 AND data <> '' AND (?3 = '' OR key < ?3) ORDER BY key LIMIT ?2",
  ).bind(after, limit, before).all<{ key: string; data: string; digest: string | null }>();
  const rows = results ?? [];

  const offloaded: string[] = [];
  let bytes = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const group = rows.slice(i, i + 100);
    const stored = await Promise.all(group.map(async (row) => {
      // putDocBody answers false for a row without a usable digest: that row
      // keeps its inline body.
      return (await putDocBody(c.env.BUCKET, row.digest, row.data)) ? row : null;
    }));
    for (const row of stored) {
      if (row === null) continue;
      offloaded.push(row.key);
      bytes += row.data.length;
    }
  }
  if (offloaded.length) {
    // One UPDATE for the page: a single-row UPDATE per key would cost one
    // D1 write each.
    const list = offloadKeyList(offloaded);
    await c.env.DB.prepare(`UPDATE documents_v2 SET data = '' WHERE data <> '' AND key IN (${list})`).run();
  }
  const lastKey = rows.length ? rows[rows.length - 1]!.key : after;
  let next: string | null = null;
  if (rows.length === limit && (before === "" || lastKey < before)) {
    next = lastKey;
  } else if (rows.length) {
    // A short page ends the range only when a bounded follow-up query agrees
    // no inline body remains after it: D1 can cut a page short under pressure
    // ("Dataset busy"), and the drivers read `next: null` as range-complete
    // (relaton-api-js#335). Answer null only on confirmation, never off the
    // page size alone.
    const rest = await c.env.DB.prepare(
      "SELECT key FROM documents_v2 WHERE key > ?1 AND data <> '' AND (?2 = '' OR key < ?2) ORDER BY key LIMIT 1",
    ).bind(lastKey, before).first<{ key: string }>();
    if (rest) next = lastKey;
  }
  return c.json({
    scanned: rows.length,
    offloaded: offloaded.length,
    bytes,
    after: lastKey,
    next,
  });
});

// Secondary realization bodies (relaton-api-js#370): a secondary row of
// document_realizations keeps its body in the BUCKET at
// docs/<digest hex[0:2]>/<digest hex>.json — the same content address as
// documents_v2 (#320) — with data = '' as the offloaded marker and digest
// naming the object. Rows written before the digest column hold their body
// inline; this route puts each such body under its store-protocol digest
// and clears the inline copy. Paged by `after` (last rowid); idempotent — a
// row already offloaded (data = '') is never selected. One invocation
// handles at most 900 rows: the R2 puts are its subrequests.
adminRoutes.post("/admin/offload-realizations", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const limit = Math.min(900, Math.max(1, Number(c.req.query("limit") ?? "500") || 500));
  const after = c.req.query("after") ?? "";
  const afterRowid = /^\d+$/.test(after) ? Number(after) : 0;
  const { results } = await c.env.DB.prepare(
    "SELECT rowid, key, flavor, data FROM document_realizations WHERE data <> '' AND rowid > ?1 ORDER BY rowid LIMIT ?2",
  ).bind(afterRowid, limit).all<{ rowid: number; key: string; flavor: string; data: string }>();
  const rows = results ?? [];

  const pending: { rowid: number; digest: string; bytes: number }[] = [];
  for (let i = 0; i < rows.length; i += 50) {
    const group = rows.slice(i, i + 50);
    const stored = await Promise.all(group.map(async (row) => {
      let digest: string;
      try {
        digest = await digestOf(JSON.parse(row.data));
      } catch {
        return null;
      }
      if (!digestHex(digest)) return null;
      return (await putDocBody(c.env.BUCKET, digest, row.data))
        ? { rowid: row.rowid, digest, bytes: row.data.length }
        : null;
    }));
    for (const item of stored) if (item) pending.push(item);
  }

  // One UPDATE per 45 rows: a CTE carries the digests by rowid (2 binds each).
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < pending.length; i += 45) {
    const group = pending.slice(i, i + 45);
    const values = group.map((_, j) => `(?${j * 2 + 1}, ?${j * 2 + 2})`).join(", ");
    stmts.push(
      c.env.DB.prepare(
        `WITH incoming(rowid, digest) AS (VALUES ${values})
         UPDATE document_realizations
            SET data = '', digest = (SELECT digest FROM incoming WHERE incoming.rowid = document_realizations.rowid)
          WHERE rowid IN (SELECT rowid FROM incoming)`,
      ).bind(...group.flatMap((p) => [p.rowid, p.digest])),
    );
  }
  for (let i = 0; i < stmts.length; i += 90) await c.env.DB.batch(stmts.slice(i, i + 90));

  const lastRowid = rows.length ? String(rows[rows.length - 1]!.rowid) : after;
  let next: string | null = null;
  if (rows.length === limit) {
    next = lastRowid;
  } else if (rows.length) {
    // Confirm the end of the range before answering null (relaton-api-js#335).
    const rest = await c.env.DB.prepare(
      "SELECT rowid FROM document_realizations WHERE data <> '' AND rowid > ?1 ORDER BY rowid LIMIT 1",
    ).bind(rows[rows.length - 1]!.rowid).first<{ rowid: number }>();
    if (rest) next = lastRowid;
  }
  return c.json({
    scanned: rows.length,
    offloaded: pending.length,
    bytes: pending.reduce((n, p) => n + p.bytes, 0),
    after: lastRowid,
    next,
  });
});

// Doctype projection fill (relaton-api-js#368): deriveSearchRow read a
// top-level data.doctype that live records do not carry (the value lives in
// ext.doctype.content), so the rows ingested before the fix have doctype
// NULL. This walks documents_v2 in key order, resolves each body through the
// bucket (the bodies live in R2), and writes only the rows whose doctype
// differs. The UPDATE names doctype alone: the FTS and trigram sync triggers
// fire on UPDATE OF docid, title, abstract / norm, so the full-text entries
// are not rewritten. Paged by `after` (last key) and bounded by `before`;
// idempotent — a row whose doctype already matches is not written.
adminRoutes.post("/admin/fill-doctype", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const limit = Math.min(900, Math.max(1, Number(c.req.query("limit") ?? "500") || 500));
  const after = c.req.query("after") ?? "";
  const before = c.req.query("before") ?? "";
  const { results } = await c.env.DB.prepare(
    `SELECT d.key, d.data, d.digest, s.doctype AS stored_doctype
     FROM documents_v2 AS d JOIN documents_search AS s ON s.key = d.key
     WHERE d.key > ?1 AND (?3 = '' OR d.key < ?3) ORDER BY d.key LIMIT ?2`,
  ).bind(after, limit, before).all<{ key: string; data: string | null; digest: string | null; stored_doctype: string | null }>();
  const rows = results ?? [];

  const changed: Record<string, string | null> = {};
  for (let i = 0; i < rows.length; i += 50) {
    const group = rows.slice(i, i + 50);
    const computed = await Promise.all(group.map(async (row) => {
      const data = parseRecord((await docBodyOf(c.env.BUCKET, row)) ?? "");
      return data === null ? null : [row.key, doctypeOf(data), row.stored_doctype] as const;
    }));
    for (const entry of computed) {
      if (entry === null) continue; // an unreadable body leaves its row alone
      const [key, doctype, stored] = entry;
      if (doctype !== stored) changed[key] = doctype;
    }
  }
  const keys = Object.keys(changed);
  if (keys.length) {
    await c.env.DB.prepare(
      `UPDATE documents_search SET doctype = filled.value
         FROM json_each(?1) AS filled
        WHERE documents_search.key = filled.key
          AND documents_search.doctype IS NOT filled.value`,
    ).bind(JSON.stringify(changed)).run();
  }
  const lastKey = rows.length ? rows[rows.length - 1]!.key : after;
  let next: string | null = null;
  if (rows.length === limit && (before === "" || lastKey < before)) {
    next = lastKey;
  } else if (rows.length) {
    // Confirm the end of the range before answering null (relaton-api-js#335).
    const rest = await c.env.DB.prepare(
      "SELECT d.key FROM documents_v2 AS d WHERE d.key > ?1 AND (?2 = '' OR d.key < ?2) ORDER BY d.key LIMIT 1",
    ).bind(lastKey, before).first<{ key: string }>();
    if (rest) next = lastKey;
  }
  return c.json({ scanned: rows.length, updated: keys.length, after: lastKey, next });
});

adminRoutes.post("/admin/store-generation/bump", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const current = await c.env.DB.prepare(
    `SELECT value FROM meta WHERE key = 'store_generation'`,
  ).first<{ value: string }>();
  const next = (Number(current?.value) || 1) + 1;
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO meta (key, value) VALUES ('store_generation', ?1)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).bind(String(next)),
    c.env.DB.prepare(
      `INSERT INTO store_journal (key, digest, op, generation)
       VALUES (NULL, NULL, 'generation', ?1)`,
    ).bind(next),
  ]);
  const head = await c.env.DB.prepare(`SELECT MAX(seq) AS seq FROM store_journal`).first<{ seq: number | null }>();
  return c.json({ generation: next, seq: head?.seq ?? null });
});

// Remote-cache warming (relaton-api-js#308). The remote cache's write path has
// no public surface — nothing a client sends is ever stored — so this is the
// operator's way in: a list of identifiers of an allowlisted namespace, each
// fetched and stored exactly as a cold read would. There is no URL parameter
// and no payload to store: only an adapter of this build can reach an
// upstream, and only for the namespace it owns. With no identifiers it is the
// cache's status probe: the namespaces on, the row and byte counts, and the
// per-host breaker state.
adminRoutes.post("/admin/remote-fetch", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const body = await c.req.json<{ identifiers?: unknown }>().catch(() => ({}) as { identifiers?: unknown });
  const identifiers = Array.isArray(body.identifiers)
    ? body.identifiers.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
  if (identifiers.length > WARM_MAX_IDENTIFIERS) {
    return c.text(`at most ${WARM_MAX_IDENTIFIERS} identifiers per request (got ${identifiers.length}).`, 400);
  }
  const warmed = await warmRemoteEntries(c.env, identifiers);
  return c.json({ warmed, cache: await remoteCacheStatus(c.env) });
});

// The freshness SLA check (relaton-api-js#358): the ingest-enabled flavors
// whose `indexed_at` is older than the age SLA or lags the dataset's
// `last_modified` by more than the lag SLA. The ops watcher (and any
// monitoring) reads `ok` and `problems` here; a retired dataset
// (`ingest:<flavor> = 'false'`) is out of the SLA.
adminRoutes.get("/admin/freshness", async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return c.text("Forbidden.", 403);
  }
  const { results } = await c.env.DB.prepare(
    "SELECT flavor, last_modified, indexed_at FROM flavors_v2 ORDER BY flavor",
  ).all<{ flavor: string; last_modified: string | null; indexed_at: string }>();
  const { results: retired } = await c.env.DB.prepare(
    "SELECT key FROM meta WHERE key LIKE 'ingest:%' AND value = 'false'",
  ).all<{ key: string }>();
  const off = new Set((retired ?? []).map((r) => r.key.slice("ingest:".length)));
  const flavors = (results ?? []).map((row) => ({ ...row, ingest: !off.has(row.flavor) }));
  const problems = freshnessProblems(flavors);
  return c.json({
    ok: problems.length === 0,
    checked_at: new Date().toISOString(),
    sla: FRESHNESS_SLA,
    flavors: flavors.length,
    problems,
  });
});

async function putBlobs(bucket: R2Bucket, blobs: Record<string, string>, concurrency = 25): Promise<void> {
  const entries = Object.entries(blobs);
  for (let i = 0; i < entries.length; i += concurrency) {
    await Promise.all(
      entries.slice(i, i + concurrency).map(([key, xml]) =>
        bucket.put(key, xml, { httpMetadata: { contentType: "text/xml; charset=utf-8" } }),
      ),
    );
  }
}