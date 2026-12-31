import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../env";
import { tokenMatches } from "../lib/admin_auth";
import { bumpFlavorEpoch } from "../lib/edge_doc_alias";
import { decodeCursor, encodeCursor } from "../lib/cursor";
import { buildIngestStatements } from "../lib/ingest_sql";
import { docBodyOf, putDocBody } from "../lib/doc_bodies";
import {
  DEFAULT_GENERATION,
  STORE_GENERATION_KEY,
  canonicalJson,
  digestOf,
  entityTagOf,
  ifMatchSatisfied,
  ifNoneMatchAllows,
  ifNoneMatchSatisfied,
} from "../lib/store_protocol";
import { workerLaneKeys } from "../pubid/lanes";

// The store protocol serving side (relaton-api-js#160): the remote-adapter
// contract of lutaml-store's Protocol over the document corpus.
//
//   GET    /v3/store/objects/{key}  -> canonical JSON, ETag = the digest
//                                      If-None-Match: <digest> -> 304
//   HEAD   /v3/store/objects/{key}  -> ETag without the body
//   PUT    /v3/store/objects/{key}  (admin) If-Match: <digest> | If-None-Match: *
//                                      -> 412 on a mismatch (ConflictError)
//   DELETE /v3/store/objects/{key}  (admin) If-Match: <digest> -> 204 | 404
//   GET    /v3/store/keys           -> key list with digests (?cursor&limit&flavor)
//   GET    /v3/store/journal        -> NDJSON records (?since=seq&limit)
//   GET    /v3/store/generation     -> {generation, head_seq}
//
// The value of a key is documents_v2.data (the model's JSON). The journal
// (store_journal) is written by triggers on documents_v2, so the ingest and
// reconcile paths need no protocol code of their own; the digest rides
// documents_v2.digest.

const JSON_TYPE = "application/json; charset=utf-8" as const;
const NDJSON_TYPE = "application/x-ndjson; charset=utf-8" as const;
const STORE_CACHE = "public, max-age=60";

function problem(c: any, status: number, title: string, detail?: string) {
  return c.json({ type: "about:blank", title, status, ...(detail ? { detail } : {}) }, status as 400, {
    "content-type": "application/problem+json",
  });
}

function forbidden(c: any) {
  return c.text("Forbidden.", 403);
}

interface JournalRow {
  seq: number;
  key: string | null;
  digest: string | null;
  op: string;
  generation: number;
}

interface StoreRow {
  key: string;
  flavor: string;
  file: string;
  digest: string | null;
  data: string | null;
}

// The digest a put records — the stored one, or computed for a row the
// digest backfill has not reached yet.
async function currentDigestOf(bucket: R2Bucket, row: StoreRow): Promise<string> {
  return row.digest ?? digestOf(JSON.parse((await docBodyOf(bucket, row)) ?? "null"));
}

async function storeState(db: D1Database): Promise<{ generation: number; head_seq: number }> {
  const row = await db.prepare(
    `SELECT
       (SELECT CAST(value AS INTEGER) FROM meta WHERE key = ?1) AS generation,
       (SELECT COALESCE(MAX(seq), 0) FROM store_journal) AS head_seq`,
  ).bind(STORE_GENERATION_KEY).first<{ generation: number | null; head_seq: number | null }>();
  return { generation: row?.generation ?? DEFAULT_GENERATION, head_seq: row?.head_seq ?? 0 };
}

const storeKeysRoute = createRoute({
  method: "get",
  path: "/v3/store/keys",
  request: {
    query: z.object({
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(10_000).optional(),
      flavor: z.string().min(1).optional(),
    }),
  },
  responses: {
    200: {
      description: "The store's keys with their canonical digests, key-ordered, with a Link header when more remain",
      content: { "application/json": { schema: z.any() } },
    },
    422: { description: "Invalid cursor", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const storeObjectRoute = createRoute({
  method: "get",
  path: "/v3/store/objects/{key}",
  request: {
    params: z.object({ key: z.string().min(1) }),
  },
  responses: {
    200: {
      description: "The document's canonical JSON; the ETag is its store-protocol digest (sha256:<hex>)",
      content: { "application/json": { schema: z.any() } },
    },
    304: { description: "Not modified (If-None-Match names the digest)" },
    404: { description: "Unknown key", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const storeJournalRoute = createRoute({
  method: "get",
  path: "/v3/store/journal",
  request: {
    query: z.object({
      since: z.coerce.number().int().min(0).optional(),
      limit: z.coerce.number().int().min(1).max(5_000).optional(),
    }),
  },
  responses: {
    200: {
      description: "Journal records after `since` as NDJSON lines: {seq, key, digest, op, generation}; a Link header while more remain",
      content: { "application/x-ndjson": { schema: z.string() }, "text/plain": { schema: z.string() } },
    },
  },
});

const storeGenerationRoute = createRoute({
  method: "get",
  path: "/v3/store/generation",
  responses: {
    200: {
      description: "The store's generation epoch and journal head seq",
      content: { "application/json": { schema: z.any() } },
    },
  },
});

const storePutRoute = createRoute({
  method: "put",
  path: "/v3/store/objects/{key}",
  request: {
    params: z.object({ key: z.string().min(1) }),
    query: z.object({
      flavor: z.string().min(1).optional(),
      file: z.string().min(1).optional(),
      keys: z.string().optional(),
    }),
    body: { content: { "application/json": { schema: z.any() } } },
  },
  responses: {
    200: { description: "Stored (an existing key's value changed)", content: { "application/json": { schema: z.any() } } },
    201: { description: "Stored (a new key)", content: { "application/json": { schema: z.any() } } },
    400: { description: "Body is not a JSON object, or flavor is missing/unknown for a new key", content: { "application/problem+json": { schema: z.any() } } },
    403: { description: "Admin token required" },
    412: { description: "Precondition failed: If-Match/If-None-Match does not name the stored digest", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const storeDeleteRoute = createRoute({
  method: "delete",
  path: "/v3/store/objects/{key}",
  request: {
    params: z.object({ key: z.string().min(1) }),
  },
  responses: {
    204: { description: "Deleted; the journal carries a tombstone" },
    403: { description: "Admin token required" },
    404: { description: "Unknown key", content: { "application/problem+json": { schema: z.any() } } },
    412: { description: "Precondition failed: If-Match does not name the stored digest", content: { "application/problem+json": { schema: z.any() } } },
  },
});

export const storeRoutes = new OpenAPIHono<AppEnv>();

storeRoutes.openapi(storeKeysRoute, async (c) => {
  const q = c.req.valid("query");
  const cursor = decodeCursor(q.cursor);
  if (cursor === undefined) {
    return problem(c, 422, "Unprocessable Content", "cursor is not a valid token");
  }
  const limit = q.limit ?? 1000;
  const binds: (string | number)[] = [cursor ?? "", limit + 1];
  let sql = "SELECT key, digest FROM documents_v2 WHERE key > ?1";
  if (q.flavor) {
    binds.push(q.flavor);
    sql += ` AND flavor = ?${binds.length}`;
  }
  sql += " ORDER BY key LIMIT ?2";
  const { results } = await c.env.DB.prepare(sql).bind(...binds).all<{ key: string; digest: string | null }>();
  const rows = results ?? [];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const nextCursor = hasMore && page.length ? encodeCursor(page[page.length - 1]!.key) : null;
  const headers: Record<string, string> = { "Cache-Control": STORE_CACHE };
  if (nextCursor) {
    const next = new URL(c.req.url);
    next.searchParams.set("cursor", nextCursor);
    next.searchParams.set("limit", String(limit));
    headers.Link = `<${next.pathname}${next.search}>; rel="next"`;
  }
  return c.json({ items: page.map((r) => ({ key: r.key, digest: r.digest ?? null })), next_cursor: nextCursor }, 200, headers);
});

storeRoutes.openapi(storeObjectRoute, async (c) => {
  const { key } = c.req.valid("param");
  const keyText = decodeURIComponent(key);
  const row = await c.env.DB.prepare(
    "SELECT key, digest, data FROM documents_v2 WHERE key = ?1",
  ).bind(keyText).first<{ key: string; digest: string | null; data: string | null }>();
  if (!row) return problem(c, 404, "Not Found", `unknown key ${keyText}`);

  const body = await docBodyOf(c.env.BUCKET, row);
  if (body === null) return problem(c, 500, "Internal Server Error", `no stored body for ${keyText}`);
  const parsed: unknown = JSON.parse(body);
  const canonical = canonicalJson(parsed);
  const digest = row.digest ?? (await digestOf(parsed));
  const headers: Record<string, string> = { ETag: entityTagOf(digest), "Cache-Control": STORE_CACHE };
  if (ifNoneMatchSatisfied(c.req.header("If-None-Match"), digest)) {
    return c.body(null, 304, headers);
  }
  if (c.req.method === "HEAD") {
    return c.body(null, 200, headers);
  }
  return c.body(canonical, 200, { ...headers, "content-type": JSON_TYPE });
});

storeRoutes.openapi(storeJournalRoute, async (c) => {
  const q = c.req.valid("query");
  const since = q.since ?? 0;
  const limit = q.limit ?? 1000;
  const { results } = await c.env.DB.prepare(
    "SELECT seq, key, digest, op, generation FROM store_journal WHERE seq > ?1 ORDER BY seq LIMIT ?2",
  ).bind(since, limit + 1).all<JournalRow>();
  const rows = results ?? [];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const state = await storeState(c.env.DB);
  const body = page
    .map((r) => JSON.stringify({ seq: r.seq, key: r.key, digest: r.digest, op: r.op, generation: r.generation }))
    .join("\n") + (page.length ? "\n" : "");
  const headers: Record<string, string> = {
    "Cache-Control": "public, max-age=5",
    "X-Relaton-Generation": String(state.generation),
    "X-Relaton-Journal-Head": String(state.head_seq),
  };
  if (hasMore && page.length) {
    const next = new URL(c.req.url);
    next.searchParams.set("since", String(page[page.length - 1]!.seq));
    next.searchParams.set("limit", String(limit));
    headers.Link = `<${next.pathname}${next.search}>; rel="next"`;
  }
  return c.text(body, 200, { ...headers, "content-type": NDJSON_TYPE });
});

storeRoutes.openapi(storeGenerationRoute, async (c) => {
  return c.json(await storeState(c.env.DB));
});

storeRoutes.openapi(
  storePutRoute,
  async (c) => {
    if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
      return forbidden(c);
    }
    const { key } = c.req.valid("param");
    const keyText = decodeURIComponent(key);
    const q = c.req.valid("query");
    const body = c.req.valid("json") as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return problem(c, 400, "Bad Request", "the body must be a document JSON object");
    }

    const row = await c.env.DB.prepare(
      "SELECT key, flavor, file, digest, data FROM documents_v2 WHERE key = ?1",
    ).bind(keyText).first<StoreRow>();
    const currentDigest = row ? await currentDigestOf(c.env.BUCKET, row) : null;
    if (!ifMatchSatisfied(c.req.header("If-Match"), currentDigest)) {
      return problem(c, 412, "Precondition Failed", `If-Match does not name the stored digest of ${keyText}`);
    }
    if (!ifNoneMatchAllows(c.req.header("If-None-Match"), currentDigest)) {
      return problem(c, 412, "Precondition Failed", `${keyText} is stored with digest ${currentDigest}`);
    }

    const flavor = row?.flavor ?? q.flavor;
    if (!flavor) return problem(c, 400, "Bad Request", "flavor is required for a new key");
    if (!row) {
      const known = await c.env.DB.prepare("SELECT flavor FROM flavors_v2 WHERE flavor = ?1").bind(flavor).first();
      if (!known) return problem(c, 400, "Bad Request", `unknown flavor: ${flavor}`);
    }
    const file = row?.file
      ?? q.file
      ?? `data/${keyText.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "document"}.yaml`;

    const existing = row
      ? ((await c.env.DB.prepare("SELECT key FROM doc_keys WHERE document = ?1").bind(keyText).all<{ key: string }>()).results ?? [])
        .map((r) => r.key)
      : [];
    const supplied = (q.keys ?? "").split(",").map((k) => k.trim()).filter(Boolean);
    const tokens = [...new Set([...existing, ...supplied, keyText])];

    const stmts = await buildIngestStatements({
      flavor,
      repo: `relaton/relaton-data-${flavor}`,
      rows: [{ key: keyText, file, data: body as Record<string, unknown>, keys: tokens }],
      blobs: {},
    }, new Date().toISOString(), workerLaneKeys(), {
      put: async (digest, data) => {
        await putDocBody(c.env.BUCKET, digest, data);
      },
    });

    try {
      const prepared = stmts.map((st) => c.env.DB.prepare(st.sql).bind(...st.binds));
      for (let i = 0; i < prepared.length; i += 90) {
        await c.env.DB.batch(prepared.slice(i, i + 90));
      }
    } catch (e) {
      console.error(`store put failed for ${keyText}: ${String(e)}`);
      return problem(c, 500, "Internal Server Error", String(e));
    }

    const digest = await digestOf(body);
    const revision = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM store_journal WHERE key = ?1",
    ).bind(keyText).first<{ n: number }>();
    return c.json(
      { key: keyText, digest, revision: revision?.n ?? null },
      row ? 200 : 201,
      { ETag: entityTagOf(digest) },
    );
  },
  (result, c) => {
    if (!result.success) {
      return problem(c, 400, "Bad Request", result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    }
  },
);

storeRoutes.openapi(storeDeleteRoute, async (c) => {
  if (!c.env.ADMIN_TOKEN || !tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN)) {
    return forbidden(c);
  }
  const { key } = c.req.valid("param");
  const keyText = decodeURIComponent(key);
  const row = await c.env.DB.prepare(
    "SELECT key, flavor, file, digest, data FROM documents_v2 WHERE key = ?1",
  ).bind(keyText).first<StoreRow>();
  if (!row) return problem(c, 404, "Not Found", `unknown key ${keyText}`);
  const currentDigest = await currentDigestOf(c.env.BUCKET, row);
  if (!ifMatchSatisfied(c.req.header("If-Match"), currentDigest)) {
    return problem(c, 412, "Precondition Failed", `If-Match does not name the stored digest of ${keyText}`);
  }

  const realizations = await c.env.DB.prepare(
    "SELECT DISTINCT flavor FROM document_realizations WHERE key = ?1",
  ).bind(keyText).all<{ flavor: string }>();
  const flavors = [...new Set([row.flavor, ...(realizations.results ?? []).map((r) => r.flavor)])];
  const recount = `UPDATE flavors_v2 SET doc_count = (
      SELECT COUNT(*) FROM (
        SELECT key FROM documents_v2 WHERE flavor = ?1
        UNION
        SELECT key FROM document_realizations WHERE flavor = ?1
      )) WHERE flavor = ?1`;
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM document_realizations WHERE key = ?1").bind(keyText),
    c.env.DB.prepare("DELETE FROM documents_v2 WHERE key = ?1").bind(keyText),
    ...flavors.map((flavor) => c.env.DB.prepare(recount).bind(flavor)),
  ]);
  // A deleted record must not keep answering from an edge-cache document
  // alias: bump the affected flavours' epoch (relaton-api-js#388).
  for (const flavor of flavors) await bumpFlavorEpoch(flavor);
  return c.body(null, 204);
});
