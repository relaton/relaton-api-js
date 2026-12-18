-- relaton-api-js#276: indexes from the Cloudflare D1 recommendations.
--
-- 1. doctype, status: the facet counts of facetFor (search2.ts) and of
--    /v3 facetOf group by these columns. Without an index, each count
--    reads the full table. One column gives a covering index scan.
--    The facet queries write GROUP BY +<column>: with a text or year
--    filter, the planner then scans the table as before, and does not
--    walk this index with one row lookup for each entry.
--    No flavor-only index: idx_ds_flavor and idx_ds_flavor_key already
--    start with flavor and cover the flavor facet.
CREATE INDEX IF NOT EXISTS idx_ds_doctype ON documents_search (doctype);
CREATE INDEX IF NOT EXISTS idx_ds_status ON documents_search (status);

-- 2. findEntryRow: WHERE flavor = ? AND file IN (8 candidates). With
--    idx_ds_flavor_key, each row of the flavor is read to test file.
--    This index makes each candidate one seek.
CREATE INDEX IF NOT EXISTS idx_ds_flavor_file ON documents_search (flavor, file);
