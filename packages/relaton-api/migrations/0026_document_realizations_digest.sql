-- 0026: the realization body address (relaton-api-js#370).
--
-- A secondary row of document_realizations moves its body to the BUCKET at
-- docs/<digest hex[0:2]>/<digest hex>.json — the same content address as
-- documents_v2 (#320): data = '' marks the offloaded body and digest names
-- the object. A primary row keeps its data = '' marker and takes the digest
-- from documents_v2. Rows written before this migration keep their inline
-- body (data <> '') until the offload-realizations driver moves them.
ALTER TABLE document_realizations ADD COLUMN digest TEXT;
