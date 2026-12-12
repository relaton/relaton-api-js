import type { LaneKeySource } from "@pubid/pubid/dist/lane-keys.js";
import { laneKeysWriter, type LaneKeysFor, type LaneKeysMode } from "./stored_lane_keys.ts";

interface NodeGrammar {
  parse(input: string): LaneKeySource | null | undefined;
}

type GrammarImplementation = (flavor: string) => NodeGrammar | undefined;

let grammarImplementation: Promise<GrammarImplementation> | null = null;
const grammars = new Map<string, NodeGrammar | null>();

function loadGrammarImplementation(): Promise<GrammarImplementation> {
  grammarImplementation ??= import("@pubid/pubid/dist/flavors/index.js")
    .then((mod) => (mod as unknown as { grammarImplementation: GrammarImplementation }).grammarImplementation);
  return grammarImplementation;
}

async function grammarOf(pubidFlavor: string): Promise<NodeGrammar | null> {
  if (!grammars.has(pubidFlavor)) {
    grammars.set(pubidFlavor, (await loadGrammarImplementation())(pubidFlavor) ?? null);
  }
  return grammars.get(pubidFlavor) ?? null;
}

async function parseWithNodeGrammar(docid: string, pubidFlavor: string): Promise<LaneKeySource | null> {
  const grammar = await grammarOf(pubidFlavor);
  if (!grammar) return null;
  try {
    const parsed = grammar.parse(docid);
    return parsed && typeof parsed.toHash === "function" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The lane keys that the node write path (the CLI bulk dump) stores, parsed by
 * the node grammars of `@pubid/pubid`. Never import this module in the worker:
 * the node grammars read the filesystem.
 */
export function nodeLaneKeys(mode: LaneKeysMode): LaneKeysFor {
  return laneKeysWriter(mode, parseWithNodeGrammar);
}
