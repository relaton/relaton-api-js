import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { insertLaneRow } from "./lane-rows";
import { laneKeysOf } from "@pubid/pubid/dist/lane-keys.js";
import { emptyParseStats, grammarHint, parseId } from "../src/pubid/engine";
import { recordGrammarMiss } from "../src/lib/obs";
import { ftsTextLaneSql, resolveId } from "../src/lib/resolve";
import { LANE_CANDIDATES } from "../src/lib/rank";
import { PhaseTimings } from "../src/lib/timing";
import type { Env } from "../src/env";

// GET /v3/resolve (relaton-api-js#176): an id string -> the @pubid/pubid
// grammar parse + candidate keys confirmed by the engine's subset match.
// Discovery, never authority.
const DOC = (id: string, type: string, year: string, title: string, aliases: { content: string; type: string }[] = []) => ({
  doctype: "standard",
  docidentifier: [{ content: id, type, primary: true }, ...aliases],
  title: [{ content: title, type: "main", language: ["en"] }],
  date: [{ type: "published", on: `${year}-01-01` }],
});

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

type IngestRow = { key: string; type: string; year: string; title: string; aliases?: { content: string; type: string }[] };

async function ingest(flavor: string, rows: IngestRow[]) {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor,
      repo: `relaton/relaton-data-${flavor}`,
      final: true,
      relatonVersion: "3.0.4",
      rows: rows.map((r) => ({
        key: r.key,
        file: `data/${r.key.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}.yaml`,
        data: DOC(r.key, r.type, r.year, r.title, r.aliases),
        keys: [r.key.toUpperCase().replace(/\s+/g, "")],
      })),
      blobs: {},
    }),
  }));
  expect(res.status).toBe(200);
  await res.text();
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  await ingest("iso", [
    { key: "ISO 9001:2015", type: "ISO", year: "2015", title: "Quality management systems" },
    { key: "ISO 9001:2008", type: "ISO", year: "2008", title: "Quality management systems" },
    { key: "ISO 19115-1:2014", type: "ISO", year: "2014", title: "Geographic information — Metadata" },
    { key: "ISO 19115-1:2014/Amd 1:2018", type: "ISO", year: "2018", title: "Geographic information — Metadata — Amendment 1" },
    { key: "ISO 14001:2015", type: "ISO", year: "2015", title: "Environmental management systems" },
    { key: "ISO 9001-1:2016", type: "ISO", year: "2016", title: "A part of the quality family" },
  ]);
  await ingest("ietf", [
    { key: "RFC 8446", type: "IETF", year: "2018", title: "The Transport Layer Security (TLS) Protocol Version 1.3" },
    { key: "RFC 1", type: "IETF", year: "1969", title: "Host Software" },
    { key: "RFC 1149", type: "IETF", year: "1990", title: "IP over Avian Carriers" },
  ]);
  await ingest("ieee", [
    { key: "IEEE 802.11-2020", type: "IEEE", year: "2020", title: "Quality management systems for wireless LAN" },
  ]);
  await ingest("bsi", [
    { key: "BS EN ISO 9001:2015", type: "BSI", year: "2015", title: "Quality management systems. Requirements" },
    // The resold ASTM row: its printed designation shares the normalized
    // lookup key with the publisher's own "ASTM D4175-20A" (#333).
    { key: "ASTM D4175 - 20a", type: "BSI", year: "2020", title: "Terminology Relating to Petroleum Products, Liquid Fuels, and Lubricants" },
  ]);
  await ingest("astm", [
    { key: "ASTM D4175-20A", type: "ASTM", year: "2020", title: "Terminology Relating to Petroleum Products, Liquid Fuels, and Lubricants" },
  ]);
  await ingest("nist", [
    { key: "NIST SP 800-53r5", type: "NIST", year: "2020", title: "Security and Privacy Controls" },
  ]);
  // Engine-fed components for most ISO rows; ISO 14001:2015 is left
  // without them so the norm lane is exercised.
  const res = await SELF.fetch("http://localhost/admin/set-components", auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      components: [
        { key: "ISO 9001:2015", publisher: "ISO", number: "9001", part: null },
        { key: "ISO 9001:2008", publisher: "ISO", number: "9001", part: null },
        { key: "ISO 19115-1:2014", publisher: "ISO", number: "19115", part: "1" },
        { key: "ISO 19115-1:2014/Amd 1:2018", publisher: "ISO", number: "1", part: null },
        { key: "ISO 9001-1:2016", publisher: "ISO", number: "9001", part: "1" },
      ],
    }),
  }));
  expect(res.status).toBe(200);
  await res.text();
});

type Candidate = { key: string; docid: string | null; title: string | null; flavor: string; year: number | null; match: string; score: number };
type Resolved = {
  input: string;
  parse_ok: boolean;
  flavor: string | null;
  parsed: Record<string, unknown> | null;
  canonical: string | null;
  reason: string | null;
  candidates: Candidate[];
  next_cursor: string | null;
};

function serverTimingMetrics(header: string | null): Map<string, { dur?: number; desc?: string }> {
  const metrics = new Map<string, { dur?: number; desc?: string }>();
  for (const entry of (header ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const [name, ...params] = entry.split(";");
    const metric: { dur?: number; desc?: string } = {};
    for (const param of params) {
      const separator = param.indexOf("=");
      const field = separator < 0 ? param : param.slice(0, separator);
      const value = separator < 0 ? "" : param.slice(separator + 1);
      if (field === "dur") metric.dur = Number(value);
      if (field === "desc") metric.desc = value.replace(/^"|"$/g, "");
    }
    metrics.set(name!, metric);
  }
  return metrics;
}

async function resolve(qs: string): Promise<{ status: number; body: Resolved; type: string | null }> {
  const res = await SELF.fetch(`http://localhost/v3/resolve?${qs}`);
  return { status: res.status, type: res.headers.get("content-type"), body: await res.json<Resolved>() };
}

describe("parseId (worker-side @pubid/pubid grammars)", { timeout: 120_000 }, () => {
  it("parses iso, itu and ietf ids in workerd", async () => {
    for (const [q, flavor] of [["ISO 9001:2015", "iso"], ["ITU-T X.509", "itu"], ["RFC 8446", "ietf"]] as const) {
      const r = await parseId(q);
      expect(r.ok, q).toBe(true);
      if (r.ok) expect(r.flavor).toBe(flavor);
    }
  });

  it("parses the national adoptions through the wasm worker entries", async () => {
    const adoptions = [
      ["GOST R ISO 9001-2015", "gost"],
      ["EVS-EN ISO 9001:2015", "evs"],
      ["BS EN ISO 9001:2015", "bsi"],
      ["CSA Z299.1-85", "csa"],
    ] as const;
    for (const [q, flavor] of adoptions) {
      const r = await parseId(q);
      expect(r.ok, q).toBe(true);
      if (r.ok) expect(r.flavor, q).toBe(flavor);
    }
  });

  it("parses a CEN adoption with the cen_cenelec hint", async () => {
    const r = await parseId("EN ISO 9001:2015", "cen_cenelec");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.flavor).toBe("cen_cenelec");
  });

  it("reports a failed parse without throwing", async () => {
    expect(await parseId("zzz nonsense")).toMatchObject({ ok: false, reason: "no_grammar" });
  });

  // relaton-api-js#187: the parg flavors run on the wasm worker entries.
  it("parses the nist flavor through the lazy parg engine", async () => {
    const r = await parseId("NIST SP 800-53r5", "nist");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.flavor).toBe("nist");
  });

  it("parses an ieee id through the lazy parg engine", async () => {
    const r = await parseId("IEEE 802.3", "ieee");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.flavor).toBe("ieee");
  });

  it("parses a 3gpp id with no hint, with and without the 3GPP prefix (#188)", async () => {
    for (const q of ["3GPP TR 21.905", "TR 21.905", "3GPP TR 21.905:REL-10/10.0.0"]) {
      const r = await parseId(q);
      expect(r.ok, q).toBe(true);
      if (r.ok) expect(r.flavor, q).toBe("tgpp");
    }
  });

  it("parses an oiml id through the wasm worker entry", async () => {
    const r = await parseId("OIML V 002", "oiml");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.flavor).toBe("oiml");
  });
});

describe("parseId (worker entries of @pubid/pubid)", { timeout: 120_000 }, () => {
  it("parses un, amca and isbn ids through their worker entries", async () => {
    const ids = [
      ["ECE/TRANS/WP.29/2019/1", "un"],
      ["AMCA 210-16", "amca"],
      ["ISBN 978-3-16-148410-0", "isbn"],
    ] as const;
    for (const [q, flavor] of ids) {
      const r = await parseId(q, flavor);
      expect(r.ok, q).toBe(true);
      if (r.ok) expect(r.flavor, q).toBe(flavor);
    }
  });

  it("splits an IEEE ANSI adoption in the ieee worker entry", async () => {
    const r = await parseId("IEEE Std 144-1971 (ANSI C37.24-1971)", "ieee");
    expect(r.ok).toBe(true);
    if (r.ok) expect(laneKeysOf(r.id)).toMatchObject({ undated: "IEEESTD144(ANSIC37.24)" });
  });
});

describe("grammarHint: prefix-based grammar selection (relaton-api-js#359)", () => {
  it("names the grammar of the input's leading publisher token", () => {
    expect(grammarHint("IEEE 802.11-2020")).toBe("ieee");
    expect(grammarHint("IEEE802.11")).toBe("ieee");
    expect(grammarHint("IEEE Std 144-1971")).toBe("ieee");
    expect(grammarHint("ITU-T X.509")).toBe("itu");
    expect(grammarHint("EVS-EN ISO 9001:2015")).toBe("evs");
    expect(grammarHint("GB/T 20223-2006")).toBe("gb");
    expect(grammarHint("3GPP TR 21.905")).toBe("tgpp");
    expect(grammarHint("BS EN ISO 9001:2015")).toBe("bsi");
    expect(grammarHint("ASTM D4175 - 20a")).toBe("astm");
    expect(grammarHint("ISBN 978-3-16-148410-0")).toBe("isbn");
    expect(grammarHint("RFC 8446")).toBe("ietf");
  });

  it("gives no hint to an adoption prefix that names several flavours or a bare number", () => {
    // ANSI/NEMA parses as nema, ANSI/UL as ansi: the try order must decide.
    expect(grammarHint("ANSI NEMA C119.5-2024")).toBeNull();
    expect(grammarHint("ANSI/UL 4600")).toBeNull();
    expect(grammarHint("978-3-16-148410-0")).toBeNull();
    expect(grammarHint("ECE/TRANS/WP.29/2019/1")).toBeNull();
    expect(grammarHint("nonsense id 123")).toBeNull();
  });

  it("tries the hinted grammar first and keeps the flavour for a fresh ieee id", async () => {
    const stats = emptyParseStats();
    const r = await parseId("IEEE 802.16-2017", undefined, stats);
    expect(r).toMatchObject({ ok: true, flavor: "ieee" });
    expect(stats.grammarsTried).toBeLessThanOrEqual(2);
  });

  it("keeps the flavours of the unhinted grammar-miss ids", async () => {
    for (const [q, flavor] of [
      ["SAE J3016", "sae"],
      ["ANSI/NEMA C119.5-2024", "nema"],
      ["ANSI/UL 4600", "ansi"],
      ["ANSI/IEEE C63.4", "ieee"],
      ["ASTM D4175-20a", "astm"],
      ["AAMI TIR30:2011", "aami"],
      ["UL 62368-1", "ul"],
      ["CC 18011", "calconnect"],
      ["GOST R ISO 9001-2015", "gost"],
    ] as const) {
      expect(await parseId(q), q).toMatchObject({ ok: true, flavor });
    }
  });
});

describe("parseId without a hint for the ids of the grammar-miss report (#253)", { timeout: 120_000 }, () => {
  it.each([
    ["SAE J3016_202609", "sae"],
    ["SAE J3016", "sae"],
    ["ANSI/NEMA C119.5-2024", "nema"],
    ["ANSI NEMA C119.5-2024", "nema"],
    ["ANSI NEMA C119.5", "nema"],
    ["CC 18011", "calconnect"],
    ["CC 18011:2018", "calconnect"],
    ["ANSI/UL 4600", "ansi"],
    ["ANSI/IEEE C63.4", "ieee"],
    ["GB/T 20223-2006", "gb"],
    ["ANSI/AMCA 210-16", "amca"],
    ["ANSI X126.1997", "ieee"],
    ["ASTM F1025 - 94(2011)", "astm"],
    ["ASTM E3282 - 21", "astm"],
    ["ASTM F1159 - 11", "astm"],
    ["ASTM E736/E736M - 19", "astm"],
    ["ASTM D5585 - 21", "astm"],
    ["ASTM D197 - 87(2012)", "astm"],
    ["ASTM D4175 - 20a", "astm"],
    ["ASTM D4354 - 12", "astm"],
    ["ASTM D8162 - 20a(2025)", "astm"],
    ["ASTM D5585 - 11e1", "astm"],
    ["ASTM D3988 - 05(2017)", "astm"],
    ["ASTM F1858 - 98(2014)", "astm"],
    ["ASTM D4175-20a", "astm"],
    ["AAMI TIR30:2011", "aami"],
    ["UL 62368-1", "ul"],
  ])("parses %s with the %s grammar", async (q, flavor) => {
    expect(await parseId(q)).toMatchObject({ ok: true, flavor });
  });

  it.each(["nonsense id 123", "zzzznotanidentifier", "ISO 9001:2015:2020", "x"])("keeps no_grammar for %s", async (q) => {
    expect(await parseId(q)).toEqual({ ok: false, reason: "no_grammar" });
  });
});

describe("recordGrammarMiss", () => {
  it("writes one grammar_miss datapoint with the input, reason, hint and input length", () => {
    const points: AnalyticsEngineDataPoint[] = [];
    const fake = { AE: { writeDataPoint: (p: AnalyticsEngineDataPoint) => points.push(p) } } as unknown as Env;
    recordGrammarMiss(fake, "x".repeat(400), "no_grammar", "iso");
    expect(points).toHaveLength(1);
    expect(points[0]!.indexes).toEqual(["grammar_miss"]);
    expect(points[0]!.blobs).toEqual(["x".repeat(256), "no_grammar", "iso"]);
    expect(points[0]!.doubles).toEqual([1, 400]);
  });

  it("is a no-op without the binding", () => {
    expect(() => recordGrammarMiss({} as Env, "q", "no_grammar", null)).not.toThrow();
  });
});

describe("GET /v3/resolve", { timeout: 60_000 }, () => {
  it("finds an edition stored under the legacy undated key (#188 dual read)", async () => {
    await insertLaneRow(env.DB, {
      key: "JIS B 0001:2019/AMENDMENT 1:2021", flavor: "jis", year: 2021,
      norm: "JISB0001:2019/AMENDMENT1:2021", undated: "JISB0001/AMENDMENT1", allParts: "JISB0001/AMENDMENT1",
    });
    const { body } = await resolve("q=JIS%20B%200001%2FAMENDMENT%201");
    expect(body.parse_ok).toBe(true);
    const hit = body.candidates.find((c) => c.key === "JIS B 0001:2019/AMENDMENT 1:2021");
    expect(hit?.match).toBe("undated");
  });

  it("resolves an undated SAE id to every edition, newest first (#253)", async () => {
    await ingest("sae", [
      { key: "SAE J3016_202104", type: "SAE", year: "2021", title: "Taxonomy for Driving Automation" },
      { key: "SAE J3016_202609", type: "SAE", year: "2026", title: "Taxonomy for Driving Automation" },
    ]);
    const { body } = await resolve("q=SAE%20J3016");
    expect(body).toMatchObject({ parse_ok: true, flavor: "sae" });
    expect(body.candidates.map((c) => [c.key, c.match])).toEqual([
      ["SAE J3016_202609", "undated"],
      ["SAE J3016_202104", "undated"],
    ]);
  });

  it("resolves both spellings of a NEMA id to the stored record (#253)", async () => {
    await ingest("nema", [
      { key: "ANSI NEMA C119.5-2024", type: "NEMA", year: "2024", title: "Insulation-Piercing Connector Systems" },
    ]);
    for (const q of ["ANSI NEMA C119.5-2024", "ANSI/NEMA C119.5-2024"]) {
      const { body } = await resolve(`q=${encodeURIComponent(q)}`);
      expect(body, q).toMatchObject({ parse_ok: true, flavor: "nema" });
      expect(body.candidates[0], q).toMatchObject({ key: "ANSI NEMA C119.5-2024", match: "exact" });
    }
  });

  it("resolves a dated id: parse + exact candidate first", async () => {
    const { status, body } = await resolve("q=ISO%209001%3A2015");
    expect(status).toBe(200);
    expect(body.input).toBe("ISO 9001:2015");
    expect(body.parse_ok).toBe(true);
    expect(body.flavor).toBe("iso");
    expect(body.canonical).toBe("ISO 9001:2015");
    expect(body.parsed).toMatchObject({ number: "9001", year: "2015" });
    expect(body.reason).toBeNull();
    expect(body.candidates[0]).toMatchObject({ key: "ISO 9001:2015", match: "exact", score: 1 });
    expect(body.candidates.map((c) => c.key)).not.toContain("ISO 9001:2008");
  });

  it("resolves an undated id to every edition, newest first", async () => {
    const { body } = await resolve("q=ISO%209001");
    expect(body.parse_ok).toBe(true);
    const keys = body.candidates.map((c) => c.key);
    expect(keys.slice(0, 2)).toEqual(["ISO 9001:2015", "ISO 9001:2008"]);
    expect(body.candidates[0]!.match).toBe("undated");
    expect(body.candidates[0]!.score).toBeGreaterThan(body.candidates[1]!.score);
  });

  it("keeps the editions newest first when each carries the undated id as an alias", async () => {
    const undated = [{ content: "ISO 7779", type: "iso-undated" }];
    await ingest("iso", [
      { key: "ISO 7779:1987", type: "ISO", year: "1987", title: "Alias family", aliases: undated },
      { key: "ISO 7779:2015", type: "ISO", year: "2015", title: "Alias family", aliases: undated },
      { key: "ISO 7779:2008", type: "ISO", year: "2008", title: "Alias family", aliases: undated },
    ]);
    const { body } = await resolve("q=ISO%207779");
    expect(body.candidates.map((c) => c.key).slice(0, 3)).toEqual(["ISO 7779:2015", "ISO 7779:2008", "ISO 7779:1987"]);
    // The shared undated identifier is on every edition: the editions must
    // keep their engine "undated" tier instead of collapsing into "docid"
    // (the identifiers lane reads one row, relaton-api-js#342).
    expect(body.candidates.map((c) => c.match)).toContain("undated");
  });

  it("lists supplements of a matched edition below the edition", async () => {
    const { body } = await resolve("q=ISO%2019115-1%3A2014");
    const byKey = Object.fromEntries(body.candidates.map((c) => [c.key, c]));
    expect(body.candidates[0]!.key).toBe("ISO 19115-1:2014");
    expect(byKey["ISO 19115-1:2014"]!.match).toBe("exact");
    expect(byKey["ISO 19115-1:2014/Amd 1:2018"]!.match).toBe("supplement");
    expect(byKey["ISO 19115-1:2014/Amd 1:2018"]!.score).toBeLessThan(byKey["ISO 19115-1:2014"]!.score);
  });

  it("finds a row that has no engine components yet (norm lane)", async () => {
    const { body } = await resolve("q=ISO%2014001");
    expect(body.candidates[0]).toMatchObject({ key: "ISO 14001:2015", match: "undated" });
  });

  it("resolves an RFC (publisher-less model)", async () => {
    const { body } = await resolve("q=RFC%208446");
    expect(body.flavor).toBe("ietf");
    expect(body.candidates[0]).toMatchObject({ key: "RFC 8446", match: "exact" });
  });

  it("answers an unparseable string with fuzzy candidates only", async () => {
    const { status, body } = await resolve("q=Quality%20management");
    expect(status).toBe(200);
    expect(body.parse_ok).toBe(false);
    expect(body.parsed).toBeNull();
    expect(body.reason).toBe("no_grammar");
    expect(body.candidates.length).toBeGreaterThan(0);
    for (const c of body.candidates) {
      expect(c.match).toBe("fuzzy");
      expect(c.score).toBeLessThanOrEqual(0.5);
    }
  });

  it("parses a pubid slug through its canonical render (#253)", async () => {
    const { body } = await resolve("q=iso%2Fis%2F9001%2Fyear-2015");
    expect(body.input).toBe("iso/is/9001/year-2015");
    expect(body.parse_ok).toBe(true);
    expect(body.flavor).toBe("iso");
    expect(body.canonical).toBe("ISO 9001:2015");
    expect(body.reason).toBeNull();
    expect(body.candidates[0]).toMatchObject({ key: "ISO 9001:2015", match: "exact" });
  });

  it("keeps no_grammar for a slash input that is not a slug", async () => {
    const { body } = await resolve("q=not%2Fa%2Fslug");
    expect(body.parse_ok).toBe(false);
    expect(body.reason).toBe("no_grammar");
  });

  it("parses a slug render with the flavor hint as given", async () => {
    const { body } = await resolve("q=iso%2Fis%2F9001%2Fyear-2015&flavor=iso");
    expect(body.parse_ok).toBe(true);
    expect(body.canonical).toBe("ISO 9001:2015");
  });

  it("parses a nist query through the lazy parg engine (#187)", async () => {
    const { body } = await resolve("q=NIST%20SP%20800-53r5&flavor=nist");
    expect(body.parse_ok).toBe(true);
    expect(body.flavor).toBe("nist");
    expect(body.candidates[0]).toMatchObject({ key: "NIST SP 800-53r5", match: "exact" });
  });

  it("parses a bare nist id once the earlier grammars in the try order decline it", async () => {
    const { body } = await resolve("q=NIST%20SP%20800-53r5");
    expect(body.parse_ok).toBe(true);
    expect(body.flavor).toBe("nist");
  });

  it("ranks a part of the document (subset) below its editions", async () => {
    const { body } = await resolve("q=ISO%209001");
    const part = body.candidates.find((c) => c.key === "ISO 9001-1:2016");
    expect(part?.match).toBe("subset");
    expect(body.candidates.findIndex((c) => c.key === "ISO 9001-1:2016"))
      .toBeGreaterThan(body.candidates.findIndex((c) => c.key === "ISO 9001:2008"));
  });

  it("finds the exact record among many longer numbers (RFC 1 vs RFC 1149)", async () => {
    const { body } = await resolve("q=RFC%201");
    expect(body.candidates[0]).toMatchObject({ key: "RFC 1", match: "exact" });
    expect(body.candidates.map((c) => c.key)).not.toContain("RFC 1149");
  });

  it("accepts the ieee grammar's own parse, still rejecting ASHRAE's", async () => {
    const { body } = await resolve("q=IEEE%20802.11-2020");
    // #187: the ieee grammar parses it; ASHRAE's near parse is still
    // rejected by the render-agreement gate.
    expect(body.parse_ok).toBe(true);
    expect(body.flavor).toBe("ieee");
    expect(body.candidates[0]).toMatchObject({ key: "IEEE 802.11-2020", match: "exact" });
  });

  it("parses a 3GPP-prefixed id with no flavor hint (#188)", async () => {
    const { body } = await resolve("q=3GPP%20TR%2021.905");
    expect(body.parse_ok).toBe(true);
    expect(body.flavor).toBe("tgpp");
  });

  it("does not parse a single word (IANA grammar reads any word)", async () => {
    for (const q of ["ISO", "Quality"]) {
      const { body } = await resolve(`q=${q}`);
      expect(body.parse_ok, q).toBe(false);
    }
  });

  it("keeps no_grammar when only a title of a no-engine flavor matches", async () => {
    const { body } = await resolve("q=Quality%20management%20systems");
    expect(body.candidates.some((c) => c.flavor === "ieee")).toBe(true);
    expect(body.reason).toBe("no_grammar");
  });

  it("stores a bsi amendment under an undated key that keeps the amendment year (Ruby exclude(:year))", async () => {
    await ingest("bsi", [{ key: "BS 7671:2018+A2:2022", type: "BSI", year: "2022", title: "Wiring regulations" }]);
    const stored = await env.DB.prepare("SELECT undated_norm, allparts_norm FROM documents_search WHERE key = ?")
      .bind("BS 7671:2018+A2:2022").first<{ undated_norm: string; allparts_norm: string }>();
    expect(stored).toEqual({ undated_norm: "BS7671+A2:2022", allparts_norm: "BS7671+A2:2022" });
    const { body } = await resolve("q=BS%207671%2BA2%3A2022&flavor=bsi");
    expect(body.parse_ok).toBe(true);
    expect(body.candidates.find((c) => c.key === "BS 7671:2018+A2:2022")?.match).toBe("undated");
  });

  it("resolves an adoption (BS EN ISO) to its own record", async () => {
    const { body } = await resolve("q=BS%20EN%20ISO%209001%3A2015");
    expect(body.parse_ok).toBe(true);
    expect(body.candidates[0]).toMatchObject({ key: "BS EN ISO 9001:2015", match: "exact" });
  });

  it("parses a lowercase spelling and confirms the row with the loaded nist engine (#187, #188)", async () => {
    const { body } = await resolve("q=nist%20sp%20800-53r5");
    expect(body.parse_ok).toBe(true);
    expect(body.canonical).toBe("NIST SP 800-53r5");
    expect(body.candidates[0]).toMatchObject({ key: "NIST SP 800-53r5", match: "exact", score: 1 });
  });

  it("keeps the substring lane above the trigram lane on a fragment query", async () => {
    const { body } = await resolve("q=SP%20800-5");
    // The nist grammar reads the fragment ("SP 800-5"); the candidate
    // still comes from the docid substring lane.
    expect(body.parse_ok).toBe(true);
    expect(body.candidates[0]).toMatchObject({ key: "NIST SP 800-53r5", match: "substring", score: 0.6 });
  });

  it("keeps one candidate per record at its best tier", async () => {
    const { body } = await resolve("q=RFC%208446");
    expect(body.candidates.filter((c) => c.key === "RFC 8446")).toHaveLength(1);
    expect(body.candidates[0]).toMatchObject({ key: "RFC 8446", match: "exact" });
  });

  it("honours limit", async () => {
    const { body } = await resolve("q=ISO%209001&limit=1");
    expect(body.candidates).toHaveLength(1);
  });

  it("pages the ranked candidates with an opaque cursor and a Link header (relaton-api-js#269)", async () => {
    const first = await SELF.fetch("http://localhost/v3/resolve?q=ISO%209001&limit=2");
    expect(first.status).toBe(200);
    const page1 = await first.json<Resolved>();
    expect(page1.candidates.map((c) => c.key)).toEqual(["ISO 9001:2015", "ISO 9001:2008"]);
    expect(page1.next_cursor).toBeTruthy();
    expect(first.headers.get("link")).toContain('rel="next"');

    const ranked = [...page1.candidates];
    let cursor = page1.next_cursor;
    let last: Response | null = null;
    while (cursor) {
      last = await SELF.fetch(`http://localhost/v3/resolve?q=ISO%209001&limit=2&cursor=${cursor}`);
      expect(last.status).toBe(200);
      const page = await last.json<Resolved>();
      expect(page.candidates.length).toBeLessThanOrEqual(2);
      ranked.push(...page.candidates);
      cursor = page.next_cursor;
    }
    expect(ranked.length).toBeGreaterThan(2);
    expect(new Set(ranked.map((c) => c.key)).size).toBe(ranked.length);
    expect(ranked.map((c) => c.key)).toContain("ISO 9001-1:2016");
    expect(last!.headers.get("link")).toBeNull();
    // The pages together keep the ranked order: tier order, then score down.
    const order = ["exact", "lookup", "slug", "docid", "dated", "undated", "subset", "supplement", "substring", "fuzzy"];
    const tiers = ranked.map((c) => order.indexOf(c.match));
    expect([...tiers].sort((a, b) => a - b)).toEqual(tiers);
    const scores = ranked.map((c) => c.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it("rejects a malformed cursor with problem+json", async () => {
    for (const cursor of ["!!!", btoa("not-a-cursor")]) {
      const res = await SELF.fetch(`http://localhost/v3/resolve?q=ISO%209001&cursor=${encodeURIComponent(cursor)}`);
      expect(res.status, cursor).toBe(422);
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      await res.text();
    }
  });

  it("serves a repeated resolve from the short edge cache", async () => {
    const first = await SELF.fetch("http://localhost/v3/resolve?q=ISO%209001&limit=3");
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Relaton-Cache")).toBe("miss");
    const body = await first.json<Resolved>();

    const repeat = await SELF.fetch("http://localhost/v3/resolve?limit=3&q=ISO%209001");
    expect(repeat.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(await repeat.json<Resolved>()).toEqual(body);
  });

  it("adds the resolve phases and counters as Server-Timing", async () => {
    const res = await SELF.fetch("http://localhost/v3/resolve?q=ISO%2014001%3A2015&limit=4");
    expect(res.status).toBe(200);
    await res.text();
    const metrics = serverTimingMetrics(res.headers.get("Server-Timing"));
    for (const name of ["parse", "identity", "prefilter", "confirm", "realizations", "d1", "grammars", "engines"]) {
      expect(metrics.has(name), name).toBe(true);
    }
    expect(metrics.get("parse")!.dur).toBeGreaterThanOrEqual(0);
    expect(metrics.get("d1")!.desc).toMatch(/^rows_read=\d+$/);
    expect(Number(metrics.get("grammars")!.desc)).toBeGreaterThanOrEqual(1);
  });

  it("counts one grammar for a prefixed id: the prefix's grammar is tried first", async () => {
    const iso = await SELF.fetch("http://localhost/v3/resolve?q=ISO%209002%3A2016");
    const ieee = await SELF.fetch("http://localhost/v3/resolve?q=IEEE%20802.3-2018");
    await iso.text();
    await ieee.text();
    const grammars = (res: Response) => Number(serverTimingMetrics(res.headers.get("Server-Timing")).get("grammars")!.desc);
    expect(grammars(iso)).toBe(1);
    expect(grammars(ieee)).toBe(1);
  });

  it("counts the full try order for an unhinted id", async () => {
    const res = await SELF.fetch("http://localhost/v3/resolve?q=ANSI%2FNEMA%20C119.5-2025");
    await res.text();
    const grammars = Number(serverTimingMetrics(res.headers.get("Server-Timing")).get("grammars")!.desc);
    expect(grammars).toBeGreaterThan(1);
  });

  it("times the text lanes of an input that no grammar reads", async () => {
    const res = await SELF.fetch("http://localhost/v3/resolve?q=Avian%20carriers%20nonsense");
    await res.text();
    const metrics = serverTimingMetrics(res.headers.get("Server-Timing"));
    expect(metrics.has("text")).toBe(true);
    expect(metrics.has("prefilter")).toBe(false);
  });

  it("marks an edge cache hit in Server-Timing without the phases of the first answer", async () => {
    const first = await SELF.fetch("http://localhost/v3/resolve?q=RFC%201149&limit=2");
    await first.text();
    expect(serverTimingMetrics(first.headers.get("Server-Timing")).has("identity")).toBe(true);
    const repeat = await SELF.fetch("http://localhost/v3/resolve?limit=2&q=RFC%201149");
    await repeat.text();
    expect(repeat.headers.get("X-Relaton-Cache")).toBe("hit");
    expect(repeat.headers.get("Server-Timing")).toBe("edge;desc=\"hit\"");
  });

  it("returns the same answer with and without phase timings", async () => {
    const inputs = ["ISO 9001:2015", "ISO 9001", "RFC 1", "IEEE 802.11-2020", "BS EN ISO 9001:2015", "Quality management", "nonsense id 123"];
    for (const input of inputs) {
      const plain = await resolveId(env.DB, input, { limit: 10 });
      const timed = await resolveId(env.DB, input, { limit: 10, timings: new PhaseTimings() });
      expect(timed, input).toEqual(plain);
    }
  });

  it.each(["ASTM D4175-20a", "ASTM D4175 - 20a"])("returns the publisher's row and the resold row of %s, the publisher first (#333, #253)", async (q) => {
    const { status, body } = await resolve(`q=${encodeURIComponent(q)}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ parse_ok: true, flavor: "astm" });
    const order = body.candidates.map((c) => `${c.flavor} ${c.key}`);
    const publisher = order.indexOf("astm ASTM D4175-20A");
    const reseller = order.indexOf("bsi ASTM D4175 - 20a");
    expect(order).toContain("bsi ASTM D4175 - 20a");
    expect(publisher).toBeGreaterThanOrEqual(0);
    expect(publisher).toBeLessThan(reseller);
    expect(body.candidates[publisher]!.score).toBeGreaterThan(body.candidates[reseller]!.score);
  });

  describe("candidates of the exact tier (#253)", () => {
    beforeAll(async () => {
      const rows = [
        ["BS 3:1985", "bsi", 1985, "BS3:1985", "BS3"],
        ["Handbook 3:1985", "bsi", 1985, "HANDBOOK3:1985", "BS3"],
        ["NIST SP 800-219", "nist", 2022, "NISTSP800-219", "NISTSP800-219"],
        ["NIST SP 800-219-draft", "nist", 2023, "NISTSP800-219-DRAFT", "NISTSP800-219"],
        ["BS EN 60052:2002", "bsi", 2002, "BSENIEC60052:2002", "BSENIEC60052"],
        ["EVS-EN 60052:2003", "evs", 2003, "EVS-EN60052:2003", "EVS-EN60052"],
      ] as const;
      for (const [key, flavor, year, norm, undated] of rows) {
        await insertLaneRow(env.DB, { key, flavor, year, norm, undated, allParts: undated });
      }
    });

    const exactKeys = async (query: string) => {
      const { body } = await resolve(query);
      return body.candidates.filter((c) => c.match === "exact").map((c) => c.key);
    };

    it.each([
      ["q=BS%203%3A1985&flavor=bsi", "BS 3:1985"],
      ["q=Handbook%203%3A1985&flavor=bsi", "Handbook 3:1985"],
      ["q=NIST%20SP%20800-219", "NIST SP 800-219"],
      ["q=NIST%20SP%20800-219-draft", "NIST SP 800-219-draft"],
    ])("keeps a different document with the same render out of the tier: %s", async (query, key) => {
      expect(await exactKeys(query)).toEqual([key]);
    });

    it("finds a row with the IEC spelling from an undated query without it", async () => {
      const { body } = await resolve("q=BS%20EN%2060052");
      expect(body.candidates[0]).toMatchObject({ key: "BS EN 60052:2002", match: "undated" });
    });

    it("finds a row without the IEC spelling from a dated query with it", async () => {
      expect(await exactKeys("q=EVS-EN%20IEC%2060052%3A2003")).toEqual(["EVS-EN 60052:2003"]);
    });
  });

  it("rejects a missing q and an unknown flavor with problem+json", async () => {
    for (const qs of ["", "q=%20%20", "q=ISO%209001&flavor=nope"]) {
      const { status, type } = await resolve(qs);
      expect(status, qs).toBe(400);
      expect(type).toContain("application/problem+json");
    }
  });

  it("is listed in the OpenAPI document with a typed response", async () => {
    const res = await SELF.fetch("http://localhost/openapi.json");
    type Schema = { $ref?: string; properties?: Record<string, unknown> };
    const doc = await res.json<{
      paths: Record<string, { get?: { responses: Record<string, { content: Record<string, { schema: Schema }> }>; parameters?: { name: string }[] } }>;
      components?: { schemas?: Record<string, Schema> };
    }>();
    const ref = doc.paths["/v3/resolve"]?.get?.responses["200"]?.content["application/json"]?.schema;
    expect(ref?.$ref).toBe("#/components/schemas/ResolveResponse");
    const schema = doc.components?.schemas?.ResolveResponse;
    expect(schema?.properties).toHaveProperty("candidates");
    expect(schema?.properties).toHaveProperty("parse_ok");
    expect(schema?.properties).toHaveProperty("next_cursor");
    expect((doc.paths["/v3/resolve"]?.get?.parameters ?? []).map((p) => p.name)).toContain("cursor");
  });

  it("bounds the FTS text lane's bm25 scoring to LANE_CANDIDATES (relaton-api-js#295)", () => {
    const sql = ftsTextLaneSql();
    expect(sql).toContain(`LIMIT ${LANE_CANDIDATES}`);
    expect(sql).toMatch(new RegExp(`\\) ORDER BY score LIMIT \\?`));
    // The full-match bm25 sort is gone; the bounded subquery limits first.
    expect(sql).not.toMatch(/MATCH \?\s+ORDER BY bm25/);
  });
});
