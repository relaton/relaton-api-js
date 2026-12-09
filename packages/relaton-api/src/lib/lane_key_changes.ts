import type { LaneKeys } from "@pubid/pubid/dist/lane-keys.js";
import type { LaneKeysFor } from "../pubid/stored_lane_keys.ts";

export const LANE_KEY_COLUMNS = ["norm", "undated_norm", "allparts_norm"] as const;
export type LaneKeyColumn = (typeof LANE_KEY_COLUMNS)[number];

export type StoredLaneKeys = Record<LaneKeyColumn, string | null>;

export interface FlavorChanges extends Record<LaneKeyColumn, number> {
  rows: number;
}

export interface LaneKeyChange {
  key: string;
  flavor: string;
  column: LaneKeyColumn;
  stored: string | null;
  derived: string;
}

/** The rows whose stored lane keys differ from the derived ones, by flavor and column. */
export interface LaneKeyTally {
  changed: Record<string, FlavorChanges>;
  samples: LaneKeyChange[];
}

export const MAX_SAMPLES = 5;

function samplesOf(tally: LaneKeyTally, flavor: string, column: LaneKeyColumn): number {
  return tally.samples.filter((sample) => sample.flavor === flavor && sample.column === column).length;
}

function columnsOf(keys: LaneKeys): Record<LaneKeyColumn, string> {
  return { norm: keys.dated, undated_norm: keys.undated, allparts_norm: keys.all_parts };
}

function emptyChanges(): FlavorChanges {
  return { rows: 0, norm: 0, undated_norm: 0, allparts_norm: 0 };
}

export function emptyTally(): LaneKeyTally {
  return { changed: {}, samples: [] };
}

/** Adds one row to the tally. A row with no stored keys counts as changed in every column. */
export function tallyRow(
  tally: LaneKeyTally,
  key: string,
  flavor: string,
  stored: StoredLaneKeys | null,
  derived: LaneKeys,
  maxSamples = MAX_SAMPLES,
): void {
  const next = columnsOf(derived);
  const columns = LANE_KEY_COLUMNS.filter((column) => stored?.[column] !== next[column]);
  if (!columns.length) return;
  const counts = (tally.changed[flavor] ??= emptyChanges());
  counts.rows += 1;
  for (const column of columns) {
    counts[column] += 1;
    if (samplesOf(tally, flavor, column) < maxSamples) {
      tally.samples.push({ key, flavor, column, stored: stored?.[column] ?? null, derived: next[column] });
    }
  }
}

/** A documents_search row as stored: its lane keys and the docid they came from. */
export interface StoredSearchRow extends StoredLaneKeys {
  key: string;
  flavor: string;
  docid: string | null;
}

/** Reads the stored rows after `cursor`, in key order. */
export type StoredRowPage = (cursor: string, limit: number) => Promise<StoredSearchRow[]>;

/** Walks every stored row and tallies the lane keys that the writer would change. */
export async function tallyStoredRows(
  readPage: StoredRowPage,
  laneKeysFor: LaneKeysFor,
  pageSize: number,
): Promise<LaneKeyTally & { scanned: number }> {
  const tally = emptyTally();
  let scanned = 0;
  let cursor = "";
  for (;;) {
    const rows = await readPage(cursor, pageSize);
    if (!rows.length) return { scanned, ...tally };
    for (const row of rows) {
      tallyRow(tally, row.key, row.flavor, row, await laneKeysFor(row.docid ?? row.key, row.flavor));
    }
    scanned += rows.length;
    cursor = rows.at(-1)!.key;
  }
}

