import { laneKeysFrom, laneKeysOf, type LaneKeys } from "@pubid/pubid/dist/lane-keys.js";
import { parseId, type ParseResult } from "./engine.ts";
import { deriveKeys, deriveLegacyKeys } from "./keys.ts";
import { supplementKeyOf } from "../lib/supplement_match.ts";
import { laneKeysOfDerived, laneKeysWriter, type LaneKeysFor, type LaneKeysMode } from "./stored_lane_keys.ts";

export interface LaneProbe {
  dated: string[];
  undated: string[];
  allParts: string[];
  supplement?: string | null;
}

function pubidLaneKeys(input: string, parsed: ParseResult): LaneKeys[] {
  const typed = laneKeysFrom(input, {});
  if (!parsed.ok) return [typed];
  try {
    return [laneKeysOf(parsed.id), typed];
  } catch {
    return [typed];
  }
}

function derivedLaneKeys(input: string): LaneKeys[] {
  return [laneKeysOfDerived(deriveKeys(input)), laneKeysOfDerived(deriveLegacyKeys(input))];
}

function distinct(keys: string[]): string[] {
  return [...new Set(keys.filter((key) => key !== ""))];
}

export function lanesFromParse(input: string, parsed: ParseResult, extra: Partial<LaneProbe> = {}): LaneProbe {
  const trimmed = input.trim();
  if (!trimmed) return { dated: [], undated: [], allParts: [] };
  const all = [...pubidLaneKeys(trimmed, parsed), ...derivedLaneKeys(trimmed)];
  return {
    dated: distinct([...all.map((keys) => keys.dated), ...(extra.dated ?? [])]),
    undated: distinct([...all.map((keys) => keys.undated), ...(extra.undated ?? [])]),
    allParts: distinct([...all.map((keys) => keys.all_parts), ...(extra.allParts ?? [])]),
    supplement: supplementKeyOf(parsed),
  };
}

export async function lanesFor(input: string, flavorHint?: string | null): Promise<LaneProbe> {
  const trimmed = input.trim();
  if (!trimmed) return { dated: [], undated: [], allParts: [] };
  return lanesFromParse(trimmed, await parseId(trimmed, flavorHint));
}

export function placeholders(keys: string[], first = 1): string {
  return keys.map((_, i) => `?${first + i}`).join(", ");
}

async function parseWithEngine(docid: string, pubidFlavor: string) {
  const parsed = await parseId(docid, pubidFlavor);
  return parsed.ok ? parsed.id : null;
}

/** The lane keys that the worker write paths store, parsed by the workerd engine. */
export function workerLaneKeys(mode: LaneKeysMode): LaneKeysFor {
  return laneKeysWriter(mode, parseWithEngine);
}
