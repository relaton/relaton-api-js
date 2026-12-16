// The storage v2 ingest write path, as plain SQL statements.
//
// One builder, two consumers (relaton-api-js#137's bulk-import track): the
// worker route executes these through D1 batched prepared statements, and
// the CLI's `--dump-sql` mode renders the binds as SQLite literals into a
// file for `wrangler d1 execute --remote --file`. Because both render from THIS module, the
// bulk path cannot drift from the API path - there is one write shape.
//
// The batching mirrors the worker's: one multi-row upsert per ~90 binds,
// one delete per ~90 keys - statements stay far under D1's per-query CPU
// and bind caps regardless of chunk size.
import type { LaneKeysFor } from "../pubid/stored_lane_keys.ts";
import {
  primaryDocidOf,
  projectClassifications,
  projectContributors,
  projectDates,
  projectIdentifiers,
  projectRelations,
  projectTitles,
  SEARCH_ROW_COLUMNS,
  searchRowOf,
  searchRowValues,
} from "./storage2.ts";
import { isSecondaryRealization, PRIMARY_REALIZATION_DATA } from "./realizations.ts";

export interface IngestRow {
  key: string;
  file: string;
  data: Record<string, unknown>;
  keys: string[];
}

export interface IngestChunkLike {
  flavor: string;
  repo: string;
  final?: boolean;
  lastModified?: string | null;
  relatonVersion?: string;
  rows: IngestRow[];
  blobs: Record<string, string>;
  aliasKeys?: { key: string; document: string }[];
}

export interface SqlStatement {
  sql: string;
  binds: unknown[];
}

const BIND_CAP = 90;
// D1 rejects any single SQL statement longer than 100KB ("Statement too
// long" — the documented large-import failure). The bind cap alone lets
// a group of documents with large JSON blow through it, so groups flush
// by estimated rendered bytes too. 48KB rather than a 90KB ceiling: the
// 2026-11-12 etsi leg lost the tail of its last file to wrangler's
// sql.ingest ("Warning: leftover buffer" — the import stalled on a
// ~60KB multi-row documents_search INSERT and silently dropped the
// statements after it), and smaller statements keep the splitter away
// from that edge. A single row over the cap cannot be split further;
// the chunk-level failure path handles it.
const STMT_BYTE_CAP = 48_000;

function tupleBytes(t: unknown[]): number {
  let n = 2;
  for (const v of t) n += typeof v === "string" ? v.length + 2 : String(v ?? "NULL").length;
  return n;
}

function groupTuples(tuples: unknown[][], maxRows: number): unknown[][][] {
  const groups: unknown[][][] = [];
  let group: unknown[][] = [];
  let bytes = 0;
  for (const t of tuples) {
    const b = tupleBytes(t);
    if (group.length && (group.length >= maxRows || bytes + b > STMT_BYTE_CAP)) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(t);
    bytes += b;
  }
  if (group.length) groups.push(group);
  return groups;
}

// Embedding freshness (issue #179): a documents_search upsert that changes
// the embedded text (recordText = docid + title + abstract) clears the
// re-embed cursor, so the next embed-search walk refreshes the vector.
// SET expressions read the pre-update row, so the comparison sees the old
// values. Shared by the ingest upsert and /admin/build-search.
export const EMBED_FRESHNESS_SET = `embedded_at = CASE WHEN documents_search.docid IS excluded.docid
        AND documents_search.title IS excluded.title
        AND documents_search.abstract IS excluded.abstract
      THEN documents_search.embedded_at ELSE NULL END`;

function multiRowUpsert(
  table: string, columns: string[], pk: string, hold: string[], tuples: unknown[][], extraSet: string[] = [],
  isOwnerOnly = false,
): SqlStatement[] {
  if (!tuples.length) return [];
  const maxRows = Math.max(1, Math.floor(BIND_CAP / columns.length));
  const rowSql = `(${columns.map(() => "?").join(", ")})`;
  const updateSet = [
    ...columns.filter((col) => col !== pk && !hold.includes(col)).map((col) => `${col} = excluded.${col}`),
    ...extraSet,
  ].join(", ");
  return groupTuples(tuples, maxRows).map((group) => ({
    sql: `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${group.map(() => rowSql).join(", ")}
           ON CONFLICT (${pk}) DO UPDATE SET ${updateSet}${isOwnerOnly ? ` WHERE ${table}.flavor = excluded.flavor` : ""}`,
    binds: group.flat(),
  }));
}

function multiRowInsert(table: string, columns: string[], tuples: unknown[][]): SqlStatement[] {
  if (!tuples.length) return [];
  const maxRows = Math.max(1, Math.floor(BIND_CAP / columns.length));
  const rowSql = `(${columns.map(() => "?").join(", ")})`;
  return groupTuples(tuples, maxRows).map((group) => ({
    sql: `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${group.map(() => rowSql).join(", ")}`,
    binds: group.flat(),
  }));
}

function deleteByDocuments(table: string, keys: string[]): SqlStatement[] {
  const out: SqlStatement[] = [];
  for (let i = 0; i < keys.length; i += BIND_CAP) {
    const group = keys.slice(i, i + BIND_CAP);
    out.push({
      sql: `DELETE FROM ${table} WHERE document IN (${group.map((_, j) => `?${j + 1}`).join(", ")})`,
      binds: group,
    });
  }
  return out;
}

const DATES_COLUMNS = ["document", "type", "on_date"];

function datesTuples(rows: Pick<IngestRow, "key" | "data">[]): unknown[][] {
  return rows.flatMap((r) => projectDates(r.data).map((d) => [r.key, d.type, d.onDate]));
}

export function buildDatesStatements(rows: Pick<IngestRow, "key" | "data">[]): SqlStatement[] {
  return [
    ...deleteByDocuments("dates", rows.map((r) => r.key)),
    ...multiRowInsert("dates", DATES_COLUMNS, datesTuples(rows)),
  ];
}

function decrementLosingFlavorCounts(flavor: string, keys: string[]): SqlStatement[] {
  const out: SqlStatement[] = [];
  const groupSize = BIND_CAP - 1;
  for (let i = 0; i < keys.length; i += groupSize) {
    const group = keys.slice(i, i + groupSize);
    const list = group.map((_, j) => `?${j + 2}`).join(", ");
    out.push({
      sql: `UPDATE flavors_v2 SET doc_count = doc_count -
         (SELECT COUNT(*) FROM documents_v2 d
          WHERE d.flavor = flavors_v2.flavor AND d.key IN (${list})
            AND NOT EXISTS (SELECT 1 FROM document_realizations r WHERE r.flavor = d.flavor AND r.key = d.key))
       WHERE flavor <> ?1 AND flavor IN (SELECT flavor FROM documents_v2 WHERE key IN (${list}))`,
      binds: [flavor, ...group],
    });
  }
  return out;
}

function restoreLosingRealizationData(flavor: string, keys: string[]): SqlStatement[] {
  const out: SqlStatement[] = [];
  const groupSize = BIND_CAP - 1;
  const owner = "d.key = document_realizations.key AND d.flavor = document_realizations.flavor";
  for (let i = 0; i < keys.length; i += groupSize) {
    const group = keys.slice(i, i + groupSize);
    const list = group.map((_, j) => `?${j + 2}`).join(", ");
    out.push({
      sql: `UPDATE document_realizations
       SET data = (SELECT d.data FROM documents_v2 AS d WHERE ${owner})
       WHERE data = '${PRIMARY_REALIZATION_DATA}' AND flavor <> ?1 AND key IN (${list})
         AND EXISTS (SELECT 1 FROM documents_v2 AS d WHERE ${owner})`,
      binds: [flavor, ...group],
    });
  }
  return out;
}

function multiRowInsertIgnore(table: string, columns: string[], tuples: unknown[][]): SqlStatement[] {
  if (!tuples.length) return [];
  const maxRows = Math.max(1, Math.floor(BIND_CAP / columns.length));
  const rowSql = `(${columns.map(() => "?").join(", ")})`;
  return groupTuples(tuples, maxRows).map((group) => ({
    sql: `INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES ${group.map(() => rowSql).join(", ")}`,
    binds: group.flat(),
  }));
}

// The complete statement sequence for one ingest chunk: every row lands in
// document_realizations(key, flavor) losslessly (relaton-api-js#241), while
// documents_v2 / documents_search hold the Work's primary publisher realization
// per ISO 690:2021 clause 8.11.2.2. Secondary realizations (e.g. iec or bsi
// publishing an ISO/IEC standard) populate documents_v2 only if the Work is not
// yet present, union their lookup tokens and identifiers onto the Work, and
// never steal ownership or delete the primary publisher's projections.
export async function buildIngestStatements(
  chunk: IngestChunkLike,
  ingestedAt: string,
  laneKeysFor: LaneKeysFor,
): Promise<SqlStatement[]> {
  const flavor = chunk.flavor;
  const primaryRows = chunk.rows.filter((r) => !isSecondaryRealization(r.key, flavor));
  const secondaryRows = chunk.rows.filter((r) => isSecondaryRealization(r.key, flavor));
  const primaryKeys = primaryRows.map((r) => r.key);
  const stmts: SqlStatement[] = [...decrementLosingFlavorCounts(flavor, primaryKeys)];

  const primarySearchRows = await Promise.all(
    primaryRows.map((r) => searchRowOf(r.key, flavor, r.file, r.data, laneKeysFor)),
  );
  const secondarySearchRows = await Promise.all(
    secondaryRows.map((r) => searchRowOf(r.key, flavor, r.file, r.data, laneKeysFor)),
  );

  stmts.push(...restoreLosingRealizationData(flavor, primaryKeys));

  // 2. Primary-owned rows upsert documents_v2 & documents_search normally.
  if (primaryRows.length) {
    const columns = ["key", "flavor", "file", "data", "indexed_at"];
    const maxRows = Math.max(1, Math.floor(BIND_CAP / columns.length));
    const rowSql = `(${columns.map(() => "?").join(", ")})`;
    const tuples = primaryRows.map((r) => [r.key, r.file, JSON.stringify(r.data)]);
    for (const group of groupTuples(tuples, maxRows)) {
      stmts.push({
        sql: `INSERT INTO documents_v2 (key, flavor, file, data, indexed_at)
           VALUES ${group.map(() => rowSql).join(", ")}
           ON CONFLICT (key) DO UPDATE SET
             flavor = excluded.flavor, file = excluded.file, data = excluded.data,
             indexed_at = excluded.indexed_at`,
        binds: group.flatMap((t) => [t[0], flavor, t[1], t[2], ingestedAt]),
      });
    }

    stmts.push(...multiRowUpsert(
      "documents_search",
      [...SEARCH_ROW_COLUMNS],
      "key",
      ["embedded_at", "publisher", "number", "part"],
      primarySearchRows.map(searchRowValues),
      [EMBED_FRESHNESS_SET],
    ));
  }

  if (secondaryRows.length) {
    const columns = ["key", "flavor", "file", "data", "indexed_at"];
    const maxRows = Math.max(1, Math.floor(BIND_CAP / columns.length));
    const rowSql = `(${columns.map(() => "?").join(", ")})`;
    const tuples = secondaryRows.map((r) => [r.key, r.file, JSON.stringify(r.data)]);
    for (const group of groupTuples(tuples, maxRows)) {
      stmts.push({
        sql: `INSERT INTO documents_v2 (key, flavor, file, data, indexed_at)
           VALUES ${group.map(() => rowSql).join(", ")}
           ON CONFLICT (key) DO UPDATE SET
             file = excluded.file, data = excluded.data, indexed_at = excluded.indexed_at
           WHERE documents_v2.flavor = excluded.flavor`,
        binds: group.flatMap((t) => [t[0], flavor, t[1], t[2], ingestedAt]),
      });
    }

    stmts.push(...multiRowUpsert(
      "documents_search",
      [...SEARCH_ROW_COLUMNS],
      "key",
      ["embedded_at", "publisher", "number", "part"],
      secondarySearchRows.map(searchRowValues),
      [EMBED_FRESHNESS_SET],
      true,
    ));
  }

  // 3b. Every row (primary or secondary) is stored as a manifestation in
  //    document_realizations(key, flavor). A primary row stores the
  //    PRIMARY_REALIZATION_DATA marker: documents_v2 holds its data. This
  //    comes after the documents_v2 writes, so a chunk that stops between
  //    two statements never leaves a marker without its documents_v2 row.
  {
    const columns = ["key", "flavor", "file", "data", "docid", "indexed_at"];
    const maxRows = Math.max(1, Math.floor(BIND_CAP / columns.length));
    const rowSql = `(${columns.map(() => "?").join(", ")})`;
    const primaryKeySet = new Set(primaryKeys);
    const tuples = chunk.rows.map((r) => [
      r.key, flavor, r.file, primaryKeySet.has(r.key) ? PRIMARY_REALIZATION_DATA : JSON.stringify(r.data),
      primaryDocidOf(r.data) ?? r.key, ingestedAt,
    ]);
    for (const group of groupTuples(tuples, maxRows)) {
      stmts.push({
        sql: `INSERT INTO document_realizations (${columns.join(", ")})
           VALUES ${group.map(() => rowSql).join(", ")}
           ON CONFLICT (key, flavor) DO UPDATE SET
             file = excluded.file, data = excluded.data,
             docid = excluded.docid, indexed_at = excluded.indexed_at`,
        binds: group.flat(),
      });
    }
  }

  // 4. Lookup tokens: replace for primary rows; union (INSERT OR IGNORE) for
  //    secondary realizations and aliases so neither side drops the other's keys.
  if (primaryKeys.length) {
    stmts.push(...deleteByDocuments("doc_keys", primaryKeys));
  }
  stmts.push(...multiRowInsertIgnore(
    "doc_keys",
    ["key", "document"],
    chunk.rows
      .flatMap((r) => r.keys.map((k) => [k, r.key]))
      .concat((chunk.aliasKeys ?? []).map((a) => [a.key, a.document])),
  ));

  // 5. Projections for primary rows.
  if (primaryRows.length) {
    const projected: [string, string[], unknown[][]][] = [
      ["titles", ["document", "lang", "type", "text"],
        primaryRows.flatMap((r) => projectTitles(r.data).map((t) => [r.key, t.lang, t.type, t.text]))],
      ["identifiers", ["document", "raw", "type", "is_primary"],
        primaryRows.flatMap((r) => projectIdentifiers(r.data).map((i) => [r.key, i.raw, i.type, i.isPrimary]))],
      ["dates", DATES_COLUMNS, datesTuples(primaryRows)],
      ["contributors", ["document", "role", "name", "org_abbrev"],
        primaryRows.flatMap((r) => projectContributors(r.data).map((p) => [r.key, p.role, p.name, p.orgAbbrev]))],
      ["relations", ["document", "type", "target"],
        primaryRows.flatMap((r) => projectRelations(r.data).map((r2) => [r.key, r2.type, r2.target]))],
      ["classifications", ["document", "type", "value"],
        primaryRows.flatMap((r) => projectClassifications(r.data).map((cl) => [r.key, cl.type, cl.value]))],
    ];
    for (const [table, columns, tuples] of projected) {
      stmts.push(...deleteByDocuments(table, primaryKeys));
      stmts.push(...multiRowInsert(table, columns, tuples));
    }
  }

  // 6. For secondary realizations: if this flavor created the initial Work row
  //    in documents_v2 (primary has not ingested yet), populate its projections;
  //    if the primary publisher already owns documents_v2, leave primary's
  //    projections intact and union only distinct publisher-qualified identifiers
  //    (e.g. "ISO/IEC DIR 1 (IEC)").
  if (secondaryRows.length) {
    const secondaryKeys = secondaryRows.map((r) => r.key);
    const secondaryProjected: [string, string[], unknown[][]][] = [
      ["titles", ["document", "lang", "type", "text"],
        secondaryRows.flatMap((r) => projectTitles(r.data).map((t) => [r.key, t.lang, t.type, t.text]))],
      ["identifiers", ["document", "raw", "type", "is_primary"],
        secondaryRows.flatMap((r) => projectIdentifiers(r.data).map((i) => [r.key, i.raw, i.type, i.isPrimary]))],
      ["dates", DATES_COLUMNS, datesTuples(secondaryRows)],
      ["contributors", ["document", "role", "name", "org_abbrev"],
        secondaryRows.flatMap((r) => projectContributors(r.data).map((p) => [r.key, p.role, p.name, p.orgAbbrev]))],
      ["relations", ["document", "type", "target"],
        secondaryRows.flatMap((r) => projectRelations(r.data).map((r2) => [r.key, r2.type, r2.target]))],
      ["classifications", ["document", "type", "value"],
        secondaryRows.flatMap((r) => projectClassifications(r.data).map((cl) => [r.key, cl.type, cl.value]))],
    ];
    for (const [table, columns, tuples] of secondaryProjected) {
      for (let i = 0; i < secondaryKeys.length; i += BIND_CAP - 1) {
        const group = secondaryKeys.slice(i, i + BIND_CAP - 1);
        const list = group.map((_, j) => `?${j + 2}`).join(", ");
        stmts.push({
          sql: `DELETE FROM ${table} WHERE document IN (SELECT key FROM documents_v2 WHERE flavor = ?1 AND key IN (${list}))`,
          binds: [flavor, ...group],
        });
      }
      for (const tuple of tuples) {
        const colList = columns.join(", ");
        const valList = columns.map((_, idx) => `?${idx + 1}`).join(", ");
        const flavorBind = columns.length + 1;
        if (table === "identifiers") {
          stmts.push({
            sql: `INSERT INTO identifiers (${colList})
               SELECT ${valList}
               WHERE EXISTS (SELECT 1 FROM documents_v2 WHERE key = ?1 AND flavor = ?${flavorBind})
                  OR NOT EXISTS (SELECT 1 FROM identifiers WHERE document = ?1 AND raw = ?2)`,
            binds: [...tuple, flavor],
          });
        } else {
          stmts.push({
            sql: `INSERT INTO ${table} (${colList})
               SELECT ${valList}
               WHERE EXISTS (SELECT 1 FROM documents_v2 WHERE key = ?1 AND flavor = ?${flavorBind})`,
            binds: [...tuple, flavor],
          });
        }
      }
    }
  }

  if (chunk.final) {
    stmts.push({
      sql: `INSERT INTO flavors_v2 (flavor, repo, last_modified, indexed_at, doc_count)
         VALUES (?1, ?2, ?3, ?4,
           (SELECT COUNT(*) FROM (
             SELECT key FROM documents_v2 WHERE flavor = ?1
             UNION
             SELECT key FROM document_realizations WHERE flavor = ?1
           )))
         ON CONFLICT (flavor) DO UPDATE SET
           repo = excluded.repo, last_modified = excluded.last_modified,
           indexed_at = excluded.indexed_at, doc_count = excluded.doc_count`,
      binds: [flavor, chunk.repo, chunk.lastModified ?? null, ingestedAt],
    });
    if (chunk.relatonVersion) {
      stmts.push({
        sql: `INSERT INTO meta (key, value) VALUES ('relaton_version', ?1)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        binds: [chunk.relatonVersion],
      });
    }
  }

  return stmts;
}

// Bulk-import FTS bypass: every documents_search upsert fires the FTS5
// sync triggers (migration 0009), and the delete+insert pair grows with
// the index - by the tail of a corpus-class import the batches stall past
// the import API's patience and wrangler silently drops the rest of the
// file ("Warning: leftover buffer", 2026-11-12 etsi legs, twice,
// deterministically at the same statement). The bulk path drops the
// triggers before the data files, restores them with the reconciler, and
// rebuilds the external-content index wholesale from the content table.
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
    // External-content FTS5: the index is rebuilt wholesale from the
    // content table (documents_search), which the data files just landed.
    {
      sql: `INSERT INTO documents_search_fts(documents_search_fts) VALUES('rebuild')`,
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

// The whole-table rebuilds, each its OWN import: a rebuild approaches the
// per-import CPU budget alone, so it must never share a file with anything
// (the 2026-11-15 iho leg stacked 80 rounds + both rebuilds in one file -
// the cumulative CPU bust corrupted the trigram table mid-rebuild;
// standalone, each rebuild fits). One file per rebuild.
export function bulkIndexRebuildStatements(): SqlStatement[] {
  return [
    {
      sql: `INSERT INTO documents_search_fts(documents_search_fts) VALUES('rebuild')`,
      binds: [],
    },
    {
      sql: `INSERT INTO documents_search_trigram(documents_search_trigram) VALUES('rebuild')`,
      binds: [],
    },
  ];
}

// The ghost cleanup for a full wave: everything the flavor's walk never
// re-stamped since `before`, plus the flavor's row tally. The deletes run
// in bounded rounds (500 keys per statement) because a flavor-wide DELETE
// with FK cascades is too heavy for the D1 import endpoint — the gateway
// kills it at ~60s with "Upstream service unavailable [code: 7009]".
// The stale predicate must stay OR-FREE: `indexed_at IS NULL OR < ?`
// defeats the (flavor, indexed_at) index range and leaves each round
// scanning every row of the flavor — 80 rounds blew the D1 CPU cap
// (2026-11-12 iso legs). NULLs don't exist in practice (ingest always
// stamps), so they get one bounded cleanup pair instead of the OR.
// Extra rounds are no-ops once the stale set is exhausted.
export function buildReconcileStatements(flavor: string, before: string): SqlStatement[] {
  const stale = `flavor = ?1 AND indexed_at < ?2`;
  const nulls = `flavor = ?1 AND indexed_at IS NULL`;
  const ROUNDS = 40;
  const BATCH = 500;
  const stmts: SqlStatement[] = [
    {
      sql: `DELETE FROM doc_keys WHERE document IN (SELECT key FROM documents_v2 WHERE ${nulls} LIMIT ${BATCH})`,
      binds: [flavor],
    },
    {
      sql: `DELETE FROM documents_v2 WHERE key IN (SELECT key FROM documents_v2 WHERE ${nulls} LIMIT ${BATCH})`,
      binds: [flavor],
    },
  ];
  for (let r = 0; r < ROUNDS; r++) {
    stmts.push({
      sql: `DELETE FROM doc_keys WHERE document IN (SELECT key FROM documents_v2 WHERE ${stale} LIMIT ${BATCH})`,
      binds: [flavor, before],
    });
  }
  for (let r = 0; r < ROUNDS; r++) {
    stmts.push({
      sql: `DELETE FROM documents_v2 WHERE key IN (SELECT key FROM documents_v2 WHERE ${stale} LIMIT ${BATCH})`,
      binds: [flavor, before],
    });
  }
  for (let r = 0; r < ROUNDS; r++) {
    stmts.push({
      sql: `DELETE FROM document_realizations WHERE rowid IN (SELECT rowid FROM document_realizations WHERE ${stale} LIMIT ${BATCH})`,
      binds: [flavor, before],
    });
  }
  stmts.push({
    sql: `UPDATE flavors_v2 SET doc_count = (
         SELECT COUNT(*) FROM (
           SELECT key FROM documents_v2 WHERE flavor = ?1
           UNION
           SELECT key FROM document_realizations WHERE flavor = ?1
         ))
       WHERE flavor = ?1`,
    binds: [flavor],
  });
  return stmts;
}
