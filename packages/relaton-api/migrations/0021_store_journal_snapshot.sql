-- 0021: the digest backfill is a snapshot, not a change (relaton-api-js#160).
--
-- The journal records changes: a put is journaled once the key's digest was
-- already known (OLD.digest non-null). Setting a NULL digest to its first
-- value — the backfill, or a pre-protocol row's first re-ingest — is the
-- initial epoch snapshot: a client reads it from the key listing on its
-- first adopt, not from a journal record. Without this, backfilling the
-- corpus journaled one put per document (a million-row snapshot).
DROP TRIGGER IF EXISTS store_journal_put_au;

CREATE TRIGGER store_journal_put_au AFTER UPDATE OF digest ON documents_v2
WHEN NEW.digest IS NOT NULL AND OLD.digest IS NOT NULL
  AND OLD.digest IS NOT NEW.digest
BEGIN
  INSERT INTO store_journal (key, digest, op, generation)
  VALUES (NEW.key, NEW.digest, 'put',
    COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'store_generation'), 1));
END;
