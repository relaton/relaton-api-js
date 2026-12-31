import { bulkTriggerDropStatements, bulkTriggerRestoreStatements } from "./search_triggers.ts";

export type RunQuery = (sql: string) => Promise<Array<Record<string, unknown>>>;

export interface SearchHealth {
  search_rows: number;
  fts_rows: number;
  trigram_rows: number;
  triggers: number;
}

const SEARCH_INDEXES = [
  // other_titles is 565 MB of text (eu alone 544 MB; relaton-api-js#369): a
  // 1000-row window keeps one statement's FTS build inside D1's request
  // budget, where the trigram index (docid, title, norm only) takes the
  // caller's step.
  { table: "documents_search_fts", columns: "docid, title, abstract, other_titles", rows: "fts_rows", step: 1_000 },
  { table: "documents_search_trigram", columns: "docid, title, norm", rows: "trigram_rows", step: 0 },
] as const;

const TRIGGER_COUNT = bulkTriggerDropStatements().length;

const TRIGGER_NAMES = bulkTriggerDropStatements()
  .map((st) => `'${st.sql.replace(/^DROP TRIGGER IF EXISTS /, "")}'`)
  .join(", ");

export const SEARCH_HEALTH_SQL = `SELECT
  (SELECT COUNT(*) FROM documents_search) AS search_rows,
  (SELECT COUNT(*) FROM documents_search_fts_docsize) AS fts_rows,
  (SELECT COUNT(*) FROM documents_search_trigram_docsize) AS trigram_rows,
  (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name IN (${TRIGGER_NAMES})) AS triggers`;

/** Row counts of `documents_search`, of both external-content FTS5 indexes, and the number of sync triggers. */
export async function searchHealth(run: RunQuery): Promise<SearchHealth> {
  const [row] = await run(SEARCH_HEALTH_SQL);
  return {
    search_rows: Number(row?.search_rows ?? 0),
    fts_rows: Number(row?.fts_rows ?? 0),
    trigram_rows: Number(row?.trigram_rows ?? 0),
    triggers: Number(row?.triggers ?? 0),
  };
}

/** The differences that make search incomplete: an index that does not hold every row, or a missing sync trigger. */
export function searchHealthProblems(health: SearchHealth): string[] {
  const problems = indexProblems(health);
  if (health.triggers !== TRIGGER_COUNT) problems.push(`triggers ${health.triggers}/${TRIGGER_COUNT}`);
  return problems;
}

function indexProblems(health: SearchHealth): string[] {
  return SEARCH_INDEXES
    .filter((index) => health[index.rows] !== health.search_rows)
    .map((index) => `${index.table} ${health[index.rows]}/${health.search_rows}`);
}

export interface RebuildOptions {
  step?: number;
  attempts?: number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function indexedUpTo(run: RunQuery, table: string): Promise<number> {
  const [row] = await run(`SELECT COALESCE(MAX(id), 0) AS n FROM ${table}_docsize`);
  return Number(row?.n ?? 0);
}

async function indexedRowCount(run: RunQuery, table: string): Promise<number> {
  const [row] = await run(`SELECT COUNT(*) AS n FROM ${table}_docsize`);
  return Number(row?.n ?? 0);
}

async function emptyIndex(
  run: RunQuery,
  table: string,
  attempts: number,
  wait: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<void> {
  let isUnknown = false;
  for (let failures = 0; ; ) {
    try {
      if (isUnknown) {
        if ((await indexedRowCount(run, table)) === 0) return;
        isUnknown = false;
      }
      await run(`INSERT INTO ${table}(${table}) VALUES('delete-all')`);
      return;
    } catch (err) {
      failures += 1;
      isUnknown = true;
      log(`${table}: delete-all failed (${String(err)}), checking whether the index is empty`);
      await wait(30_000);
      if (failures >= attempts) {
        if (await isEmptyAfterFailure(run, table)) return;
        throw new Error(`${table} delete-all failed ${attempts} times: ${String(err)}`);
      }
    }
  }
}

async function isEmptyAfterFailure(run: RunQuery, table: string): Promise<boolean> {
  try {
    return (await indexedRowCount(run, table)) === 0;
  } catch {
    return false;
  }
}

/**
 * Rebuild both search indexes from `documents_search` and restore the sync
 * triggers. A whole-table `rebuild` runs past the D1 request limit on a
 * corpus of a million rows (code 7009), so the indexes are emptied and then
 * filled in rowid ranges, one request each. A failed `delete-all` can still
 * finish on the server, so the retry first reads whether the index is empty. FTS5 accepts the same rowid
 * twice without an error, so after a failed request the fill reads how far
 * the index got before it tries the range again.
 */
export async function rebuildSearchIndexes(run: RunQuery, options: RebuildOptions = {}): Promise<SearchHealth> {
  const step = options.step ?? 20_000;
  const attempts = options.attempts ?? 5;
  const wait = options.wait ?? sleep;
  const log = options.log ?? (() => {});

  for (const st of bulkTriggerDropStatements()) await run(st.sql);
  for (const index of SEARCH_INDEXES) await emptyIndex(run, index.table, attempts, wait, log);
  const [top] = await run("SELECT COALESCE(MAX(rowid), 0) AS n FROM documents_search");
  const maxRowid = Number(top?.n ?? 0);

  for (const index of SEARCH_INDEXES) {
    const indexStep = index.step || step;
    let from = 1;
    let failures = 0;
    let isUnknown = false;
    while (from <= maxRowid) {
      const to = from + indexStep - 1;
      try {
        if (isUnknown) {
          const isStored = (await indexedUpTo(run, index.table)) >= from;
          isUnknown = false;
          if (isStored) {
            from = to + 1;
            failures = 0;
            continue;
          }
        }
        await run(
          `INSERT INTO ${index.table}(rowid, ${index.columns}) SELECT rowid, ${index.columns} FROM documents_search WHERE rowid BETWEEN ${from} AND ${to}`,
        );
        log(`${index.table}: rowid ${from}-${to} done`);
        from = to + 1;
        failures = 0;
      } catch (err) {
        failures += 1;
        isUnknown = true;
        if (failures >= attempts) {
          throw new Error(`${index.table} rowid ${from}-${to} failed ${attempts} times: ${String(err)}`);
        }
        log(`${index.table}: rowid ${from}-${to} failed (${String(err)}), checking what was stored`);
        await wait(30_000);
      }
    }
  }

  const filled = indexProblems(await searchHealth(run));
  if (filled.length) throw new Error(`search indexes incomplete after the fill: ${filled.join(", ")}`);

  for (const st of bulkTriggerRestoreStatements()) await run(st.sql);
  const health = await searchHealth(run);
  const problems = searchHealthProblems(health);
  if (problems.length) {
    for (const st of bulkTriggerDropStatements()) await run(st.sql);
    throw new Error(`search indexes changed during the rebuild: ${problems.join(", ")}`);
  }
  return health;
}
