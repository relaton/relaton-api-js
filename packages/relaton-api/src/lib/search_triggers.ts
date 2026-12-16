import type { SqlStatement } from "./ingest_sql.ts";

// Bulk-import FTS bypass: every documents_search upsert fires the FTS5
// sync triggers (migration 0009), and the delete+insert pair grows with
// the index - by the tail of a corpus-class import the batches stall past
// the import API's patience and wrangler silently drops the rest of the
// file ("Warning: leftover buffer", 2026-11-12 etsi legs, twice,
// deterministically at the same statement). The bulk path drops the
// triggers before the data files.
// The worker POST path never touches these - its batches are small.
// Trigger bodies mirror migration 0009; keep them in sync.
export function bulkTriggerDropStatements(): SqlStatement[] {
  return [
    `DROP TRIGGER IF EXISTS documents_search_fts_ai`,
    `DROP TRIGGER IF EXISTS documents_search_fts_ad`,
    `DROP TRIGGER IF EXISTS documents_search_fts_au`,
    `DROP TRIGGER IF EXISTS documents_search_trigram_ai`,
    `DROP TRIGGER IF EXISTS documents_search_trigram_ad`,
    `DROP TRIGGER IF EXISTS documents_search_trigram_au`,
  ].map((sql) => ({ sql, binds: [] }));
}

export function bulkTriggerRestoreStatements(): SqlStatement[] {
  return [
    // 0013's trigram sync triggers (same drop/restore/rebuild cycle as the
    // FTS5 ones above).
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_fts_ai AFTER INSERT ON documents_search BEGIN
  INSERT INTO documents_search_fts(rowid, docid, title, abstract)
  VALUES (new.rowid, new.docid, new.title, new.abstract);
END`,
      binds: [],
    },
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_fts_ad AFTER DELETE ON documents_search BEGIN
  INSERT INTO documents_search_fts(documents_search_fts, rowid, docid, title, abstract)
  VALUES ('delete', old.rowid, old.docid, old.title, old.abstract);
END`,
      binds: [],
    },
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_fts_au AFTER UPDATE OF docid, title, abstract ON documents_search BEGIN
  INSERT INTO documents_search_fts(documents_search_fts, rowid, docid, title, abstract)
  VALUES ('delete', old.rowid, old.docid, old.title, old.abstract);
  INSERT INTO documents_search_fts(rowid, docid, title, abstract)
  VALUES (new.rowid, new.docid, new.title, new.abstract);
END`,
      binds: [],
    },
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_trigram_ai AFTER INSERT ON documents_search BEGIN
  INSERT INTO documents_search_trigram(rowid, docid, title, norm)
  VALUES (new.rowid, new.docid, new.title, new.norm);
END`,
      binds: [],
    },
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_trigram_ad AFTER DELETE ON documents_search BEGIN
  INSERT INTO documents_search_trigram(documents_search_trigram, rowid, docid, title, norm)
  VALUES ('delete', old.rowid, old.docid, old.title, old.norm);
END`,
      binds: [],
    },
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_trigram_au AFTER UPDATE OF docid, title, norm ON documents_search BEGIN
  INSERT INTO documents_search_trigram(documents_search_trigram, rowid, docid, title, norm)
  VALUES ('delete', old.rowid, old.docid, old.title, old.norm);
  INSERT INTO documents_search_trigram(rowid, docid, title, norm)
  VALUES (new.rowid, new.docid, new.title, new.norm);
END`,
      binds: [],
    },
  ];
}
