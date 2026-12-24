-- 0023: the shared read-through cache for remote fetch results
-- (relaton-api-js#308).
--
-- One row per canonical remote key — a DOI under the namespace `doi` today,
-- another expensive upstream (ISBN, DataCite) as its own namespace tomorrow.
-- The row is metadata only: the normalized item JSON and its generated XML
-- live in R2 under `remote/<namespace>/<sha256 of the canonical
-- identifier>.{json,xml}`, so D1 keeps its query-side role and a remote blob
-- stays evictable (a dataset document is always authoritative over it).
--
-- Every row carries the model version and the adapter grammar hash it was
-- produced under, so a schema or mapping change invalidates by mismatch on
-- read — never by deleting the namespace blindly. A `not_found` row exists
-- only for a source-confirmed miss and carries a much shorter TTL: a
-- transport failure is never written here.
CREATE TABLE IF NOT EXISTS remote_cache (
  namespace TEXT NOT NULL,              -- 'doi', a future adapter's namespace
  key TEXT NOT NULL,                    -- canonical key, e.g. 'doi:10.1002/9781118653128'
  status TEXT NOT NULL CHECK (status IN ('ok', 'not_found')),
  flavor TEXT,                          -- the item's classified flavor (nist, ietf, ieee, …)
  reason TEXT,                          -- a negative entry's source-confirmed reason
  model_version TEXT NOT NULL,          -- the relaton model the item was parsed under
  grammar_hash TEXT NOT NULL,           -- the adapter mapping revision
  upstream_etag TEXT,                   -- the upstream validators, kept as provenance
  upstream_last_modified TEXT,
  fetched_at TEXT NOT NULL,
  valid_until TEXT NOT NULL,            -- fresh until here
  stale_until TEXT NOT NULL,            -- servable with a warning until here (ok rows only)
  source_url TEXT,                      -- provenance: which upstream answered
  content_hash TEXT,                    -- sha256 of the stored JSON blob (the JSON ETag)
  payload_bytes INTEGER,
  PRIMARY KEY (namespace, key)
) WITHOUT ROWID;

-- The retention sweep and the negative-cache growth alert read by validity
-- and by status; the read path is the primary key alone.
CREATE INDEX IF NOT EXISTS idx_remote_cache_valid_until ON remote_cache (valid_until);
CREATE INDEX IF NOT EXISTS idx_remote_cache_status ON remote_cache (namespace, status);
