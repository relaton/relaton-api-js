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
import { splitSqlStatements } from "./split-sql";
import { IMPORT_PROBLEM_TYPE, IMPORT_RETRY_AFTER_SECONDS, isImportError, isOverloadError, isRetryableReadError, overloadProblem, retryableReadProblem } from "../src/lib/import_status";

// relaton-api-js#190: during a D1 import window every read route fails
// with the import marker. The stopgap contract: /v3/status reports the
// state, and the error path answers 503 + Retry-After with a problem
// document — consumers (the MCP server, the site islands) back off
// instead of reading the window as an outage. Burst overloads (the
// 10-second CPU budget) read the same to consumers, so they share the
// classification with their own problem type.

beforeAll(async () => {
  const statements = [
    schemaSql,
    storageV2Sql,
    searchV2Sql,
    otherTitlesSql, otherTitlesFtsSql,
    dropV1Sql,
    trigramSql,
    realizationsSql, realizationsDigestSql,
  ].flatMap((sql) => splitSqlStatements(sql));
  await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
});

describe("import-error classifier", () => {
  it("recognizes the live import marker", () => {
    expect(isImportError("Internal server error: D1_ERROR: Currently processing a long-running import.")).toBe(true);
  });

  it("recognizes the in-progress wording variant", () => {
    expect(isImportError("D1_ERROR: import is in progress")).toBe(true);
  });

  it("does not claim ordinary failures", () => {
    expect(isImportError("no such table: documents_search")).toBe(false);
    expect(isImportError("Network connection lost")).toBe(false);
    expect(isImportError("")).toBe(false);
  });
});

describe("overload classifier", () => {
  it("recognizes the live burst wording", () => {
    expect(isOverloadError("Internal server error: D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.")).toBe(true);
  });

  it("recognizes the budget wording alone", () => {
    expect(isOverloadError("D1_ERROR: Too many resources consumed within a 10 second window")).toBe(true);
  });

  it("keeps imports and overloads distinct but both retryable", () => {
    const imp = "D1_ERROR: Currently processing a long-running import.";
    const over = "D1_ERROR: D1 DB is overloaded";
    expect(isRetryableReadError(imp)).toBe(true);
    expect(isRetryableReadError(over)).toBe(true);
    expect(isRetryableReadError("no such table")).toBe(false);
    // Each carries its own problem type.
    expect(retryableReadProblem(imp).type).toBe(IMPORT_PROBLEM_TYPE);
    expect(retryableReadProblem(over).type).not.toBe(IMPORT_PROBLEM_TYPE);
    expect(overloadProblem().type).toContain("/problems/overloaded");
  });
});

describe("GET /v3/status", () => {
  it("answers ok with the release when reads are servable", async () => {
    const res = await SELF.fetch("https://localhost/v3/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string };
    expect(body.status).toBe("ok");
    expect(body.service).toBe("relaton-api");
  });

  it("exposes the problem type constant the 503 carries", () => {
    // The 503 body shape is pinned here without needing to force a real
    // D1 import in the pool: the classifier test above pins when it fires.
    expect(IMPORT_PROBLEM_TYPE).toContain("/problems/importing");
    expect(IMPORT_RETRY_AFTER_SECONDS).toBeGreaterThan(0);
  });
});
