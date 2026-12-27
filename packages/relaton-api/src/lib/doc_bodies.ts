// Document bodies in R2 (relaton-api-js#320): the split that keeps D1
// bounded by the key rows instead of the 10 GB ceiling. A document's model
// JSON — documents_v2.data, the bulk of the database — lives in the BUCKET,
// content-addressed by the record's store-protocol digest (`sha256:<hex>`
// over the canonical JSON, migration 0020 / lib/store_protocol — the same
// value /v3/store keys its journal by, so no schema change is needed):
//
//   docs/<hex[0:2]>/<hex>.json
//
// documents_v2 keeps the key row (key, flavor, file, digest, indexed_at).
// `data` holds the inline body for a row not yet offloaded and the empty
// string once the object exists (SQLite cannot drop NOT NULL without a
// table rebuild, and an empty string is not a JSON document — a reader sees
// it as "the body is in R2"). Every read resolves the body through
// docBodyOf, so both shapes answer the same bytes and the same ETag.

export const DOC_BODY_PREFIX = "docs";

/** The hex content address inside a "sha256:<hex>" digest, or null. */
export function digestHex(digest: unknown): string | null {
  if (typeof digest !== "string") return null;
  const match = /^sha256:([0-9a-f]{64})$/.exec(digest);
  return match ? match[1]! : null;
}

export function docBodyKey(hex: string): string {
  return `${DOC_BODY_PREFIX}/${hex.slice(0, 2)}/${hex}.json`;
}

/**
 * Store a body under the record's digest. Idempotent: the same digest is the
 * same object. Answers false when the row carries no digest to address it by.
 */
export async function putDocBody(bucket: R2Bucket, digest: unknown, data: string): Promise<boolean> {
  const hex = digestHex(digest);
  if (!hex) return false;
  await bucket.put(docBodyKey(hex), data);
  return true;
}

/** A documents_v2-shaped row: the inline body (empty once offloaded) and its digest. */
export interface BodyRow {
  data?: unknown;
  digest?: unknown;
}

/**
 * The body text of a row: the inline `data` when present, else the R2 object
 * the row's digest addresses. Null when neither holds the body.
 */
export async function docBodyOf(bucket: R2Bucket | undefined, row: BodyRow): Promise<string | null> {
  const inline = typeof row.data === "string" ? row.data : null;
  if (inline !== null && inline !== "") return inline;
  const hex = digestHex(row.digest);
  if (!hex || !bucket) return null;
  const obj = await bucket.get(docBodyKey(hex));
  return obj ? await obj.text() : null;
}

/** Parse a body text into the stored model JSON object, or null. */
export function parseDocBody(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const data = JSON.parse(text) as unknown;
    if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}
