import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import relTargetSql from "../migrations/0014_relations_target_index.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { insertLaneRow } from "./lane-rows";
import { MAX_REFERENCES, referenceId, splitReferences } from "../src/lib/validate";

// Citation validation (epic #175, issue #182). The seed holds two ISO 9001
// editions (2015 obsoletes 2008, an in-edge for the 2008 record) and an
// ISO 14001:2004 record that names its successor itself (an out-edge to a
// record the index does not hold).

const DOC = (year: string, title: string, docid: string, relation?: unknown[]) => ({
  doctype: "standard",
  docidentifier: [{ content: docid, type: "ISO", primary: true }],
  title: [{ content: title, type: "main", language: "en" }],
  date: [{ type: "published", on: `${year}-01-01` }],
  ...(relation ? { relation } : {}),
});

const rel = (type: string, docid: string) => ({
  type,
  bibitem: { docidentifier: [{ content: docid, type: "ISO" }] },
});

function adminToken(): string {
  return (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN ?? "";
}

async function seed(): Promise<Response> {
  const row = (key: string, year: string, title: string, relation?: unknown[]) => ({
    key,
    file: `data/${key.toLowerCase().replace(/[ :]/g, "-")}.yaml`,
    data: DOC(year, title, key, relation),
    keys: [key.replace(/\s+/g, "").toUpperCase()],
  });
  return SELF.fetch(new Request("http://localhost/admin/ingest-v2/iso", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken()}` },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.1.14",
      rows: [
        row("ISO 9001:2008", "2008", "Quality management systems - Requirements"),
        row("ISO 9001:2015", "2015", "Quality management systems - Requirements", [rel("obsoletes", "ISO 9001:2008")]),
        row("ISO 14001:2004", "2004", "Environmental management systems", [rel("supersededBy", "ISO 14001:2015")]),
        // Production-shaped: no published date -> documents_search.year is
        // NULL (the corpus-wide state); edition order must come from the
        // key's trailing year, not the column.
        row("ISO 99999:2018", "", "Yearless edition"),
        row("ISO 99999:2021", "", "Yearless edition, newer"),
      ],
      blobs: {},
    }),
  }));
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, relTargetSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
  }
  const res = await seed();
  if (res.status !== 200) console.log("SEED FAILED:", res.status, await res.text());
  expect(res.status).toBe(200);
});

function validate(body: unknown, query = ""): Promise<Response> {
  return SELF.fetch(new Request(`http://localhost/v3/validate${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function one(reference: string, extra: Record<string, unknown> = {}) {
  const res = await validate({ references: [reference], ...extra });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { results: any[] };
  return body.results[0];
}

// --- pure helpers ---------------------------------------------------------

describe("reference splitting", () => {
  it("strips list markers and keeps the text before the first comma", () => {
    expect(referenceId("[1] ISO 9001:2015, Quality management systems")).toBe("ISO 9001:2015");
    expect(referenceId("  - ISO 9001:2015")).toBe("ISO 9001:2015");
    expect(referenceId("* ISO 9001:2015")).toBe("ISO 9001:2015");
    expect(referenceId("12. ISO 9001:2015, Title")).toBe("ISO 9001:2015");
    expect(referenceId("(3) ISO 9001:2015")).toBe("ISO 9001:2015");
    expect(referenceId("ISO 9001:2015")).toBe("ISO 9001:2015");
  });

  it("gives one reference per non-empty line", () => {
    expect(splitReferences("ISO 9001:2015\n\n  \r\n[2] ISO 14001:2004, Env\n")).toEqual([
      "ISO 9001:2015",
      "[2] ISO 14001:2004, Env",
    ]);
  });
});

// --- POST /v3/validate ----------------------------------------------------

describe("POST /v3/validate", () => {
  it("passes a current, correctly cited edition", async () => {
    const r = await one("ISO 9001:2015");
    expect(r.verdict).toBe("ok");
    expect(r.reference).toBe("ISO 9001:2015");
    expect(r.checks.parsed.ok).toBe(true);
    expect(r.checks.resolved).toMatchObject({ ok: true, key: "ISO 9001:2015", flavor: "iso" });
    expect(r.checks.dated).toBe(true);
    expect(r.checks.current.ok).toBe(true);
    expect(r.checks.superseded.ok).toBe(true);
    expect(r.checks.cited.ok).toBe(true);
    expect(r.citation).toBeUndefined();
  });

  it("fails an edition that a newer one obsoletes (in-edge)", async () => {
    const r = await one("ISO 9001:2008");
    expect(r.verdict).toBe("error");
    expect(r.checks.current.ok).toBe(false);
    expect(r.checks.current.latest).toMatchObject({ key: "ISO 9001:2015" });
    expect(r.checks.superseded.ok).toBe(false);
    expect(r.checks.superseded.by).toEqual([
      { relation: "obsoletes", direction: "in", key: "ISO 9001:2015", docid: "ISO 9001:2015" },
    ]);
  });

  it("fails an edition whose record names its successor (out-edge)", async () => {
    const r = await one("ISO 14001:2004");
    expect(r.verdict).toBe("error");
    expect(r.checks.current.ok).toBe(true);
    expect(r.checks.superseded.by).toEqual([
      { relation: "supersededBy", direction: "out", key: null, docid: "ISO 14001:2015" },
    ]);
  });

  it("fails an identifier the index does not hold", async () => {
    const r = await one("ISO 99999:2020");
    expect(r.verdict).toBe("error");
    expect(r.checks.parsed.ok).toBe(true);
    expect(r.checks.resolved.ok).toBe(false);
    expect(r.messages.join(" ")).toMatch(/not found/i);
  });

  it("fails a string that neither parses nor resolves", async () => {
    const r = await one("Some random words");
    expect(r.verdict).toBe("error");
    expect(r.checks.parsed.ok).toBe(false);
    expect(r.checks.resolved.ok).toBe(false);
  });

  // Undated references are legitimate citation practice: they mean the
  // current edition, so the validator checks the newest held edition and
  // stays ok unless that edition itself has a problem.
  it("lists the editions stored under the pubid undated key (#188)", async () => {
    await insertLaneRow(env.DB, {
      key: "JIS B 0001:2019/AMD 1:2021", flavor: "jis", year: 2021,
      norm: "JISB0001:2019/AMD1:2021", undated: "JISB0001/AMD1", allParts: "JISB0001/AMD1",
    });
    const r = await one("JIS B 0001/AMENDMENT 1");
    expect(r.checks.resolved.alternatives).toEqual(["JIS B 0001:2019/AMD 1:2021"]);
  });

  it("validates the current edition for an undated reference", async () => {
    const r = await one("ISO 9001");
    expect(r.verdict).toBe("ok");
    expect(r.checks.dated).toBeNull();
    expect(r.checks.resolved).toMatchObject({ ok: true, key: "ISO 9001:2015", alternatives: ["ISO 9001:2015", "ISO 9001:2008"] });
    expect(r.checks.current).toMatchObject({ ok: true, latest: null });
    expect(r.checks.cited).toMatchObject({ ok: true, expected: "ISO 9001:2015" });
    expect(r.messages.join(" ")).toMatch(/undated reference: the current edition is ISO 9001:2015/);
  });

  it("renders the current edition's citation for an undated reference", async () => {
    const r = await one("ISO 9001", { style: "bibtex" });
    expect(r.citation).toMatch(/^@/);
    expect(r.citation).toContain("9001");
  });

  it("fails an undated reference with no edition in the Index", async () => {
    const r = await one("ISO 98888");
    expect(r.verdict).toBe("error");
    expect(r.checks.dated).toBe(false);
    expect(r.checks.resolved.alternatives).toEqual([]);
  });

  it("orders yearless editions by the key's trailing year", async () => {
    const r = await one("ISO 99999");
    expect(r.verdict).toBe("ok");
    expect(r.checks.resolved.key).toBe("ISO 99999:2021");
    expect(r.checks.resolved.alternatives).toEqual(["ISO 99999:2021", "ISO 99999:2018"]);
    expect(r.messages.join(" ")).toMatch(/the current edition is ISO 99999:2021/);
  });

  describe("SAE editions with a year-month stamp (#253)", () => {
    beforeAll(async () => {
      const editions = [
        ["SAE J1939_199912", 1999, "SAEJ1939"],
        ["SAE J1939_202306", 2023, "SAEJ1939"],
        ["SAE J3161", null, "SAEJ3161"],
        ["SAE J3161_202203", 2022, "SAEJ3161"],
      ] as const;
      for (const [key, year, undated] of editions) {
        await insertLaneRow(env.DB, { key, flavor: "sae", year, norm: key.replace(" ", ""), undated, allParts: undated });
      }
    });

    it("validates a dated reference against its own edition", async () => {
      const r = await one("SAE J1939_199912");
      expect(r.checks.dated).toBe(true);
      expect(r.checks.resolved.key).toBe("SAE J1939_199912");
      expect(r.checks.current).toMatchObject({ ok: false, latest: { key: "SAE J1939_202306" } });
    });

    it("finds no newer edition for the newest one", async () => {
      const r = await one("SAE J1939_202306");
      expect(r.verdict).toBe("ok");
      expect(r.checks.current).toMatchObject({ ok: true, latest: null });
    });

    it.each([
      ["SAE J1939", ["SAE J1939_202306", "SAE J1939_199912"]],
      ["SAE J3161", ["SAE J3161_202203", "SAE J3161"]],
    ])("validates the newest edition for the undated reference %s", async (reference, editions) => {
      const r = await one(reference);
      expect(r.checks.resolved).toMatchObject({ key: editions[0], alternatives: editions });
      expect(r.checks.current).toMatchObject({ ok: true, latest: null });
    });
  });

  it("fails a line that is only a list marker", async () => {
    const r = await one("[4]");
    expect(r.verdict).toBe("error");
    expect(r.reference).toBe("");
  });

  it("falls back to text when the references list is empty", async () => {
    const res = await validate({ references: [], text: "ISO 9001:2015" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summary: { total: number } };
    expect(body.summary.total).toBe(1);
  });

  it("warns when the form differs from the record's identifier", async () => {
    const r = await one("iso 9001:2015");
    expect(r.verdict).toBe("warning");
    expect(r.checks.resolved.key).toBe("ISO 9001:2015");
    expect(r.checks.cited).toEqual({ ok: false, expected: "ISO 9001:2015" });
  });

  it("renders the citation in the requested style", async () => {
    const r = await one("ISO 9001:2015", { style: "bibtex" });
    expect(r.citation).toMatch(/^@/);
    expect(r.citation).toContain("9001");
  });

  it("splits a text body and counts verdicts in the summary", async () => {
    const res = await validate({ text: "[1] ISO 9001:2015, Quality\n[2] ISO 9001:2008, Quality\n\n[3] ISO 9001" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summary: Record<string, number>; results: any[] };
    expect(body.results.map((r) => r.input)).toEqual([
      "[1] ISO 9001:2015, Quality",
      "[2] ISO 9001:2008, Quality",
      "[3] ISO 9001",
    ]);
    // [3] ISO 9001 is undated: it validates as the current edition → ok.
    expect(body.summary).toEqual({ total: 3, ok: 2, warning: 0, error: 1 });
  });

  it("returns a markdown report on format=markdown", async () => {
    const res = await validate({ references: ["ISO 9001:2008"] }, "?format=markdown");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/markdown/);
    const text = await res.text();
    expect(text).toContain("| ISO 9001:2008 |");
    expect(text).toContain("error");
  });

  it("rejects a body without references or text", async () => {
    const res = await validate({});
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toMatch(/problem\+json/);
  });

  it("rejects an unknown style", async () => {
    const res = await validate({ references: ["ISO 9001:2015"], style: "harvard" });
    expect(res.status).toBe(422);
  });

  it("rejects more than the reference limit", async () => {
    const references = Array.from({ length: MAX_REFERENCES + 1 }, () => "ISO 9001:2015");
    const res = await validate({ references });
    expect(res.status).toBe(422);
  });
});
