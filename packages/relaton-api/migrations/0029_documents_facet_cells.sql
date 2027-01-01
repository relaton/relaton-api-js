-- 0029: materialised facet cells for GET /v3/documents/facets (relaton-api-js#359).
--
-- The no-`q` facet answer is a set of group-bys over documents_search:
-- publisher, doctype, flavor and year, plus the availability fold over every
-- flavor present. On the 1.3M-row corpus an unfiltered facet cache miss read
-- every index entry once per dimension (~5.2M rows, ~1.5 s), and even a
-- doctype filter read ~1.35M rows (~0.7 s).
--
-- This table holds the count of every distinct (flavor, year, doctype,
-- publisher) combination — ~4.8k rows live — so the route reads the cells of
-- its filter (at most a few thousand rows) and aggregates them in the Worker
-- (lib/facet_cells). The sync triggers below keep the cells current on every
-- writer of documents_search (the bulk ingest SQL, /admin/ingest-v2,
-- /admin/build-search, /admin/set-components, fill-doctype, the reconciler):
-- no refresh step exists to miss. An absent year, doctype or publisher is
-- stored as 0 / '' (a primary key cannot hold NULL); the route reads the
-- sentinels back as absent. The backfill seeds the table from the rows
-- already stored; the migration runs once, before the Worker that reads it.
CREATE TABLE IF NOT EXISTS documents_facet_cells (
  flavor TEXT NOT NULL,
  year INTEGER NOT NULL,
  doctype TEXT NOT NULL,
  publisher TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (flavor, year, doctype, publisher)
) WITHOUT ROWID;

-- A filter of year or doctype is not a prefix of the primary key; those two
-- seek the few cells of their filter instead of reading all of them.
CREATE INDEX IF NOT EXISTS idx_documents_facet_cells_year ON documents_facet_cells (year);
CREATE INDEX IF NOT EXISTS idx_documents_facet_cells_doctype ON documents_facet_cells (doctype);

INSERT INTO documents_facet_cells (flavor, year, doctype, publisher, n)
SELECT flavor, COALESCE(year, 0), COALESCE(doctype, ''), COALESCE(publisher, ''), COUNT(*)
FROM documents_search
GROUP BY flavor, COALESCE(year, 0), COALESCE(doctype, ''), COALESCE(publisher, '');

CREATE TRIGGER IF NOT EXISTS documents_facet_cells_ai AFTER INSERT ON documents_search BEGIN
  INSERT INTO documents_facet_cells (flavor, year, doctype, publisher, n)
  VALUES (new.flavor, COALESCE(new.year, 0), COALESCE(new.doctype, ''), COALESCE(new.publisher, ''), 1)
  ON CONFLICT (flavor, year, doctype, publisher) DO UPDATE SET n = n + 1;
END;

-- The UPDATE trigger fires only when a facet column actually changed: the
-- ingest upsert names every column in its SET list, and an unchanged row
-- must not move a cell.
CREATE TRIGGER IF NOT EXISTS documents_facet_cells_au AFTER UPDATE OF flavor, year, doctype, publisher ON documents_search
WHEN old.flavor IS NOT new.flavor OR old.year IS NOT new.year
  OR old.doctype IS NOT new.doctype OR old.publisher IS NOT new.publisher
BEGIN
  UPDATE documents_facet_cells SET n = n - 1
   WHERE flavor = old.flavor AND year = COALESCE(old.year, 0)
     AND doctype = COALESCE(old.doctype, '') AND publisher = COALESCE(old.publisher, '');
  DELETE FROM documents_facet_cells
   WHERE flavor = old.flavor AND year = COALESCE(old.year, 0)
     AND doctype = COALESCE(old.doctype, '') AND publisher = COALESCE(old.publisher, '') AND n <= 0;
  INSERT INTO documents_facet_cells (flavor, year, doctype, publisher, n)
  VALUES (new.flavor, COALESCE(new.year, 0), COALESCE(new.doctype, ''), COALESCE(new.publisher, ''), 1)
  ON CONFLICT (flavor, year, doctype, publisher) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER IF NOT EXISTS documents_facet_cells_ad AFTER DELETE ON documents_search BEGIN
  UPDATE documents_facet_cells SET n = n - 1
   WHERE flavor = old.flavor AND year = COALESCE(old.year, 0)
     AND doctype = COALESCE(old.doctype, '') AND publisher = COALESCE(old.publisher, '');
  DELETE FROM documents_facet_cells
   WHERE flavor = old.flavor AND year = COALESCE(old.year, 0)
     AND doctype = COALESCE(old.doctype, '') AND publisher = COALESCE(old.publisher, '') AND n <= 0;
END;
