import { beforeAll, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import otherTitlesSql from "../migrations/0025_documents_search_other_titles.sql?raw";
import otherTitlesFtsSql from "../migrations/0027_documents_search_other_titles_fts.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import trigramSql from "../migrations/0013_documents_search_trigram.sql?raw";
import latencySql from "../migrations/0017_query_latency_indexes.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import realizationsDigestSql from "../migrations/0026_document_realizations_digest.sql?raw";
import storeProtocolSql from "../migrations/0020_store_protocol.sql?raw";
import { splitSqlStatements } from "./split-sql";
import {
  isSecondaryRealization,
  pageRealizationFlavorsByKey,
  primaryPublisherFlavor,
  realizationFlavorsColumn,
  realizationFlavorsOf,
  workBaseAndYear,
} from "../src/lib/realizations";
import { keywordLaneSql, trigramLaneSql } from "../src/lib/search2";
import { PhaseTimings } from "../src/lib/timing";

function auth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

async function ingest(
  flavor: string,
  rows: { key: string; file: string; data: Record<string, unknown>; keys: string[] }[],
  aliasKeys: { key: string; document: string }[] = [],
) {
  const res = await SELF.fetch(
    `http://localhost/admin/ingest-v2/${flavor}`,
    auth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flavor,
        repo: `relaton/relaton-data-${flavor}`,
        final: true,
        relatonVersion: "3.1.51",
        rows,
        aliasKeys,
        blobs: {},
      }),
    }),
  );
  expect(res.status).toBe(200);
  await res.text();
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, latencySql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }

  // 1. ISO ingests ISO/IEC 27001:2013 (with undated alias ISO/IEC 27001) and ISO/IEC DIR 1
  await ingest(
    "iso",
    [
      {
        key: "ISO/IEC 27001:2013",
        file: "data/iso-iec-27001-2013.yaml",
        data: {
          doctype: "standard",
          docidentifier: [{ content: "ISO/IEC 27001:2013", type: "ISO", primary: true }],
          title: [{ content: "Information technology — Security techniques — ISO edition", type: "main", language: ["en"] }],
          date: [{ type: "published", on: "2013-10-01" }],
          link: [{ content: "https://www.iso.org/standard/54534.html", type: "src" }],
        },
        keys: ["ISO/IEC27001:2013", "ISO/IEC27001"],
      },
      {
        key: "ISO/IEC DIR 1",
        file: "static/iso-iec-dir-1.yaml",
        data: {
          doctype: "standard",
          docidentifier: [{ content: "ISO/IEC DIR 1 (ISO)", type: "ISO", primary: true }],
          title: [{ content: "ISO/IEC Directives, Part 1 (ISO Supplement)", type: "main", language: ["en"] }],
          date: [{ type: "published", on: "2024-05-01" }],
        },
        keys: ["ISO/IECDIR1", "ISO/IECDIR1(ISO)"],
      },
    ],
    [{ key: "ISO/IEC27001", document: "ISO/IEC 27001:2013" }],
  );

  // 2. IEC ingests BOTH ISO/IEC 27001:2013 (after ISO) AND ISO/IEC DIR 1 (IEC edition)
  //    AND ISO/IEC 27002:2022 (before ISO — reverse ingest order test)
  await ingest("iec", [
    {
      key: "ISO/IEC 27001:2013",
      file: "data/iec-iso-iec-27001-2013.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC 27001:2013", type: "IEC", primary: true }],
        title: [{ content: "Information technology — Security techniques — IEC edition", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2013-10-01" }],
        link: [{ content: "https://webstore.iec.ch/publication/11276", type: "src" }],
      },
      keys: ["ISO/IEC27001:2013"],
    },
    {
      key: "ISO/IEC DIR 1",
      file: "data/iec-iso-iec-dir-1.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC DIR 1 (IEC)", type: "IEC", primary: true }],
        title: [{ content: "ISO/IEC Directives, Part 1 (IEC Supplement)", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2024-05-01" }],
      },
      keys: ["ISO/IECDIR1", "ISO/IECDIR1(IEC)"],
    },
    {
      key: "ISO/IEC 27002:2022",
      file: "data/iec-iso-iec-27002-2022.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC 27002:2022", type: "IEC", primary: true }],
        title: [{ content: "Information security controls — IEC edition", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2022-02-01" }],
      },
      keys: ["ISO/IEC27002:2022"],
    },
  ]);

  // 3. BSI also sells ISO/IEC 27001:2013 — must NOT steal from ISO either.
  await ingest("bsi", [
    {
      key: "ISO/IEC 27001:2013",
      file: "data/bsi-iso-iec-27001-2013.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC 27001:2013", type: "BSI", primary: true }],
        title: [{ content: "Information technology — Security techniques — BSI catalogue", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2013-10-01" }],
      },
      keys: ["ISO/IEC27001:2013"],
    },
  ]);

  // 4. ISO later ingests ISO/IEC 27002:2022 — ISO promotes to primary while IEC's stays.
  await ingest("iso", [
    {
      key: "ISO/IEC 27001:2013",
      file: "data/iso-iec-27001-2013.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC 27001:2013", type: "ISO", primary: true }],
        title: [{ content: "Information technology — Security techniques — ISO edition", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2013-10-01" }],
        link: [{ content: "https://www.iso.org/standard/54534.html", type: "src" }],
      },
      keys: ["ISO/IEC27001:2013", "ISO/IEC27001"],
    },
    {
      key: "ISO/IEC DIR 1",
      file: "static/iso-iec-dir-1.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC DIR 1 (ISO)", type: "ISO", primary: true }],
        title: [{ content: "ISO/IEC Directives, Part 1 (ISO Supplement)", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2024-05-01" }],
      },
      keys: ["ISO/IECDIR1", "ISO/IECDIR1(ISO)"],
    },
    {
      key: "ISO/IEC 27002:2022",
      file: "data/iso-iec-27002-2022.yaml",
      data: {
        doctype: "standard",
        docidentifier: [{ content: "ISO/IEC 27002:2022", type: "ISO", primary: true }],
        title: [{ content: "Information security controls — ISO edition", type: "main", language: ["en"] }],
        date: [{ type: "published", on: "2022-02-01" }],
      },
      keys: ["ISO/IEC27002:2022"],
    },
  ]);
});

describe("ISO 690 primary publisher precedence (#241)", () => {
  it("picks the first-named co-publisher per ISO 690:2021 clause 8.11.2.2", () => {
    expect(primaryPublisherFlavor("ISO/IEC 27001:2013")).toBe("iso");
    expect(primaryPublisherFlavor("IEC/ISO 80000-1")).toBe("iec");
    expect(primaryPublisherFlavor("BS ISO/IEC 27001:2013")).toBe("bsi");
    expect(isSecondaryRealization("ISO/IEC 27001:2013", "iso")).toBe(false);
    expect(isSecondaryRealization("ISO/IEC 27001:2013", "iec")).toBe(true);
    expect(isSecondaryRealization("ISO/IEC 27001:2013", "bsi")).toBe(true);
    expect(isSecondaryRealization("BS ISO/IEC 27001:2013", "bsi")).toBe(false);
  });

  it("gives a resold publisher's designation to the publisher it resells (#4)", () => {
    // BSI resells other publishers' standards under the publisher's own
    // designation (relaton-data-bsi#4): the reseller's row is a secondary
    // realization of the publisher's Work, never its owner.
    expect(primaryPublisherFlavor("ASTM D5585 - 21")).toBe("astm");
    expect(primaryPublisherFlavor("ASME B5.50-2015")).toBe("asme");
    expect(primaryPublisherFlavor("AAMI TIR30:2011 (2016)")).toBe("aami");
    expect(primaryPublisherFlavor("EN 13306:2016")).toBe("cen");
    expect(primaryPublisherFlavor("CISPR 11:2024 CMV")).toBe("iec");
    expect(isSecondaryRealization("ASTM D5585 - 21", "bsi")).toBe(true);
    expect(isSecondaryRealization("ASTM D5585 - 21", "astm")).toBe(false);
    expect(isSecondaryRealization("AAMI TIR30:2011 (2016)", "aami")).toBe(false);
    expect(isSecondaryRealization("ANSI/AAMI/ISO 14117:2019/(R)2025", "bsi")).toBe(true);
    expect(isSecondaryRealization("CISPR 11:2024 CMV", "iec")).toBe(false);
  });
});

describe("One Work, multiple publisher realizations (#241)", () => {
  it("keeps ISO as primary on ISO/IEC 27001:2013 after IEC and BSI ingest, and preserves all 3 realizations", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%2027001%3A2013");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Flavor")).toBe("iso");
    expect(res.headers.get("X-Relaton-Realizations")).toBe("iso,bsi,iec");
    expect(res.headers.get("Link")).toContain('?flavor=iec>; rel="alternate"');
    const body = await res.json<{ link: { content: string }[] }>();
    expect(body.link[0]!.content).toBe("https://www.iso.org/standard/54534.html");

    const iecRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%2027001%3A2013?flavor=iec");
    expect(iecRes.status).toBe(200);
    expect(iecRes.headers.get("X-Relaton-Flavor")).toBe("iec");
    const iecBody = await iecRes.json<{ link: { content: string }[] }>();
    expect(iecBody.link[0]!.content).toBe("https://webstore.iec.ch/publication/11276");

    const bsiRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%2027001%3A2013?flavor=bsi");
    expect(bsiRes.status).toBe(200);
    expect(bsiRes.headers.get("X-Relaton-Flavor")).toBe("bsi");

    const missing = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%2027001%3A2013?flavor=ietf");
    expect(missing.status).toBe(404);
  });

  it("keeps undated copublished alias ISO/IEC 27001 serving after IEC and BSI ingest", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%2027001");
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Relaton-Flavor")).toBe("iso");
    expect(res.headers.get("X-Relaton-Realizations")).toBe("iso,bsi,iec");
  });

  it("promotes ISO to primary when ISO ingests after IEC while preserving IEC realization", async () => {
    const res = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%2027002%3A2022/realizations");
    expect(res.status).toBe(200);
    const body = await res.json<{ work: string; primary_flavor: string; count: number; realizations: { flavor: string; primary: boolean }[] }>();
    expect(body.work).toBe("ISO/IEC 27002:2022");
    expect(body.primary_flavor).toBe("iso");
    expect(body.count).toBe(2);
    expect(body.realizations.map((r) => [r.flavor, r.primary])).toEqual([
      ["iso", true],
      ["iec", false],
    ]);
  });

  it("resolves publisher-qualified references ISO/IEC DIR 1 (IEC) vs ISO/IEC DIR 1 (ISO) to their exact realizations", async () => {
    const iecRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%20DIR%201%20(IEC)");
    expect(iecRes.status).toBe(200);
    expect(iecRes.headers.get("X-Relaton-Flavor")).toBe("iec");
    expect(iecRes.headers.get("X-Relaton-Realizations")).toBe("iec,iso");
    const iecBody = await iecRes.json<{ title: { content: string }[] }>();
    expect(iecBody.title[0]!.content).toContain("IEC Supplement");

    const isoRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%20DIR%201%20(ISO)");
    expect(isoRes.status).toBe(200);
    expect(isoRes.headers.get("X-Relaton-Flavor")).toBe("iso");
    const isoBody = await isoRes.json<{ title: { content: string }[] }>();
    expect(isoBody.title[0]!.content).toContain("ISO Supplement");

    const listRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%20DIR%201/realizations");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json<{ count: number; realizations: { flavor: string; docid: string }[] }>();
    expect(listBody.count).toBe(2);
    expect(listBody.realizations.map((r) => [r.flavor, r.docid])).toEqual([
      ["iso", "ISO/IEC DIR 1 (ISO)"],
      ["iec", "ISO/IEC DIR 1 (IEC)"],
    ]);
  });

  it("returns ONE document in /v3/resolve and /v3/search with realizations listed", async () => {
    const resolveRes = await SELF.fetch("http://localhost/v3/resolve?q=ISO%2FIEC%2027001%3A2013");
    expect(resolveRes.status).toBe(200);
    const resolveBody = await resolveRes.json<{ candidates: { key: string; flavor: string; realizations?: string[] }[] }>();
    const matches = resolveBody.candidates.filter((c) => c.key === "ISO/IEC 27001:2013");
    expect(matches).toHaveLength(1);
    expect(matches[0]!.flavor).toBe("iso");
    expect(matches[0]!.realizations).toEqual(["iso", "bsi", "iec"]);

    const searchRes = await SELF.fetch("http://localhost/v3/search?q=ISO%2FIEC%2027001%3A2013");
    expect(searchRes.status).toBe(200);
    const searchBody = await searchRes.json<{ items: { key: string; flavor: string; realizations?: string[] }[] }>();
    const sMatches = searchBody.items.filter((c) => c.key === "ISO/IEC 27001:2013");
    expect(sMatches).toHaveLength(1);
    expect(sMatches[0]!.realizations).toEqual(["iso", "bsi", "iec"]);
  });

  it("keeps IEC flavor key listings and doc_count inclusive of copublished realizations", async () => {
    const keysRes = await SELF.fetch("http://localhost/v3/documents/keys?flavor=iec");
    expect(keysRes.status).toBe(200);
    const keysBody = await keysRes.json<{ keys: string[]; total: number }>();
    expect(keysBody.keys).toContain("ISO/IEC 27001:2013");
    expect(keysBody.keys).toContain("ISO/IEC 27002:2022");
    expect(keysBody.keys).toContain("ISO/IEC DIR 1");
    expect(keysBody.total).toBe(3);
  });

  it("groups cross-dataset root-document siblings under one Work (#245)", async () => {
    expect(workBaseAndYear("ISO/IEC DIR 1")).toEqual({ base: "ISO/IEC DIR 1", year: null, isVariant: false });
    expect(workBaseAndYear("ISO/IEC DIR 1 IEC SUP")).toEqual({ base: "ISO/IEC DIR 1", year: null, isVariant: true });
    expect(workBaseAndYear("ISO/IEC DIR 1 + IEC SUP:2023")).toEqual({ base: "ISO/IEC DIR 1", year: "2023", isVariant: true });
    expect(workBaseAndYear("ISO 9001:2015")).toBeNull();

    // Separate dataset keys (the live DIR 1 shape): ISO ingests ISO/IEC DIR 2,
    // IEC ingests ISO/IEC DIR 2 IEC SUP under its own key.
    await ingest("iso", [
      {
        key: "ISO/IEC DIR 2",
        file: "static/iso-iec-dir-2.yaml",
        data: {
          doctype: "standard",
          docidentifier: [{ content: "ISO/IEC DIR 2", type: "ISO", primary: true }],
          title: [{ content: "ISO/IEC Directives, Part 2 — ISO edition", type: "main", language: ["en"] }],
        },
        keys: ["ISO/IECDIR2"],
      },
    ]);
    await ingest("iec", [
      {
        key: "ISO/IEC DIR 2 IEC SUP",
        file: "data/iec-iso-iec-dir-2-iec-sup.yaml",
        data: {
          doctype: "standard",
          docidentifier: [{ content: "ISO/IEC DIR 2 IEC SUP", type: "IEC", primary: true }],
          title: [{ content: "ISO/IEC Directives, Part 2 — IEC edition", type: "main", language: ["en"] }],
        },
        keys: ["ISO/IECDIR2IECSUP"],
      },
    ]);

    const listRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%20DIR%202/realizations");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json<{ count: number; realizations: { flavor: string; key: string; primary: boolean }[] }>();
    expect(listBody.count).toBe(2);
    expect(listBody.realizations.map((r) => [r.flavor, r.key, r.primary])).toEqual([
      ["iso", "ISO/IEC DIR 2", true],
      ["iec", "ISO/IEC DIR 2 IEC SUP", false],
    ]);

    const docRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%20DIR%202");
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get("X-Relaton-Realizations")).toBe("iso,iec");
    expect(docRes.headers.get("Link")).toContain("/v3/documents/ISO%2FIEC%20DIR%202%20IEC%20SUP?flavor=iec");

    const iecRes = await SELF.fetch("http://localhost/v3/documents/ISO%2FIEC%20DIR%202?flavor=iec");
    expect(iecRes.status).toBe(200);
    expect(iecRes.headers.get("X-Relaton-Flavor")).toBe("iec");
    const iecBody = await iecRes.json<{ title: { content: string }[] }>();
    expect(iecBody.title[0]!.content).toContain("IEC edition");

    const resolveRes = await SELF.fetch("http://localhost/v3/resolve?q=ISO%2FIEC%20DIR%202");
    expect(resolveRes.status).toBe(200);
    const resolveBody = await resolveRes.json<{ candidates: { key: string; realizations?: string[] }[] }>();
    const dir2 = resolveBody.candidates.find((c) => c.key === "ISO/IEC DIR 2");
    expect(dir2?.realizations).toEqual(["iso", "iec"]);

    const searchRes = await SELF.fetch("http://localhost/v3/search?q=ISO%2FIEC%20DIR%202");
    expect(searchRes.status).toBe(200);
    const searchBody = await searchRes.json<{ items: { key: string; flavor: string; realizations?: string[] }[] }>();
    const searchDir2 = searchBody.items.find((c) => c.key === "ISO/IEC DIR 2");
    expect(searchDir2?.realizations).toEqual(["iso", "iec"]);
  });
});

describe("pageRealizationFlavorsByKey: the /v3/search realization fold (relaton-api-js#359)", () => {
  // The lane statements carry each candidate row's stored realization
  // flavours (realizationFlavorsColumn) in the same wave as the row, so the
  // page lookup only queries D1 for a co-published Work key's cross-dataset
  // siblings or for a key whose row did not carry the column.
  const rowsRead = async (run: (timings: PhaseTimings) => Promise<unknown>): Promise<{ rows: number; timings: PhaseTimings }> => {
    const timings = new PhaseTimings();
    await run(timings);
    return { rows: timings.totals().rowsRead, timings };
  };

  it("answers a page of ordinary keys from the prefetched flavours alone", async () => {
    const { rows } = await rowsRead(() => pageRealizationFlavorsByKey(
      env.DB,
      [{ key: "XSF P1", flavor: "xsf" }],
      new Map([["XSF P1", "xsf"]]),
    ));
    expect(rows).toBe(0);
  });

  it("returns the prefetched multi-flavour list primary first", async () => {
    const out = await pageRealizationFlavorsByKey(
      env.DB,
      [{ key: "XSF P2", flavor: "iso" }],
      new Map([["XSF P2", "bsi,iec,iso"]]),
    );
    expect(out.get("XSF P2")).toEqual(["iso", "bsi", "iec"]);
  });

  it("returns only keys with more than one realization", async () => {
    const out = await pageRealizationFlavorsByKey(
      env.DB,
      [{ key: "XSF P3", flavor: "xsf" }, { key: "XSF P4", flavor: "xsf" }],
      new Map<string, string | null>([["XSF P3", "xsf"], ["XSF P4", null]]),
    );
    expect(out.size).toBe(0);
  });

  it("falls back to the exact document_realizations lookup for a key whose row did not carry the column", async () => {
    const prefetched = new Map<string, string | null | undefined>([["ISO/IEC 27001:2013", undefined]]);
    const timings = new PhaseTimings();
    const out = await pageRealizationFlavorsByKey(env.DB, [{ key: "ISO/IEC 27001:2013", flavor: "iso" }], prefetched, timings);
    expect(out.get("ISO/IEC 27001:2013")).toEqual(["iso", "bsi", "iec"]);
    expect(timings.totals().rowsRead).toBeGreaterThan(0);
  });

  it("looks up cross-dataset siblings only for co-published Work keys", async () => {
    const prefetched = new Map<string, string | null | undefined>([["ISO/IEC DIR 2", null]]);
    const timings = new PhaseTimings();
    const out = await pageRealizationFlavorsByKey(env.DB, [{ key: "ISO/IEC DIR 2", flavor: "iso" }], prefetched, timings);
    expect(out.get("ISO/IEC DIR 2")).toEqual(["iso", "iec"]);
    expect(timings.totals().rowsRead).toBeGreaterThan(0);
  });

  it("reads the stored realization flavours in every search lane statement", () => {
    for (const sql of [
      keywordLaneSql("", 100),
      keywordLaneSql(" AND s0.flavor = ?", 100),
      trigramLaneSql("", 100),
      trigramLaneSql(" AND s0.flavor = ?", 100),
    ]) {
      expect(sql).toContain("AS realization_flavors");
    }
    expect(realizationFlavorsColumn("s")).toContain("r.key = s.key");
    expect(realizationFlavorsOf("iso,bsi")).toEqual(["iso", "bsi"]);
    expect(realizationFlavorsOf(null)).toEqual([]);
    expect(realizationFlavorsOf("")).toEqual([]);
  });
});
