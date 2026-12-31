import type { SqlStatement } from "./ingest_sql.ts";

// Trigger bodies mirror migration 0027 (the FTS index with other_titles) and
// migration 0013 (the trigram index); keep them in sync.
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
    // 0027's FTS sync triggers: the index carries other_titles beside docid,
    // title and abstract.
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_fts_ai AFTER INSERT ON documents_search BEGIN
  INSERT INTO documents_search_fts(rowid, docid, title, abstract, other_titles)
  VALUES (new.rowid, new.docid, new.title, new.abstract, new.other_titles);
END`,
      binds: [],
    },
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_fts_ad AFTER DELETE ON documents_search BEGIN
  INSERT INTO documents_search_fts(documents_search_fts, rowid, docid, title, abstract, other_titles)
  VALUES ('delete', old.rowid, old.docid, old.title, old.abstract, old.other_titles);
END`,
      binds: [],
    },
    {
      sql: `CREATE TRIGGER IF NOT EXISTS documents_search_fts_au AFTER UPDATE OF docid, title, abstract, other_titles ON documents_search BEGIN
  INSERT INTO documents_search_fts(documents_search_fts, rowid, docid, title, abstract, other_titles)
  VALUES ('delete', old.rowid, old.docid, old.title, old.abstract, old.other_titles);
  INSERT INTO documents_search_fts(rowid, docid, title, abstract, other_titles)
  VALUES (new.rowid, new.docid, new.title, new.abstract, new.other_titles);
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
