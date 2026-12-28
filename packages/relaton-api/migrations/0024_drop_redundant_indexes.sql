-- 0024: drop four indexes that another index already serves.
--
-- D1 stops at 10,000,000,000 bytes per database, and an ingest wave
-- crossed that limit on 2026-12-26 (code 7500).
--
-- documents_v2_flavor_indexed_at: same columns as idx_dv2_flavor_indexed.
-- idx_documents_v2_flavor: prefix of idx_dv2_flavor_key.
-- idx_ds_norm: prefix of idx_ds_norm_order.
-- idx_ds_pubnum: prefix of idx_ds_pubnum_order.
--
-- scripts/sql/drop_redundant_indexes.sql holds the same statements for the
-- d1-drop-redundant-indexes workflow.
DROP INDEX IF EXISTS documents_v2_flavor_indexed_at;
DROP INDEX IF EXISTS idx_documents_v2_flavor;
DROP INDEX IF EXISTS idx_ds_norm;
DROP INDEX IF EXISTS idx_ds_pubnum;
