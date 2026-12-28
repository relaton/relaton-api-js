// The CLI's R2 body sink (relaton-api-js#335): `ingest --v2 --dump-sql`
// stores each document body in the worker's R2 bucket, content-addressed by
// the record's store-protocol digest — the object the worker route writes
// through its BUCKET binding (lib/doc_bodies.putDocBody):
//
//   docs/<hex[0:2]>/<hex>.json  <-  the body JSON text
//
// The SQL can then write documents_v2.data = '' with the digest column set,
// and the unchanged read path (docBodyOf / parseDocBody) serves the body
// from the bucket exactly as it serves an inline one.
//
// The CLI runs outside Workers, so the PUT goes to the Cloudflare REST API
// against the existing relaton-api-data bucket — the same request shape
// scripts/backfill_bodies.ts's direct mode makes (Bearer CLOUDFLARE_API_TOKEN,
// account CLOUDFLARE_ACCOUNT_ID, bucket CLOUDFLARE_R2_BUCKET or the
// worker's BUCKET binding name).
import type { IngestBodySink } from "./ingest_sql.ts";
import { digestHex, docBodyKey } from "./doc_bodies.ts";

/** The worker's BUCKET binding name (wrangler.jsonc). */
export const R2_BUCKET = "relaton-api-data";

export interface R2BodySinkOptions {
  accountId: string;
  token: string;
  bucket?: string;
  fetchImpl?: typeof fetch;
  /** Retry delays for a 429/5xx, in order; the initial attempt is not counted. */
  retryDelaysMs?: number[];
}

/** The object's REST URL under the bucket's contents path. */
export function r2ObjectUrl(accountId: string, bucket: string, key: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${
    key.split("/").map(encodeURIComponent).join("/")
  }`;
}

/**
 * PUT one object's text body through the Cloudflare REST API, retrying a
 * 429 (the API throttles bursts) or 5xx with exponential backoff.
 */
export async function putR2Object(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  body: string,
  retryDelaysMs: number[] = [500, 1000, 2000, 4000, 8000],
): Promise<void> {
  for (let attempt = 0;; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        body,
      });
    } catch (error) {
      // A network-level failure throws instead of answering; retry it on the
      // same budget as a 5xx.
      if (attempt < retryDelaysMs.length) {
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
        continue;
      }
      throw new Error(`R2 put ${url} failed: ${(error as Error).message}`);
    }
    if (res.ok) return;
    const detail = (await res.text()).slice(0, 200);
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < retryDelaysMs.length) {
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
      continue;
    }
    throw new Error(`R2 put ${url} failed (${res.status}): ${detail}`);
  }
}

/**
 * An IngestBodySink that writes the body to the bucket over the Cloudflare
 * API under docs/<hex[0:2]>/<hex>.json — the same key and body bytes
 * putDocBody stores and docBodyOf reads back. A digest without a content
 * address is skipped: the builder cannot address it and keeps that row's
 * body inline.
 */
export function cloudflareBodySink(opts: R2BodySinkOptions): IngestBodySink {
  const bucket = opts.bucket ?? R2_BUCKET;
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    async put(digest: string, data: string): Promise<void> {
      const hex = digestHex(digest);
      if (!hex) return;
      await putR2Object(fetchImpl, r2ObjectUrl(opts.accountId, bucket, docBodyKey(hex)), opts.token, data, opts.retryDelaysMs);
    },
  };
}

export interface WorkerBodySinkOptions {
  base: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Retry delays for a 429/5xx, in order; the initial attempt is not counted. */
  retryDelaysMs?: number[];
}

/**
 * An IngestBodySink that POSTs each body to the worker's /admin/doc-bodies
 * route, where the worker stores it through its BUCKET binding (the same
 * putDocBody write as the ingest-v2 path). The Cloudflare REST object API
 * throttles the burst of PUTs a corpus-sized dump makes (429), so the dump
 * prefers this route when an admin token is configured. A digest without a
 * content address is skipped, matching cloudflareBodySink.
 */
export function workerBodySink(opts: WorkerBodySinkOptions): IngestBodySink {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${opts.base.replace(/\/+$/, "")}/admin/doc-bodies`;
  const retryDelaysMs = opts.retryDelaysMs ?? [500, 1000, 2000, 4000, 8000];
  return {
    async put(digest: string, data: string): Promise<void> {
      const hex = digestHex(digest);
      if (!hex) return;
      const payload = JSON.stringify({ digest, data });
      for (let attempt = 0;; attempt++) {
        let res: Response;
        try {
          res = await fetchImpl(url, {
            method: "POST",
            headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" },
            body: payload,
          });
        } catch (error) {
          // A network-level failure (connection reset, DNS) throws instead of
          // answering; retry it on the same budget as a 5xx.
          if (attempt < retryDelaysMs.length) {
            await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
            continue;
          }
          throw new Error(`worker body put failed: ${(error as Error).message}`);
        }
        if (res.ok) return;
        const detail = (await res.text()).slice(0, 200);
        const retryable = res.status === 429 || res.status >= 500;
        if (retryable && attempt < retryDelaysMs.length) {
          await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
          continue;
        }
        throw new Error(`worker body put failed (${res.status}): ${detail}`);
      }
    },
  };
}
