// Deep imports only: the package root and the flavor barrels drag node:fs
// (the corpus loader, the node parg runtime).
//
// This module never parses an identifier itself: it only routes the
// input to the flavor grammars and reads the model the grammar returns.
import { amcaGrammarImplementation } from "@pubid/pubid/dist/flavors/amca/index.js";
import { isbnGrammarImplementation } from "@pubid/pubid/dist/flavors/isbn/index.js";
import { unGrammarImplementation } from "@pubid/pubid/dist/flavors/un/index.js";
import { bipmWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/bipm/worker.js";
import { iecWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/iec/worker.js";
import { isoWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/iso/worker.js";
import { ituWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/itu/worker.js";
import { jisWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/jis/worker.js";
import { oimlWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/oiml/worker.js";
import { bsiWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/bsi/worker.js";
import { gostWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/gost/worker.js";
import { csaWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/csa/worker.js";
import { evsWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/evs/worker.js";
import { cenCenelecWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/cen_cenelec/worker.js";
import { ietfWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/ietf/worker.js";
import { jcgmWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/jcgm/worker.js";
import { ogcWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/ogc/worker.js";
import { w3cWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/w3c/worker.js";
import { oasisWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/oasis/worker.js";
import { tgppWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/tgpp/worker.js";
import { ecmaWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/ecma/worker.js";
import { ianaWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/iana/worker.js";
import { cieWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/cie/worker.js";
import { gbWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/gb/worker.js";
import { eascWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/easc/worker.js";
import { ialaWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/iala/worker.js";
import { ihoWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/iho/worker.js";
import { plateauWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/plateau/worker.js";
import { xsfWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/xsf/worker.js";
import { apiWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/api/worker.js";
import { ashraeWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/ashrae/worker.js";
import { asmeWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/asme/worker.js";
import { astmWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/astm/worker.js";
import { idfWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/idf/worker.js";
import { omgWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/omg/worker.js";
import { nistWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/nist/worker.js";
import { ieeeWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/ieee/worker.js";
import { etsiWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/etsi/worker.js";
import { ccsdsWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/ccsds/worker.js";
import { initWorkerEngine } from "@pubid/pubid/dist/parg/worker.js";
import { wrappedDocument } from "@pubid/pubid/dist/model/identifier.js";
import { laneCanonicalOf } from "@pubid/pubid/dist/lane-keys.js";
import { normKey } from "./keys.ts";
// The vendored parsanol wasm (node_modules/parsanol/vendor, MIT): the
// CompiledWasm rule compiles it at deploy; the module initializes the
// shared parg engine on first use.
import parsanolWasm from "./parsanol_bg.wasm";

// The slice of the pubid Identifier model this module reads. The .d.ts
// lags the runtime on render()/fromHash (same note as ingest/produce.ts).
export interface PubidId {
  toHash(): Record<string, unknown>;
  toHuman(): string;
  laneCanonical?(): string;
  publisher?: unknown;
  constructor: { fromHash?(h: Record<string, unknown>): PubidId | null };
}

interface GrammarImpl {
  parse(input: string): unknown;
}

// Deterministic try order, common flavors first - the tools/set_components.mjs
// order (the node-side walk that fills the component columns), so the
// worker and the backfill attribute an id to the same grammar.
const FACTORIES: [string, () => unknown][] = [
  ["iso", isoWorkerGrammarImplementation], ["iec", iecWorkerGrammarImplementation],
  ["bsi", () => bsiWorkerGrammarImplementation()],
  ["bipm", bipmWorkerGrammarImplementation], ["jis", jisWorkerGrammarImplementation],
  ["gost", () => gostWorkerGrammarImplementation()],
  ["un", unGrammarImplementation], ["amca", amcaGrammarImplementation],
  ["csa", () => csaWorkerGrammarImplementation()], ["evs", () => evsWorkerGrammarImplementation()],
  ["isbn", isbnGrammarImplementation],
  ["cen_cenelec", () => cenCenelecWorkerGrammarImplementation()],
  ["oiml", oimlWorkerGrammarImplementation],
];

type WasmWorkerFactory = (wasm: never) => Promise<unknown>;

// The parg-backed flavors: their engines come from the wasm runtime, so
// `engineFor` awaits the shared lazy init before the first parse.
const PARG_FACTORIES: [string, () => Promise<unknown>][] = [
  ...([
  ["ietf", ietfWorkerGrammarImplementation],
  ["itu", ituWorkerGrammarImplementation],
  ["jcgm", jcgmWorkerGrammarImplementation],
  ["ogc", ogcWorkerGrammarImplementation],
  ["w3c", w3cWorkerGrammarImplementation],
  ["oasis", oasisWorkerGrammarImplementation],
  ["tgpp", tgppWorkerGrammarImplementation],
  ["ecma", ecmaWorkerGrammarImplementation],
  ["iana", ianaWorkerGrammarImplementation],
  ["cie", cieWorkerGrammarImplementation],
  ["gb", gbWorkerGrammarImplementation],
  ["easc", eascWorkerGrammarImplementation],
  ["iala", ialaWorkerGrammarImplementation],
  ["iho", ihoWorkerGrammarImplementation],
  ["plateau", plateauWorkerGrammarImplementation],
  ["xsf", xsfWorkerGrammarImplementation],
  ["api", apiWorkerGrammarImplementation],
  ["ashrae", ashraeWorkerGrammarImplementation],
  ["asme", asmeWorkerGrammarImplementation],
  ["astm", astmWorkerGrammarImplementation],
  ["idf", idfWorkerGrammarImplementation],
  ["omg", omgWorkerGrammarImplementation],
  ["nist", nistWorkerGrammarImplementation],
  ["etsi", etsiWorkerGrammarImplementation],
  ["ccsds", ccsdsWorkerGrammarImplementation],
  ] as [string, WasmWorkerFactory][]).map(([flavor, make]): [string, () => Promise<unknown>] =>
    [flavor, () => make(parsanolWasm as unknown as never)]),
  ["ieee", () => ieeeWorkerGrammarImplementation({ wasm: parsanolWasm as unknown as never })],
];

const readyPargEngines = new Map<string, GrammarImpl>();
let pargEngines: Map<string, Promise<unknown>> | null = null;
function pargEngineFor(flavor: string): Promise<unknown> | null {
  if (!PARG_FACTORIES.some(([f]) => f === flavor)) return null;
  if (!pargEngines) pargEngines = new Map();
  let p = pargEngines.get(flavor);
  if (!p) {
    // One shared wasm init; the worker entries memoize per isolate after it.
    p = initWorkerEngine(parsanolWasm as unknown as never).then(async () => {
      const make = PARG_FACTORIES.find(([f]) => f === flavor)![1];
      const impl = (await make()) as GrammarImpl | undefined;
      if (impl) readyPargEngines.set(flavor, impl);
      return impl;
    });
    p.catch(() => pargEngines?.delete(flavor));
    pargEngines.set(flavor, p);
  }
  return p;
}

// The flavors /v3/resolve accepts as a `flavor` hint.
export const RESOLVE_FLAVORS: ReadonlySet<string> = new Set([
  ...FACTORIES.map(([f]) => f),
  ...PARG_FACTORIES.map(([f]) => f),
]);

let impls: Map<string, GrammarImpl> | null = null;
function engines(): Map<string, GrammarImpl> {
  // Built on first use: grammar construction is not free, and most
  // requests never reach a resolve.
  if (!impls) {
    impls = new Map();
    for (const [flavor, make] of FACTORIES) {
      const impl = make() as GrammarImpl | undefined;
      if (impl) impls.set(flavor, impl);
    }
  }
  return impls;
}

export type ParseReason = "no_grammar" | "engine_unavailable";
export type ParseResult =
  | { ok: true; flavor: string; id: PubidId }
  | { ok: false; reason: ParseReason };

function tryParse(impl: GrammarImpl, input: string): PubidId | null {
  try {
    const id = impl.parse(input) as PubidId | null | undefined;
    return id && typeof id.toHash === "function" ? id : null;
  } catch {
    // ParseFailed (or a model error): this grammar does not read the input.
    return null;
  }
}

function renderKeys(id: PubidId): string[] {
  try {
    return [...new Set([normKey(id.toHuman()), normKey(laneCanonicalOf(id))])];
  } catch {
    return [];
  }
}

// The input's leading letter run, as normKey spells it: "IEEE", "ISO",
// "RFC". Used only to check a grammar's OUTPUT against the input - the
// identifier itself is never read from it.
function leadingToken(key: string): string {
  return /^[A-Z]+/.exec(key)?.[0] ?? "";
}

type Accepted = { ok: true; flavor: string; id: PubidId };

function renderAgreement(input: string) {
  const inputKey = normKey(input);
  const lead = leadingToken(inputKey);
  let fallback: Accepted | null = null;
  return {
    accepted(flavor: string, impl: GrammarImpl): Accepted | null {
      const id = tryParse(impl, input);
      if (!id) return null;
      const keys = renderKeys(id);
      if (keys.includes(inputKey)) return { ok: true, flavor, id };
      if (!fallback && lead.length >= 2 && keys.some((key) => key.startsWith(lead))) {
        fallback = { ok: true, flavor, id };
      }
      return null;
    },
    result(): ParseResult {
      return fallback ?? { ok: false, reason: "no_grammar" };
    },
  };
}

// Parse with the flavor's grammar when a flavor is named (the caller's
// assertion, taken as is). Without a flavor, the try order runs, and a
// grammar's parse is accepted only when its own render agrees with the
// input: permissive grammars read foreign ids (ASHRAE reads
// `IEEE 802.11-2020`, IANA reads any single word), and a confident wrong
// parse is worse than a miss.
//   pass 1: the render normalizes back to the input;
//   pass 2: the render starts with the input's publisher spelling
//           (e.g. a `/Amd.1` input whose render is `/Amd 1`).
export function parseIdSync(input: string, flavor?: string | null): ParseResult {
  const all = engines();
  if (flavor) {
    const impl = all.get(flavor) ?? readyPargEngines.get(flavor);
    const id = impl ? tryParse(impl, input) : null;
    return id ? { ok: true, flavor, id } : { ok: false, reason: "no_grammar" };
  }
  const gate = renderAgreement(input);
  for (const [f, impl] of all) {
    const r = gate.accepted(f, impl);
    if (r) return r;
  }
  return gate.result();
}

const PARSE_ID_CACHE_MAX = 2000;
const parseIdCache = new Map<string, ParseResult>();

function cacheParseId(cacheKey: string, result: ParseResult): ParseResult {
  parseIdCache.set(cacheKey, result);
  if (parseIdCache.size > PARSE_ID_CACHE_MAX) {
    parseIdCache.delete(parseIdCache.keys().next().value!);
  }
  return result;
}

export async function parseId(input: string, flavor?: string | null): Promise<ParseResult> {
  const cacheKey = `${flavor ?? ""} ${input}`;
  if (parseIdCache.has(cacheKey)) {
    const hit = parseIdCache.get(cacheKey)!;
    parseIdCache.delete(cacheKey);
    parseIdCache.set(cacheKey, hit);
    return hit;
  }

  const all = engines();
  if (flavor) {
    const impl =
      readyPargEngines.get(flavor)
      ?? all.get(flavor)
      ?? ((await pargEngineFor(flavor)?.catch(() => undefined)) as GrammarImpl | undefined);
    const id = impl ? tryParse(impl, input) : null;
    return cacheParseId(cacheKey, id ? { ok: true, flavor, id } : { ok: false, reason: "no_grammar" });
  }
  const gate = renderAgreement(input);
  // The pure-TS grammars first (no wasm cost on the common ids); the parg
  // flavors run only when none of them claimed the input.
  for (const [f, impl] of all) {
    const r = gate.accepted(f, impl);
    if (r) return cacheParseId(cacheKey, r);
  }
  for (const [f] of PARG_FACTORIES) {
    const impl =
      readyPargEngines.get(f)
      ?? ((await pargEngineFor(f)?.catch(() => undefined)) as GrammarImpl | undefined);
    if (!impl) continue;
    const r = gate.accepted(f, impl);
    if (r) return cacheParseId(cacheKey, r);
  }
  return cacheParseId(cacheKey, gate.result());
}

// The document a supplement or a view record wraps, to the root: the
// amendment's base edition. The model's own wrapper link, not a parse.
export function rootDocument(id: PubidId): PubidId {
  let cur = id;
  for (let i = 0; i < 8; i++) {
    const inner = wrappedDocument(cur as never) as PubidId | undefined;
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

// The model's publisher attribute is a value object per flavor -
// IsoPublisher { publisher, copublisher }, Publisher { body }, or a
// plain string. Same normalization as tools/set_components.mjs, so the
// worker reads the columns that walk writes.
function publisherString(pub: unknown): string | null {
  if (pub == null) return null;
  if (typeof pub === "string") return pub;
  if (Array.isArray(pub)) return pub.map(publisherString).filter(Boolean).join("/") || null;
  if (typeof pub === "object") {
    const o = pub as { publisher?: unknown; copublisher?: unknown; body?: unknown };
    if (typeof o.publisher === "string" && Array.isArray(o.copublisher)) {
      return [o.publisher, ...o.copublisher.map(String)].join("/") || null;
    }
    if (typeof o.body === "string") return o.body;
    return null;
  }
  return String(pub);
}

export interface Components {
  publisher: string | null;
  number: string | null;
  part: string | null;
}

export function componentsOf(id: PubidId): Components {
  const hash = id.toHash();
  const part = hash.part != null
    ? String(hash.part)
    : Array.isArray(hash.parts) && hash.parts.length ? hash.parts.join(String(hash.separator ?? ".")) : null;
  return {
    publisher: publisherString(id.publisher ?? hash.publisher),
    number: hash.number != null ? String(hash.number) : null,
    part,
  };
}

// The model's human render with the edition year removed: the identity
// every edition of the document shares. Built through the model's own
// fromHash, never by string surgery.
export function undatedHuman(id: PubidId): string | null {
  const hash = id.toHash();
  if (hash.year == null) return id.toHuman();
  const { year: _year, ...rest } = hash;
  try {
    const undated = id.constructor.fromHash?.(rest);
    return undated && typeof undated.toHuman === "function" ? undated.toHuman() : null;
  } catch {
    return null;
  }
}
