// The remote cache's storage: a D1 metadata row plus an R2 blob pair
// (relaton-api-js#308).
//
// D1 holds what a lookup, an invalidation decision and an eviction sweep
// need — never the item. R2 holds the normalized item JSON (which is also the
// JSON representation, byte for byte, so its digest is that representation's
// strong ETag) and the generated Relaton XML, under the same convention the
// dataset blobs use (`<namespace>/<digest>`), so a remote entry is stored the
// way a document is and stays evictable without touching the index.
//
// A row is only ever written after its blobs, so a row always has its
// content. Nothing is ever deleted here: a schema or grammar change
// invalidates by mismatch (see `remoteEntryIsCurrent`), and the retention
// sweep — a budget decision, not a read-path one — is left to operations.

import manifest from "relaton/schema/manifest.json";
import type { RemoteKey } from "./keys";

/** The model identity an entry was parsed under: the schema pin relaton-ts ships. */
export const REMOTE_MODEL_VERSION: string = `${manifest.source}@${manifest.ref}`;

export type RemoteStatus = "ok" | "not_found";

export interface RemoteEntry {
  namespace: string;
  key: string;
  status: RemoteStatus;
  flavor: string | null;
  reason: string | null;
  modelVersion: string;
  grammarHash: string;
  upstreamEtag: string | null;
  upstreamLastModified: string | null;
  fetchedAt: string;
  validUntil: string;
  staleUntil: string;
  sourceUrl: string | null;
  contentHash: string | null;
  payloadBytes: number | null;
}

interface RemoteRow {
  namespace: string;
  key: string;
  status: string;
  flavor: string | null;
  reason: string | null;
  model_version: string;
  grammar_hash: string;
  upstream_etag: string | null;
  upstream_last_modified: string | null;
  fetched_at: string;
  valid_until: string;
  stale_until: string;
  source_url: string | null;
  content_hash: string | null;
  payload_bytes: number | null;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const grammarHashes = new Map<string, Promise<string>>();

/**
 * The grammar hash of a namespace: the identity of the adapter mapping that
 * produced an entry, hashed the way the gem hashes `Relaton::VERSION` for its
 * own cache (`Relaton::Doi.grammar_hash`). A mapping revision or a relaton-ts
 * serialization bump changes it, and every entry produced under the old one
 * stops answering.
 */
export function grammarHashOf(relatonTsVersion: string, namespace: string, grammarVersion: string): Promise<string> {
  const identity = `${namespace}:${grammarVersion}+${relatonTsVersion}`;
  let hash = grammarHashes.get(identity);
  if (!hash) {
    hash = sha256Hex(identity);
    grammarHashes.set(identity, hash);
  }
  return hash;
}

/** Whether an entry was produced under the model and grammar in this build. */
export function remoteEntryIsCurrent(entry: RemoteEntry, grammarHash: string): boolean {
  return entry.modelVersion === REMOTE_MODEL_VERSION && entry.grammarHash === grammarHash;
}

/**
 * The R2 keys of an entry's two representations: the digest of the canonical
 * identifier, not the identifier itself — a DOI carries `/` and occasionally
 * characters no object key should, and a fixed-length key keeps the bucket
 * flat and its listing cheap. The identifier stays readable on the object's
 * `customMetadata`.
 */
export async function remoteBlobKeysOf(key: RemoteKey): Promise<{ json: string; xml: string }> {
  const digest = await sha256Hex(key.identifier);
  return {
    json: `remote/${key.namespace}/${digest}.json`,
    xml: `remote/${key.namespace}/${digest}.xml`,
  };
}

function toEntry(row: RemoteRow): RemoteEntry {
  return {
    namespace: row.namespace,
    key: row.key,
    status: row.status === "not_found" ? "not_found" : "ok",
    flavor: row.flavor,
    reason: row.reason,
    modelVersion: row.model_version,
    grammarHash: row.grammar_hash,
    upstreamEtag: row.upstream_etag,
    upstreamLastModified: row.upstream_last_modified,
    fetchedAt: row.fetched_at,
    validUntil: row.valid_until,
    staleUntil: row.stale_until,
    sourceUrl: row.source_url,
    contentHash: row.content_hash,
    payloadBytes: row.payload_bytes,
  };
}

const ENTRY_COLUMNS = `namespace, key, status, flavor, reason, model_version, grammar_hash,
  upstream_etag, upstream_last_modified, fetched_at, valid_until, stale_until,
  source_url, content_hash, payload_bytes`;

/** The metadata row of a canonical remote key. */
export async function lookupRemoteEntry(db: D1Database, key: RemoteKey): Promise<RemoteEntry | null> {
  const row = await db
    .prepare(`SELECT ${ENTRY_COLUMNS} FROM remote_cache WHERE namespace = ?1 AND key = ?2`)
    .bind(key.namespace, key.key)
    .first<RemoteRow>();
  return row ? toEntry(row) : null;
}

/** One stored representation, or null when the blob is gone (the row is then unusable). */
export async function readRemoteBlob(bucket: R2Bucket, blobKey: string): Promise<string | null> {
  const obj = await bucket.get(blobKey);
  if (!obj) return null;
  return obj.text();
}

export interface RemoteWrite {
  key: RemoteKey;
  status: RemoteStatus;
  flavor: string | null;
  reason: string | null;
  grammarHash: string;
  upstreamEtag: string | null;
  upstreamLastModified: string | null;
  fetchedAt: string;
  validUntil: string;
  staleUntil: string;
  sourceUrl: string | null;
  /** The normalized item JSON — also the JSON representation. Null for a negative entry. */
  json: string | null;
  /** The generated Relaton XML of the same item. */
  xml: string | null;
}

/**
 * Store an entry: blobs first, then the row. A concurrent writer of the same
 * key loses nothing — the last row wins and both wrote their own blobs.
 */
export async function writeRemoteEntry(db: D1Database, bucket: R2Bucket, write: RemoteWrite): Promise<void> {
  const blobs = await remoteBlobKeysOf(write.key);
  const contentHash = write.json === null ? null : await sha256Hex(write.json);
  if (write.json !== null) {
    await bucket.put(blobs.json, write.json, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: remoteBlobMetadata(write),
    });
  }
  if (write.xml !== null) {
    await bucket.put(blobs.xml, write.xml, {
      httpMetadata: { contentType: "application/xml; charset=utf-8" },
      customMetadata: remoteBlobMetadata(write),
    });
  }
  await db
    .prepare(
      `INSERT INTO remote_cache (${ENTRY_COLUMNS})
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
       ON CONFLICT (namespace, key) DO UPDATE SET
         status = excluded.status,
         flavor = excluded.flavor,
         reason = excluded.reason,
         model_version = excluded.model_version,
         grammar_hash = excluded.grammar_hash,
         upstream_etag = excluded.upstream_etag,
         upstream_last_modified = excluded.upstream_last_modified,
         fetched_at = excluded.fetched_at,
         valid_until = excluded.valid_until,
         stale_until = excluded.stale_until,
         source_url = excluded.source_url,
         content_hash = excluded.content_hash,
         payload_bytes = excluded.payload_bytes`,
    )
    .bind(
      write.key.namespace,
      write.key.key,
      write.status,
      write.flavor,
      write.reason,
      REMOTE_MODEL_VERSION,
      write.grammarHash,
      write.upstreamEtag,
      write.upstreamLastModified,
      write.fetchedAt,
      write.validUntil,
      write.staleUntil,
      write.sourceUrl,
      contentHash,
      write.json === null ? null : new TextEncoder().encode(write.json).byteLength,
    )
    .run();
}

function remoteBlobMetadata(write: RemoteWrite): Record<string, string> {
  return {
    namespace: write.key.namespace,
    key: write.key.key,
    fetched_at: write.fetchedAt,
    model_version: REMOTE_MODEL_VERSION,
    grammar_hash: write.grammarHash,
    ...(write.sourceUrl ? { source_url: write.sourceUrl } : {}),
  };
}

/** Row and byte counts of the namespace, for the growth metrics. */
export async function remoteCacheSizes(db: D1Database): Promise<{ entries: number; ok: number; negative: number; payloadBytes: number }> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS entries,
              SUM(status = 'ok') AS ok,
              SUM(status = 'not_found') AS negative,
              COALESCE(SUM(payload_bytes), 0) AS payload_bytes
       FROM remote_cache`,
    )
    .first<{ entries: number; ok: number | null; negative: number | null; payload_bytes: number | null }>();
  return {
    entries: row?.entries ?? 0,
    ok: row?.ok ?? 0,
    negative: row?.negative ?? 0,
    payloadBytes: row?.payload_bytes ?? 0,
  };
}
