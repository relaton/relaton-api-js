-- 0020: the store protocol serving side (relaton-api-js#160).
--
-- The protocol (lutaml-store's Protocol) is a journal of (seq, key, digest,
-- op, generation) records over a key -> value store. Here the keys are
-- documents_v2.key and the values are the document JSON (documents_v2.data);
-- the digest is "sha256:<hex>" over the value's canonical JSON (lib/store_protocol).
--
-- documents_v2.digest carries the canonical digest so a key listing can
-- report every key's digest without reading the objects. The journal is
-- written by triggers, so every write path — the ingest upsert, the
-- reconcile's deletes, admin edits — lands in it with no extra statement
-- builder: a put appears exactly when the canonical digest changes, and a
-- document that leaves the corpus leaves a tombstone.
ALTER TABLE documents_v2 ADD COLUMN digest TEXT;

CREATE TABLE IF NOT EXISTS store_journal (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT,
  digest TEXT,
  op TEXT NOT NULL CHECK (op IN ('put', 'delete', 'generation')),
  generation INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_store_journal_generation ON store_journal (generation, seq);

INSERT OR IGNORE INTO meta (key, value) VALUES ('store_generation', '1');

CREATE TRIGGER IF NOT EXISTS store_journal_put_ai AFTER INSERT ON documents_v2
WHEN NEW.digest IS NOT NULL
BEGIN
  INSERT INTO store_journal (key, digest, op, generation)
  VALUES (NEW.key, NEW.digest, 'put',
    COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'store_generation'), 1));
END;

CREATE TRIGGER IF NOT EXISTS store_journal_put_au AFTER UPDATE OF digest ON documents_v2
WHEN NEW.digest IS NOT NULL AND OLD.digest IS NOT NEW.digest
BEGIN
  INSERT INTO store_journal (key, digest, op, generation)
  VALUES (NEW.key, NEW.digest, 'put',
    COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'store_generation'), 1));
END;

CREATE TRIGGER IF NOT EXISTS store_journal_delete_ad AFTER DELETE ON documents_v2
WHEN OLD.digest IS NOT NULL
BEGIN
  INSERT INTO store_journal (key, digest, op, generation)
  VALUES (OLD.key, NULL, 'delete',
    COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'store_generation'), 1));
END;

-- The first generation marker: journal tailing from seq 0 starts at epoch 1.
INSERT INTO store_journal (key, digest, op, generation)
SELECT NULL, NULL, 'generation', 1
WHERE NOT EXISTS (SELECT 1 FROM store_journal);
