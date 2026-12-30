-- 0025: the titles that documents_search.title does not show, one per line
-- (relaton-api-js#362). GraphQL searches this column, so the titles table is
-- not necessary. The titles-to-search workflow fills the stored rows.
-- NULL: not filled yet. Empty: the document has no other titles.
ALTER TABLE documents_search ADD COLUMN other_titles TEXT;
