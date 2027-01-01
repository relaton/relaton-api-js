// Deep imports only: the package root and the flavor barrels drag node:fs
// (the corpus loader, the node parg runtime).
//
// This module never parses an identifier itself: it only routes the
// input to the flavor grammars and reads the model the grammar returns.
import { amcaWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/amca/worker.js";
import { isbnWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/isbn/worker.js";
import { unWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/un/worker.js";
import { bipmWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/bipm/worker.js";
import { iecWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/iec/worker.js";
import { isoWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/iso/worker.js";
import { ituWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/itu/worker.js";
import { jisWorkerGrammarImplementation } from "@pubid/pubid/dist/flavors/jis/worker.js";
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
import { workerForeignResolver } from "@pubid/pubid/dist/flavors/worker-registry.js";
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
  toUrn?(): string;
  laneCanonical?(): string;
  publisher?: unknown;
  constructor: { fromHash?(h: Record<string, unknown>): PubidId | null };
}

interface GrammarImpl {
  parse(input: string): unknown;
  parseUrn?(input: string): unknown;
}

const wasm = parsanolWasm as unknown as never;

type ForeignResolver = (flavor: string) => GrammarImpl | undefined;
let foreignResolver: Promise<ForeignResolver> | null = null;

function adoptRegistryEngines(resolve: ForeignResolver): void {
  for (const [f] of ENGINE_FACTORIES) {
    const impl = readyEngines.has(f) ? undefined : resolve(f);
    if (impl) readyEngines.set(f, impl);
  }
}

function registryEngine(flavor: string): () => Promise<unknown> {
  return async () => {
    if (!foreignResolver) {
      foreignResolver = (workerForeignResolver(wasm) as Promise<ForeignResolver>).then((resolve) => {
        adoptRegistryEngines(resolve);
        return resolve;
      });
      foreignResolver.catch(() => { foreignResolver = null; });
    }
    return (await foreignResolver)(flavor);
  };
}

function wasmEngine(make: (wasmInput: never) => Promise<unknown>): () => Promise<unknown> {
  return () => make(wasm);
}

// Deterministic try order, common flavors first.
const ENGINE_FACTORIES: [string, () => Promise<unknown>][] = [
  ["iso", wasmEngine(isoWorkerGrammarImplementation)],
  ["iec", wasmEngine(iecWorkerGrammarImplementation)],
  ["aami", registryEngine("aami")],
  ["bsi", registryEngine("bsi")],
  ["bipm", wasmEngine(bipmWorkerGrammarImplementation)],
  ["jis", wasmEngine(jisWorkerGrammarImplementation)],
  ["gost", registryEngine("gost")],
  ["un", wasmEngine(unWorkerGrammarImplementation)],
  ["amca", wasmEngine(amcaWorkerGrammarImplementation)],
  ["csa", registryEngine("csa")],
  ["evs", registryEngine("evs")],
  ["isbn", wasmEngine(isbnWorkerGrammarImplementation)],
  ["cen_cenelec", registryEngine("cen_cenelec")],
  ["oiml", registryEngine("oiml")],
  ["ietf", wasmEngine(ietfWorkerGrammarImplementation)],
  ["itu", wasmEngine(ituWorkerGrammarImplementation)],
  ["jcgm", wasmEngine(jcgmWorkerGrammarImplementation)],
  ["ogc", wasmEngine(ogcWorkerGrammarImplementation)],
  ["w3c", wasmEngine(w3cWorkerGrammarImplementation)],
  ["oasis", wasmEngine(oasisWorkerGrammarImplementation)],
  ["tgpp", wasmEngine(tgppWorkerGrammarImplementation)],
  ["ecma", wasmEngine(ecmaWorkerGrammarImplementation)],
  ["iana", wasmEngine(ianaWorkerGrammarImplementation)],
  ["cie", wasmEngine(cieWorkerGrammarImplementation)],
  ["calconnect", registryEngine("calconnect")],
  ["gb", wasmEngine(gbWorkerGrammarImplementation)],
  ["easc", wasmEngine(eascWorkerGrammarImplementation)],
  ["iala", wasmEngine(ialaWorkerGrammarImplementation)],
  ["iho", wasmEngine(ihoWorkerGrammarImplementation)],
  ["plateau", wasmEngine(plateauWorkerGrammarImplementation)],
  ["xsf", wasmEngine(xsfWorkerGrammarImplementation)],
  ["api", wasmEngine(apiWorkerGrammarImplementation)],
  ["ashrae", wasmEngine(ashraeWorkerGrammarImplementation)],
  ["asme", wasmEngine(asmeWorkerGrammarImplementation)],
  ["astm", wasmEngine(astmWorkerGrammarImplementation)],
  ["idf", wasmEngine(idfWorkerGrammarImplementation)],
  ["omg", wasmEngine(omgWorkerGrammarImplementation)],
  ["nist", wasmEngine(nistWorkerGrammarImplementation)],
  ["etsi", wasmEngine(etsiWorkerGrammarImplementation)],
  ["ccsds", wasmEngine(ccsdsWorkerGrammarImplementation)],
  ["ieee", () => ieeeWorkerGrammarImplementation({ wasm })],
  ["sae", registryEngine("sae")],
  ["nema", registryEngine("nema")],
  ["ul", registryEngine("ul")],
  ["ansi", registryEngine("ansi")],
];

const LAST_RESORT_FLAVOR = "ansi";

// The grammar a leading publisher token names: "IEEE 802.11" reads with the
// ieee grammar first instead of trying the whole order up to it
// (relaton-api-js#359). Only tokens that unambiguously name one grammar are
// listed — an adoption prefix such as "ANSI" names several flavours
// (ANSI/NEMA reads as nema, ANSI/UL as ansi) and keeps the full order. A
// hinted grammar that does not read the input falls through to the rest of
// the order unchanged.
const GRAMMAR_PREFIXES: Record<string, string> = {
  ISO: "iso",
  IEC: "iec",
  CISPR: "iec",
  AAMI: "aami",
  BS: "bsi",
  BSI: "bsi",
  BIPM: "bipm",
  JIS: "jis",
  WES: "jis",
  GOST: "gost",
  UN: "un",
  AMCA: "amca",
  CSA: "csa",
  EVS: "evs",
  ISBN: "isbn",
  EN: "cen_cenelec",
  CEN: "cen_cenelec",
  CENELEC: "cen_cenelec",
  CLC: "cen_cenelec",
  CWA: "cen_cenelec",
  HD: "cen_cenelec",
  OIML: "oiml",
  IETF: "ietf",
  RFC: "ietf",
  BCP: "ietf",
  STD: "ietf",
  FYI: "ietf",
  ITU: "itu",
  JCGM: "jcgm",
  OGC: "ogc",
  W3C: "w3c",
  OASIS: "oasis",
  "3GPP": "tgpp",
  ECMA: "ecma",
  IANA: "iana",
  CIE: "cie",
  CALCONNECT: "calconnect",
  CC: "calconnect",
  GB: "gb",
  EASC: "easc",
  IALA: "iala",
  IHO: "iho",
  PLATEAU: "plateau",
  XSF: "xsf",
  API: "api",
  ASHRAE: "ashrae",
  ASME: "asme",
  ASTM: "astm",
  IDF: "idf",
  OMG: "omg",
  NIST: "nist",
  FIPS: "nist",
  ETSI: "etsi",
  CCSDS: "ccsds",
  IEEE: "ieee",
  SAE: "sae",
  NEMA: "nema",
  UL: "ul",
};

const ENGINE_FLAVORS = new Set(ENGINE_FACTORIES.map(([f]) => f));

/** The grammar the input's leading publisher token names, or null when it names none. */
export function grammarHint(input: string): string | null {
  // The leading letter run ("ITU-T" -> ITU, "EVS-EN" -> EVS, "IEEE802.11"
  // -> IEEE), or a leading number-and-letters token ("3GPP").
  const token = /^\s*([A-Za-z]+|[0-9]+[A-Za-z]*)/.exec(input)?.[1];
  if (!token) return null;
  const flavor = GRAMMAR_PREFIXES[token.toUpperCase()];
  return flavor && ENGINE_FLAVORS.has(flavor) ? flavor : null;
}

const readyEngines = new Map<string, GrammarImpl>();
const loadingEngines = new Map<string, Promise<GrammarImpl | undefined>>();

function loadEngine(flavor: string): Promise<GrammarImpl | undefined> {
  const make = ENGINE_FACTORIES.find(([f]) => f === flavor)?.[1];
  if (!make) return Promise.resolve(undefined);
  let loading = loadingEngines.get(flavor);
  if (!loading) {
    // One shared wasm init; the worker entries memoize per isolate after it.
    loading = initWorkerEngine(wasm).then(async () => {
      const impl = (await make()) as GrammarImpl | undefined;
      if (impl) readyEngines.set(flavor, impl);
      return impl;
    });
    loading.catch(() => loadingEngines.delete(flavor));
    loadingEngines.set(flavor, loading);
  }
  return loading;
}

type EngineLookup = { impl: GrammarImpl } | { impl: null; failed: boolean };

/** Work counters of one parseId call (relaton-api-js#295): the grammars
 * that read the input, the engines loaded on the way, and a cache hit. */
export interface ParseStats {
  grammarsTried: number;
  enginesLoaded: number;
  cacheHits: number;
}

export function emptyParseStats(): ParseStats {
  return { grammarsTried: 0, enginesLoaded: 0, cacheHits: 0 };
}

async function engineFor(flavor: string, stats?: ParseStats): Promise<EngineLookup> {
  const ready = readyEngines.get(flavor);
  if (ready) return { impl: ready };
  const startsLoad = !loadingEngines.has(flavor);
  try {
    const impl = await loadEngine(flavor);
    if (impl && startsLoad && stats) stats.enginesLoaded++;
    return impl ? { impl } : { impl: null, failed: false };
  } catch {
    return { impl: null, failed: true };
  }
}

// The flavors /v3/resolve accepts as a `flavor` hint.
export const RESOLVE_FLAVORS: ReadonlySet<string> = new Set(ENGINE_FACTORIES.map(([f]) => f));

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

function tryParseUrn(impl: GrammarImpl, input: string): PubidId | null {
  try {
    const parse = impl.parseUrn ?? impl.parse;
    const id = parse.call(impl, input) as PubidId | null | undefined;
    return id && typeof id.toHash === "function" ? id : null;
  } catch {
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

function startsWithPublisher(renderKey: string, publisherToken: string): boolean {
  return publisherToken.length >= 2 && renderKey.startsWith(publisherToken);
}

function equalsWithoutSlashes(renderKey: string, inputKey: string): boolean {
  return renderKey.replaceAll("/", "") === inputKey;
}

type Accepted = { ok: true; flavor: string; id: PubidId };

function renderAgreement(input: string) {
  const inputKey = normKey(input);
  const lead = leadingToken(inputKey);
  let fallback: Accepted | null = null;
  const agreement = (flavor: string, impl: GrammarImpl): { exact: Accepted | null; prefixed: Accepted | null } => {
    const id = tryParse(impl, input);
    if (!id) return { exact: null, prefixed: null };
    const keys = renderKeys(id);
    if (keys.includes(inputKey)) return { exact: { ok: true as const, flavor, id }, prefixed: null };
    const prefixed = keys.some((key) => startsWithPublisher(key, lead) || equalsWithoutSlashes(key, inputKey))
      ? { ok: true as const, flavor, id }
      : null;
    return { exact: null, prefixed };
  };
  return {
    accepted(flavor: string, impl: GrammarImpl): Accepted | null {
      const { exact, prefixed } = agreement(flavor, impl);
      if (exact) return exact;
      if (!fallback && prefixed) fallback = prefixed;
      return null;
    },
    /**
     * The hinted grammar's reading, accepted on a publisher-prefix agreement
     * too: the input's leading token names this grammar, so its own render
     * ("IEEE Std 802.11-2020" for "IEEE 802.11-2020") is the reading the full
     * try order settles on — without trying the rest of the order
     * (relaton-api-js#359).
     */
    acceptedHinted(flavor: string, impl: GrammarImpl): Accepted | null {
      const { exact, prefixed } = agreement(flavor, impl);
      return exact ?? prefixed;
    },
    result(): ParseResult {
      return fallback ?? { ok: false, reason: "no_grammar" };
    },
  };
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

// Parse with the flavor's grammar when a flavor is named (the caller's
// assertion, taken as is). Without a flavor, the try order runs, and a
// grammar's parse is accepted only when its own render agrees with the
// input: permissive grammars read foreign ids (ASHRAE reads
// `IEEE 802.11-2020`, IANA reads any single word), and a confident wrong
// parse is worse than a miss.
export async function parseId(input: string, flavor?: string | null, stats?: ParseStats): Promise<ParseResult> {
  const cacheKey = `${flavor ?? ""}\u0000${input}`;
  if (parseIdCache.has(cacheKey)) {
    if (stats) stats.cacheHits++;
    const hit = parseIdCache.get(cacheKey)!;
    parseIdCache.delete(cacheKey);
    parseIdCache.set(cacheKey, hit);
    return hit;
  }

  if (flavor) {
    const engine = await engineFor(flavor, stats);
    if (!engine.impl && engine.failed) return { ok: false, reason: "engine_unavailable" };
    if (engine.impl && stats) stats.grammarsTried++;
    const id = engine.impl ? tryParse(engine.impl, input) : null;
    return cacheParseId(cacheKey, id ? { ok: true, flavor, id } : { ok: false, reason: "no_grammar" });
  }
  const gate = renderAgreement(input);
  let anyEngineFailed = false;
  const hint = grammarHint(input);
  if (hint) {
    const engine = await engineFor(hint, stats);
    if (engine.impl) {
      if (stats) stats.grammarsTried++;
      const r = gate.acceptedHinted(hint, engine.impl);
      if (r) return cacheParseId(cacheKey, r);
    } else {
      anyEngineFailed ||= engine.failed;
    }
  }
  for (const [f] of ENGINE_FACTORIES) {
    if (f === hint) continue;
    if (f === LAST_RESORT_FLAVOR && gate.result().ok) continue;
    const engine = await engineFor(f, stats);
    if (!engine.impl) {
      anyEngineFailed ||= engine.failed;
      continue;
    }
    if (stats) stats.grammarsTried++;
    const r = gate.accepted(f, engine.impl);
    if (r) return cacheParseId(cacheKey, r);
  }
  const result = gate.result();
  if (!result.ok && anyEngineFailed) return { ok: false, reason: "engine_unavailable" };
  return cacheParseId(cacheKey, result);
}

// Parse a URN-form identifier (`urn:iso:std:iso:19115:-1:stage-90.92`). The
// grammar's `parse` reads printed references; the worker flavor entries
// expose the flavor's URN parser separately (`parseUrn`). Used by the
// document transforms that rewrite `type: URN` docidentifiers.
export async function parseIdUrn(input: string, flavor?: string | null, stats?: ParseStats): Promise<ParseResult> {
  const cacheKey = `${flavor ?? ""}\u0000urn\u0000${input}`;
  if (parseIdCache.has(cacheKey)) {
    if (stats) stats.cacheHits++;
    const hit = parseIdCache.get(cacheKey)!;
    parseIdCache.delete(cacheKey);
    parseIdCache.set(cacheKey, hit);
    return hit;
  }
  if (flavor) {
    const engine = await engineFor(flavor, stats);
    if (!engine.impl && engine.failed) return { ok: false, reason: "engine_unavailable" };
    if (engine.impl && stats) stats.grammarsTried++;
    const id = engine.impl ? tryParseUrn(engine.impl, input) : null;
    return cacheParseId(cacheKey, id ? { ok: true, flavor, id } : { ok: false, reason: "no_grammar" });
  }
  for (const [f] of ENGINE_FACTORIES) {
    const engine = await engineFor(f, stats);
    if (!engine.impl) continue;
    if (stats) stats.grammarsTried++;
    const id = tryParseUrn(engine.impl, input);
    if (!id) continue;
    let rendered: string | undefined;
    try {
      rendered = id.toUrn?.();
    } catch {
      rendered = undefined;
    }
    if (rendered && rendered.toLowerCase() === input.toLowerCase()) {
      return cacheParseId(cacheKey, { ok: true, flavor: f, id });
    }
  }
  return cacheParseId(cacheKey, { ok: false, reason: "no_grammar" });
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

/** The edition year of an identifier, from its `year` or its year-month `date` (SAE); null when undated. */
export function editionYearOf(id: PubidId): string | number | null {
  const hash = id.toHash() as { year?: string | number; date?: { year?: number } };
  return hash.year ?? hash.date?.year ?? null;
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
