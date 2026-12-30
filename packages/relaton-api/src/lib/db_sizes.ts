export type RunQuery = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

export type ObjectKind = "table" | "index" | "fts";

export interface ObjectSize {
  name: string;
  kind: ObjectKind;
  table: string;
  bytes: number;
  rows?: number;
  source?: "dbstat" | "estimate";
}

export interface MeasureError {
  name: string;
  message: string;
}

export interface RawSizes {
  source: "dbstat" | "estimate" | "mixed";
  page_size: number | null;
  page_count: number | null;
  freelist_count: number | null;
  api_file_bytes?: number | null;
  objects: ObjectSize[];
  errors?: MeasureError[];
}

export interface SizeReport extends RawSizes {
  file_bytes: number | null;
  free_bytes: number | null;
  objects: Array<ObjectSize & { percent: number | null; gib: number }>;
  errors: MeasureError[];
}

export interface BackfillHeadroom {
  indexes_bytes: number;
  trigram_bytes: number;
  worst_case_bytes: number;
  limit_bytes: number;
  free_after_bytes: number | null;
  unmeasured: string[];
}

export const D1_MAX_DATABASE_BYTES = 10_000_000_000;

// The ingest size gate (relaton-api-js#356): a database at or above this size
// fails the `sizes` job / `scripts/d1_sizes.ts` run before D1's hard 10 GB
// wall (relaton-api-js#359) turns every write into code 7500. Leaves 1 GB
// for the ingests, indexes and search rebuilds in flight.
export const D1_SIZE_GATE_BYTES = 9_000_000_000;

export interface SizeGate {
  limit_bytes: number;
  file_bytes: number | null;
  over: boolean;
}

export function sizeGate(report: Pick<SizeReport, "file_bytes">, limitBytes = D1_SIZE_GATE_BYTES): SizeGate {
  const fileBytes = report.file_bytes;
  return { limit_bytes: limitBytes, file_bytes: fileBytes, over: fileBytes !== null && fileBytes >= limitBytes };
}

const LANE_KEY_INDEXES = ["idx_ds_norm_order", "idx_ds_undated", "idx_ds_allparts"];
const TRIGRAM_TABLE = "documents_search_trigram";
const FTS_SHADOW_SUFFIX = /^(.+)_(data|idx|docsize|config|content)$/;
const ROW_OVERHEAD_BYTES = 8;
const GIB = 1024 ** 3;

interface CatalogEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

interface MeasuredObject {
  name: string;
  kind: ObjectKind;
  table: string;
  isWithoutRowid: boolean;
}

const quoted = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const roundTo = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function sizeReport(raw: RawSizes): SizeReport {
  const pagesBytes = raw.page_size !== null && raw.page_count !== null ? raw.page_size * raw.page_count : null;
  const fileBytes = pagesBytes ?? raw.api_file_bytes ?? null;
  const freeBytes = raw.page_size !== null && raw.freelist_count !== null ? raw.page_size * raw.freelist_count : null;
  const objects = [...raw.objects]
    .sort((a, b) => b.bytes - a.bytes)
    .map((o) => ({
      ...o,
      percent: fileBytes ? roundTo((o.bytes / fileBytes) * 100, 2) : null,
      gib: roundTo(o.bytes / GIB, 3),
    }));
  return { ...raw, file_bytes: fileBytes, free_bytes: freeBytes, objects, errors: raw.errors ?? [] };
}

export function backfillHeadroom(report: SizeReport, limitBytes = D1_MAX_DATABASE_BYTES): BackfillHeadroom {
  const sumOf = (objects: ObjectSize[]) => objects.reduce((total, o) => total + o.bytes, 0);
  const indexesBytes = sumOf(report.objects.filter((o) => LANE_KEY_INDEXES.includes(o.name)));
  const trigramBytes = sumOf(report.objects.filter((o) => o.kind === "fts" && o.table === TRIGRAM_TABLE));
  const worstCase = indexesBytes + trigramBytes;
  const freeAfter = report.file_bytes === null ? null : limitBytes - report.file_bytes + (report.free_bytes ?? 0) - worstCase;
  return {
    indexes_bytes: indexesBytes,
    trigram_bytes: trigramBytes,
    worst_case_bytes: worstCase,
    limit_bytes: limitBytes,
    free_after_bytes: freeAfter,
    unmeasured: [...LANE_KEY_INDEXES, `${TRIGRAM_TABLE}_data`, `${TRIGRAM_TABLE}_idx`].filter(
      (name) => !report.objects.some((o) => o.name === name),
    ),
  };
}

async function pragmaNumber(query: RunQuery, pragma: string): Promise<number | null> {
  for (const sql of [`PRAGMA ${pragma}`, `SELECT * FROM pragma_${pragma}()`]) {
    try {
      const [row] = await query(sql);
      const value = row ? Object.values(row)[0] : undefined;
      if (value !== undefined && value !== null) return Number(value);
    } catch {
      continue;
    }
  }
  return null;
}

async function catalogObjects(query: RunQuery): Promise<MeasuredObject[]> {
  const entries = (await query(
    `SELECT type, name, tbl_name, sql FROM sqlite_master
     WHERE type IN ('table', 'index')
       AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
       AND name NOT IN ('sqlite_sequence', 'sqlite_stat1', 'sqlite_stat4')
     ORDER BY name`,
  )) as unknown as CatalogEntry[];
  const virtualTables = new Set(
    entries.filter((e) => e.type === "table" && /^CREATE VIRTUAL/i.test(e.sql ?? "")).map((e) => e.name),
  );
  const objects: MeasuredObject[] = [];
  for (const entry of entries) {
    if (virtualTables.has(entry.name)) continue;
    const isWithoutRowid = /WITHOUT\s+ROWID/i.test(entry.sql ?? "");
    if (entry.type === "index") {
      objects.push({ name: entry.name, kind: "index", table: entry.tbl_name, isWithoutRowid: false });
      continue;
    }
    const ftsOwner = FTS_SHADOW_SUFFIX.exec(entry.name)?.[1];
    const isFtsShadow = ftsOwner !== undefined && virtualTables.has(ftsOwner);
    objects.push({
      name: entry.name,
      kind: isFtsShadow ? "fts" : "table",
      table: isFtsShadow ? ftsOwner : entry.name,
      isWithoutRowid,
    });
  }
  return objects;
}

interface ColumnTotals {
  rows: number;
  lengths: Map<string, number>;
}

function totalsSelect(columns: string[]): string {
  return ["COUNT(*) AS n", ...columns.map((c, i) => `SUM(LENGTH(CAST(${quoted(c)} AS BLOB))) AS c${i}`)].join(", ");
}

function addTotals(totals: ColumnTotals, columns: string[], row: Record<string, unknown> | undefined) {
  totals.rows += Number(row?.n ?? 0);
  columns.forEach((c, i) => totals.lengths.set(c, (totals.lengths.get(c) ?? 0) + Number(row?.[`c${i}`] ?? 0)));
}

async function columnTotals(query: RunQuery, table: MeasuredObject, chunkRows: number): Promise<ColumnTotals> {
  const columns = (await query(`SELECT name FROM pragma_table_info(${quoted(table.name)})`)).map((r) => String(r.name));
  const totals: ColumnTotals = { rows: 0, lengths: new Map() };
  const select = `SELECT ${totalsSelect(columns)} FROM ${quoted(table.name)}`;
  if (table.isWithoutRowid) {
    addTotals(totals, columns, (await query(select))[0]);
    return totals;
  }
  const columnList = ["rowid AS row_id", ...columns.map(quoted)].join(", ");
  for (let lastRowid: string | null = null; ; ) {
    const after = lastRowid === null ? "" : `WHERE rowid > ${lastRowid}`;
    const [page] = await query(
      `SELECT ${totalsSelect(columns)}, CAST(MAX(row_id) AS TEXT) AS last_rowid
       FROM (SELECT ${columnList} FROM ${quoted(table.name)} ${after} ORDER BY rowid LIMIT ${chunkRows})`,
    );
    if (!page || Number(page.n ?? 0) === 0) return totals;
    addTotals(totals, columns, page);
    lastRowid = String(page.last_rowid);
  }
}

async function indexColumns(query: RunQuery, index: string): Promise<string[]> {
  const rows = await query(`SELECT name FROM pragma_index_info(${quoted(index)})`);
  return rows.map((r) => r.name).filter((name): name is string => typeof name === "string");
}

async function dbstatBytes(query: RunQuery, object: MeasuredObject): Promise<number> {
  const [row] = await query("SELECT SUM(pgsize) AS bytes FROM dbstat WHERE name = ?1 AND aggregate = TRUE", [object.name]);
  return Number(row?.bytes ?? 0);
}

function estimatedBytes(object: MeasuredObject, totals: ColumnTotals, indexColumnNames: string[]): number {
  if (object.kind !== "index") {
    const contentBytes = [...totals.lengths.values()].reduce((a, b) => a + b, 0);
    return contentBytes + totals.rows * (ROW_OVERHEAD_BYTES + totals.lengths.size);
  }
  const keyBytes = indexColumnNames.reduce((total, c) => total + (totals.lengths.get(c) ?? 0), 0);
  return keyBytes + totals.rows * (ROW_OVERHEAD_BYTES + indexColumnNames.length + 1);
}

export async function measureDatabase(
  query: RunQuery,
  opts: { chunkRows?: number; fileBytes?: number | null } = {},
): Promise<SizeReport> {
  const chunkRows = opts.chunkRows ?? 5_000;
  const pages = {
    api_file_bytes: opts.fileBytes ?? null,
    page_size: await pragmaNumber(query, "page_size"),
    page_count: await pragmaNumber(query, "page_count"),
    freelist_count: await pragmaNumber(query, "freelist_count"),
  };
  const objects = await catalogObjects(query);
  const errors: MeasureError[] = [];
  const sizes: ObjectSize[] = [];
  const toEstimate: MeasuredObject[] = [];
  let isDbstatAvailable = true;
  for (const object of objects) {
    if (!isDbstatAvailable) {
      toEstimate.push(object);
      continue;
    }
    try {
      sizes.push({ name: object.name, kind: object.kind, table: object.table, bytes: await dbstatBytes(query, object), source: "dbstat" });
    } catch (error) {
      isDbstatAvailable = sizes.length > 0;
      errors.push({ name: isDbstatAvailable ? `dbstat ${object.name}` : "dbstat", message: messageOf(error) });
      toEstimate.push(object);
    }
  }
  const totalsByTable = new Map<string, Promise<ColumnTotals>>();
  const tableOf = (name: string) => objects.find((o) => o.name === name && o.kind !== "index");
  const totalsOf = (table: MeasuredObject) => {
    if (!totalsByTable.has(table.name)) totalsByTable.set(table.name, columnTotals(query, table, chunkRows));
    return totalsByTable.get(table.name)!;
  };
  for (const object of toEstimate) {
    const owner = object.kind === "index" ? tableOf(object.table) : object;
    try {
      if (!owner) throw new Error(`table ${object.table} is not in the catalog`);
      const totals = await totalsOf(owner);
      const columns = object.kind === "index" ? await indexColumns(query, object.name) : [];
      sizes.push({
        name: object.name,
        kind: object.kind,
        table: object.table,
        bytes: estimatedBytes(object, totals, columns),
        rows: totals.rows,
        source: "estimate",
      });
    } catch (error) {
      errors.push({ name: object.name, message: messageOf(error) });
    }
  }
  const sources = new Set(sizes.map((o) => o.source));
  const source = sources.size === 1 ? [...sources][0]! : sources.size === 0 ? "estimate" : "mixed";
  return sizeReport({ source, ...pages, objects: sizes, errors });
}
