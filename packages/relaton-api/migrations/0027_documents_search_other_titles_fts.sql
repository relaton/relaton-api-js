-- 0027: the titles in other languages in the keyword index (relaton-api-js#369).
--
-- documents_search_fts gains an other_titles column (the titles the shown
-- title does not hold, one per line — migration 0025): a word query finds a
-- document by its French or German title too. The table is external-content
-- (FTS5 cannot add a column in place), so it is dropped and recreated with
-- its three sync triggers; the index is empty until
-- scripts/search_index_rebuild.ts fills it (ftsReady then answers through the
-- LIKE fallback). The trigram index gains nothing: other_titles is 565 MB of
-- text (eu alone 544 MB) and a trigram index over it measured ~4.4x its text
-- (~2.4 GB, D1 at 5.1 GB), where unicode61 measured ~0.8x (~465 MB); the
-- substring lane stays on docid/title and /v3 matches other-language titles
-- by words through this index.
DROP TRIGGER IF EXISTS documents_search_fts_ai;
DROP TRIGGER IF EXISTS documents_search_fts_ad;
DROP TRIGGER IF EXISTS documents_search_fts_au;
DROP TABLE IF EXISTS documents_search_fts;

CREATE VIRTUAL TABLE documents_search_fts USING fts5(
  docid,
  title,
  abstract,
  other_titles,
  content='documents_search',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER documents_search_fts_ai AFTER INSERT ON documents_search BEGIN
  INSERT INTO documents_search_fts(rowid, docid, title, abstract, other_titles)
  VALUES (new.rowid, new.docid, new.title, new.abstract, new.other_titles);
END;

CREATE TRIGGER documents_search_fts_ad AFTER DELETE ON documents_search BEGIN
  INSERT INTO documents_search_fts(documents_search_fts, rowid, docid, title, abstract, other_titles)
  VALUES ('delete', old.rowid, old.docid, old.title, old.abstract, old.other_titles);
END;

CREATE TRIGGER documents_search_fts_au AFTER UPDATE OF docid, title, abstract, other_titles ON documents_search BEGIN
  INSERT INTO documents_search_fts(documents_search_fts, rowid, docid, title, abstract, other_titles)
  VALUES ('delete', old.rowid, old.docid, old.title, old.abstract, old.other_titles);
  INSERT INTO documents_search_fts(rowid, docid, title, abstract, other_titles)
  VALUES (new.rowid, new.docid, new.title, new.abstract, new.other_titles);
END;
