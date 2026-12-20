# Store protocol — the API as a remote store (relaton-api-js#160)

The API serves the store protocol defined by lutaml-store
(`Lutaml::Store::Protocol`): a journal of `(seq, key, digest, op, generation)`
records over a key → value store. The remote-adapter contract is the same one
the local store implements — conditional reads by digest, conditional writes,
journal tailing, generation reporting — so a client (the Ruby and TypeScript
usage libraries) can sync a local store with the API without any transport
semantics of its own.

The keys are `documents_v2.key` and the values are the document JSON
(`documents_v2.data`, the model's JSON as the dataset ships it).

## Digest

A digest is `sha256:<hex>` over the value's **canonical serialization**: compact
JSON with object keys sorted by Unicode code point at every level — the Ruby
`JSON.generate` form of a key-sorted value
(`packages/relaton-api/src/lib/store_protocol.ts`). The digest is the value's
identity: it is the object route's ETag, the key listing's per-key field, and
the conditional header's token.

## Endpoints

| Request | Meaning |
|---|---|
| `GET /v3/store/keys?cursor=&limit=&flavor=` | Keys with their canonical digests, key-ordered; `next_cursor` + `Link: rel="next"` while more remain. `limit` 1–10000 (default 1000). |
| `GET /v3/store/objects/{key}` | The document's canonical JSON. `ETag: "<digest>"`. `If-None-Match` naming the digest → `304`. 404 for an unknown key. |
| `HEAD /v3/store/objects/{key}` | The same headers, no body. |
| `GET /v3/store/journal?since=0&limit=1000` | NDJSON records after `since` (exclusive), one per line: `{"seq":1,"key":…,"digest":…,"op":"put","generation":1}`. `X-Relaton-Generation` and `X-Relaton-Journal-Head` headers; a `Link: rel="next"` header while more remain (follow with `since=<last seq>`). `limit` 1–5000 (default 1000). |
| `GET /v3/store/generation` | `{ "generation": N, "head_seq": M }`. |
| `PUT /v3/store/objects/{key}` (admin) | Store a document JSON object. `If-Match: "<digest>"` requires the stored digest to match; `If-None-Match: *` requires the key not to exist; a mismatch is `412` problem+json (the protocol's `ConflictError`). `201` for a new key, `200` for an update; the response carries the new `digest` and the key's `revision`. New keys need `?flavor=` (an existing flavor); `?file=` and `?keys=` are optional (`keys` are extra lookup tokens). |
| `DELETE /v3/store/objects/{key}` (admin) | `204` on delete, `404` for an unknown key, `412` on an `If-Match` mismatch. Deletes the document and its realizations; the journal gains a tombstone. |

The write half requires the `ADMIN_TOKEN` bearer token (`Authorization: Bearer
…`); the corpus itself stays git-backed (the data repos and the ingest waves
are the only automatic writers).

## Journal

`store_journal` is written by triggers on `documents_v2` (migration 0020), so
every write path lands in it with no extra statement builder:

- an inserted document with a digest journals a `put`;
- an update whose digest changes journals a `put` (re-ingesting a document
  whose canonical digest is unchanged journals nothing); a `NULL` digest
  taking its first value — the backfill — journals nothing (migration 0021:
  the initial epoch snapshot is read from the key listing, not the journal);
- a deleted document journals a `delete` tombstone (`digest` null);
- a generation bump journals a `generation` record (`key` and `digest` null).

Records carry the epoch they were written in — `store_generation` in `meta`,
the value `GET /v3/store/generation` reports. A generation bump
(`POST /admin/store-generation/bump`, admin) opens the next epoch: a quality,
fidelity or scheme correction of the served corpus. A client that sees a
generation it does not hold adopts the corrected generation wholesale
(re-lists the keys and reconciles) instead of merging records across epochs.

The journal starts with a generation marker at `seq` 1 (migration 0020). The
digest backfill (`scripts/store_digests.ts [base-url] [live|shadow]`,
`ADMIN_TOKEN`) walks `documents_v2` in key order through
`POST /admin/build-store-digests`, which computes each document's canonical
digest and writes it in batched D1 updates (`?target=shadow` runs against
the blue-green shadow binding).

## Sync walk

1. Read `GET /v3/store/generation` → the client's generation and head seq.
2. First sync: walk `GET /v3/store/keys` (pages of `next_cursor`); fetch
   `GET /v3/store/objects/{key}` (with `If-None-Match: "<digest>"` to get a
   `304` when the local copy already matches) for every key whose digest
   differs; drop local keys the listing does not name.
3. Incremental: `GET /v3/store/journal?since=<last seq>`; a `put` is a fetch
   by key (digest-conditional), a `delete` removes the local key, a
   `generation` marker is a generation change — see generation semantics.
4. A `put`/`delete` record's `generation` different from the client's means the
   client missed a generation: re-list and reconcile.

## Implementation

- `packages/relaton-api/src/lib/store_protocol.ts` — canonical JSON, digest,
  conditional-header parsing.
- `packages/relaton-api/src/routes/store.ts` — the routes.
- `packages/relaton-api/migrations/0020_store_protocol.sql` — `documents_v2.digest`,
  `store_journal`, the triggers, the initial generation marker; `0021_store_journal_snapshot.sql`
  makes the NULL → digest backfill journal nothing.
- `packages/relaton-api/src/lib/ingest_sql.ts` — computes the digest at ingest.
- `POST /admin/build-store-digests` + `scripts/store_digests.ts` — backfills
  digests on an existing database (`live` and `shadow`).
