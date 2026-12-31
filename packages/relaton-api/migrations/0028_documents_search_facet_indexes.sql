-- 0028: covering facet indexes for /v3/documents/facets (relaton-api-js#395).
--
-- Every facet query filters documents_search by flavor, year or doctype and
-- groups by one of its columns. Without a covering index the planner fell
-- back to a full table scan (`year = ?`: 1.3M rows read, ~16 s live) or an
-- index walk that fetched each row from the table (`flavor = ?`: ~160k rows
-- read for the doctype facet alone). Each composite index starts with a
-- filter column and carries every facet column, so a filtered facet is a
-- covering index range scan; the partial publisher index is empty while the
-- ingest projection leaves publisher NULL, so the publisher facet costs
-- nothing until publisher values are projected.
CREATE INDEX IF NOT EXISTS idx_ds_flavor_facet ON documents_search (flavor, year, doctype, publisher);
CREATE INDEX IF NOT EXISTS idx_ds_year_facet ON documents_search (year, flavor, doctype, publisher);
CREATE INDEX IF NOT EXISTS idx_ds_doctype_facet ON documents_search (doctype, flavor, year, publisher);
CREATE INDEX IF NOT EXISTS idx_ds_publisher ON documents_search (publisher) WHERE publisher IS NOT NULL;
