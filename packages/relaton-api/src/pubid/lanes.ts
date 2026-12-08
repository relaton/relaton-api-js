import { laneKeysFrom, laneKeysOf, type LaneKeys } from "@pubid/pubid/dist/lane-keys.js";
import { parseId, type ParseResult } from "./engine.ts";
import { deriveKeys, deriveLegacyKeys, type DerivedKeys } from "./keys.ts";

export interface LaneProbe {
  dated: string[];
  undated: string[];
  allParts: string[];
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

function laneKeysOfDerived(keys: DerivedKeys): LaneKeys {
  return { dated: keys.norm, undated: keys.undated, all_parts: keys.allparts };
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
