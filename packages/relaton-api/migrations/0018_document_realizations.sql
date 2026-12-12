-- relaton-api-js#241: ISO 690 Work + Manifestations (realizations).
-- A jointly published standard (e.g. ISO/IEC 27001:2013, ISO/IEC DIR 1) is ONE
-- work in documents_v2 (owned by its primary publisher per ISO 690:2021 clause
-- 8.11.2.2), while every publishing SDO's distinct edition (cover page, style,
-- intro, store URI, publisher-qualified docid) is stored losslessly here.
CREATE TABLE IF NOT EXISTS document_realizations (
  key TEXT NOT NULL,
  flavor TEXT NOT NULL,
  file TEXT NOT NULL,
  data TEXT NOT NULL,
  docid TEXT,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (key, flavor)
);

CREATE INDEX IF NOT EXISTS idx_realizations_flavor_key
  ON document_realizations (flavor, key);
CREATE INDEX IF NOT EXISTS idx_realizations_flavor_indexed
  ON document_realizations (flavor, indexed_at);
CREATE INDEX IF NOT EXISTS idx_realizations_docid
  ON document_realizations (docid);
