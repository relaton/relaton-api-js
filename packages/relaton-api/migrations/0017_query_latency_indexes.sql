-- relaton-api-js#214: query-plan indexes eliminating full-table scans and
-- temp B-tree sorts on /v3/documents, /v3/resolve, and /v3/search.
--
-- 1. identifiers(raw): getDocumentByDocid (called on every /v3/resolve,
--    /v3/search, and /v3/documents/{key} fallback) previously scanned all
--    ~1.83M rows of `identifiers` (710ms+ idle, 1.7-3.5s under load).
CREATE INDEX IF NOT EXISTS idx_identifiers_raw
  ON identifiers (raw, is_primary DESC, document DESC);

-- 2. documents_search prefilter order indexes: eliminate USE TEMP B-TREE
--    FOR ORDER BY on /v3/resolve's norm and (publisher, number) lanes.
CREATE INDEX IF NOT EXISTS idx_ds_norm_order
  ON documents_search (norm, year DESC, key ASC);
CREATE INDEX IF NOT EXISTS idx_ds_pubnum_order
  ON documents_search (publisher, number, year DESC, key ASC);

-- 3. documents_search flavor-key index for /v3/documents collection walks.
CREATE INDEX IF NOT EXISTS idx_ds_flavor_key
  ON documents_search (flavor, key);
