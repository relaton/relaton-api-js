-- 0029: materialised facet counts for /v3/documents/facets (relaton-api-js#359).
--
-- A q-less facet answer groups documents_search by publisher, doctype, year
-- and flavor under an optional flavor/year/doctype filter: four group-bys
-- over the projection (5.3 M rows read unfiltered, ~1.5 s live;
-- ?doctype=standard 449k rows ~0.7 s). documents_search_facet_counts holds
-- one row per distinct (flavor, year, doctype, publisher) combination
-- (~4,800 live) with its document count; the triggers on documents_search
-- keep it exact on every INSERT, DELETE and UPDATE of a facet column —
-- including the ON CONFLICT DO UPDATE upsert of the ingest path and the
-- foreign-key cascade from documents_v2. A `q` facet keeps grouping
-- documents_search: the text match is dynamic and has no materialised form.
--
-- The key is the JSON array of the four dimension values, so a NULL
-- dimension stays distinct in the key and is summed exactly as the
-- projection's GROUP BY counts it.
CREATE TABLE IF NOT EXISTS documents_search_facet_counts (
  facet_key TEXT PRIMARY KEY,
  flavor TEXT NOT NULL,
  year INTEGER,
  doctype TEXT,
  publisher TEXT,
  n INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO documents_search_facet_counts (facet_key, flavor, year, doctype, publisher, n)
SELECT json_array(flavor, year, doctype, publisher), flavor, year, doctype, publisher, COUNT(*)
FROM documents_search
GROUP BY flavor, year, doctype, publisher;

CREATE TRIGGER IF NOT EXISTS documents_search_facet_counts_ai AFTER INSERT ON documents_search BEGIN
  INSERT INTO documents_search_facet_counts (facet_key, flavor, year, doctype, publisher, n)
  VALUES (json_array(new.flavor, new.year, new.doctype, new.publisher),
          new.flavor, new.year, new.doctype, new.publisher, 1)
  ON CONFLICT(facet_key) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER IF NOT EXISTS documents_search_facet_counts_ad AFTER DELETE ON documents_search BEGIN
  UPDATE documents_search_facet_counts SET n = n - 1
   WHERE facet_key = json_array(old.flavor, old.year, old.doctype, old.publisher);
  DELETE FROM documents_search_facet_counts
   WHERE facet_key = json_array(old.flavor, old.year, old.doctype, old.publisher) AND n <= 0;
END;

CREATE TRIGGER IF NOT EXISTS documents_search_facet_counts_au
AFTER UPDATE OF flavor, year, doctype, publisher ON documents_search
WHEN old.flavor IS NOT new.flavor OR old.year IS NOT new.year
  OR old.doctype IS NOT new.doctype OR old.publisher IS NOT new.publisher
BEGIN
  UPDATE documents_search_facet_counts SET n = n - 1
   WHERE facet_key = json_array(old.flavor, old.year, old.doctype, old.publisher);
  DELETE FROM documents_search_facet_counts
   WHERE facet_key = json_array(old.flavor, old.year, old.doctype, old.publisher) AND n <= 0;
  INSERT INTO documents_search_facet_counts (facet_key, flavor, year, doctype, publisher, n)
  VALUES (json_array(new.flavor, new.year, new.doctype, new.publisher),
          new.flavor, new.year, new.doctype, new.publisher, 1)
  ON CONFLICT(facet_key) DO UPDATE SET n = n + 1;
END;
