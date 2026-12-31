import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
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
import { workerLaneKeys } from "../src/pubid/lanes";
import { findDocument } from "../src/lib/search2";
import { validateReferences } from "../src/lib/validate";

const storedKeys = workerLaneKeys();

async function applySchema(sql: string) {
  await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
}

async function insertStored(key: string, flavor: string, year: number) {
  const keys = await storedKeys(key, flavor);
  await insertLaneRow(env.DB, { key, flavor, year, norm: keys.dated, undated: keys.undated, allParts: keys.all_parts });
}

async function validateOne(reference: string) {
  const report = await validateReferences(env.DB, [reference], env.BUCKET);
  return report.results[0]!;
}

beforeAll(async () => {
  for (const sql of [schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, relTargetSql, realizationsSql, realizationsDigestSql, storeProtocolSql]) {
    await applySchema(sql);
  }
  await insertStored("EN 13250:2000/A1:2005", "cen_cenelec", 2005);
  await insertStored("EN 13250:2014/A1:2018", "cen_cenelec", 2018);
  await insertStored("EN 13250:2014/A1:2018/AC:2023", "cen_cenelec", 2023);
  await insertStored("EN 13250:2014/A10:2024", "cen_cenelec", 2024);
  await insertStored("BS 7671:2018+A1:2020", "bsi", 2020);
  await insertStored("BS 7671:2018+A2:2022", "bsi", 2022);
  await insertStored("EVS 807:2016+A1+A2:2022", "evs", 2022);
}, 120_000);

describe("a supplement query with no supplement year (#188, Ruby exclude(:year, :supplement_year))", { timeout: 60_000 }, () => {
  it("stores the supplement year in the undated key", async () => {
    expect((await storedKeys("EN 13250:2000/A1:2005", "cen_cenelec")).undated).toBe("EN13250/A1:2005");
  });

  it("finds the newest EN amendment, not its corrigendum or a later amendment number", async () => {
    expect((await findDocument(env.DB, { code: "EN 13250/A1" }))?.key).toBe("EN 13250:2014/A1:2018");
  });

  it("finds the BS amendment with the same number", async () => {
    expect((await findDocument(env.DB, { code: "BS 7671+A2" }))?.key).toBe("BS 7671:2018+A2:2022");
  });

  it("finds the EVS consolidated supplements", async () => {
    expect((await findDocument(env.DB, { code: "EVS 807+A1+A2" }))?.key).toBe("EVS 807:2016+A1+A2:2022");
  });

  it("still finds a supplement query with its supplement year exactly", async () => {
    expect((await findDocument(env.DB, { code: "EN 13250:2000/A1:2005" }))?.key).toBe("EN 13250:2000/A1:2005");
  });

  it("validates an undated EN amendment against its newest edition", async () => {
    const result = await validateOne("EN 13250/A1");
    expect(result.verdict).not.toBe("error");
    expect(result.checks.resolved.alternatives).toEqual(["EN 13250:2014/A1:2018", "EN 13250:2000/A1:2005"]);
    expect(result.checks.resolved.key).toBe("EN 13250:2014/A1:2018");
  });

  it("reports a newer edition of a dated EN amendment", async () => {
    const result = await validateOne("EN 13250:2000/A1:2005");
    expect(result.checks.current.latest?.key).toBe("EN 13250:2014/A1:2018");
  });
});
