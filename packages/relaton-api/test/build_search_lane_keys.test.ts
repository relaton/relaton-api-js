import { beforeAll, describe, expect, it } from "vitest";
import { SELF, createExecutionContext, env } from "cloudflare:test";
import schemaSql from "../migrations/0001_init.sql?raw";
import storageV2Sql from "../migrations/0007_storage_v2.sql?raw";
import searchV2Sql from "../migrations/0009_documents_search.sql?raw";
import dropV1Sql from "../migrations/0010_drop_v1_tables.sql?raw";
import realizationsSql from "../migrations/0018_document_realizations.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { createRelatonApi } from "../src/index";
import { deriveLegacyKeys } from "../src/pubid/keys";

const TOKEN = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;

function auth(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${TOKEN}` } };
}

async function applySchema(sql: string) {
  await env.DB.batch(splitSqlStatements(sql).map((s) => env.DB.prepare(s)));
}

interface StoredKeys {
  norm: string;
  undated_norm: string;
  allparts_norm: string;
}

async function storedKeys(key: string): Promise<StoredKeys | null> {
  return env.DB.prepare("SELECT norm, undated_norm, allparts_norm FROM documents_search WHERE key = ?1")
    .bind(key).first<StoredKeys>();
}

async function setStoredKeys(key: string, keys: StoredKeys) {
  await env.DB.prepare("UPDATE documents_search SET norm = ?2, undated_norm = ?3, allparts_norm = ?4 WHERE key = ?1")
    .bind(key, keys.norm, keys.undated_norm, keys.allparts_norm).run();
}

function record(key: string, docid: string) {
  return {
    key,
    file: `data/${key.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}.yaml`,
    data: { docidentifier: [{ content: docid, primary: true }], title: [{ content: key, type: "main", language: ["en"] }] },
    keys: [key.replace(/\s+/g, "")],
  };
}

async function ingest(flavor: string, rows: ReturnType<typeof record>[]) {
  const res = await SELF.fetch(`http://localhost/admin/ingest-v2/${flavor}`, auth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ flavor, repo: `relaton/relaton-data-${flavor}`, rows, blobs: {} }),
  }));
  expect(res.status).toBe(200);
}

function buildSearch(query: string) {
  return SELF.fetch(`http://localhost/admin/build-search?${query}`, auth({ method: "POST" }));
}

const legacyOf = (docid: string): StoredKeys => {
  const keys = deriveLegacyKeys(docid);
  return { norm: keys.norm, undated_norm: keys.undated, allparts_norm: keys.allparts };
};

beforeAll(async () => {
  await applySchema(schemaSql);
  await applySchema(storageV2Sql);
  await applySchema(searchV2Sql);
  await applySchema(dropV1Sql);
  await applySchema(realizationsSql);
  await ingest("iso", [record("ISO 19115:2003", "ISO 19115:2003")]);
  await ingest("3gpp", [record("3GPP TR 21.905:REL-10/10.0.0", "3GPP TR 21.905:REL-10/10.0.0")]);
  await ingest("ietf", [record("RFC 2045", "RFC 2045")]);
});

describe("lane keys of the write paths (#188 PR B)", { timeout: 60_000 }, () => {
  it("ingest writes the pubid lane keys", async () => {
    expect(await storedKeys("ISO 19115:2003")).toEqual({
      norm: "ISO19115:2003", undated_norm: "ISO19115", allparts_norm: "ISO19115",
    });
    expect(await storedKeys("RFC 2045")).toMatchObject({ undated_norm: "RFC2045" });
    expect(await storedKeys("3GPP TR 21.905:REL-10/10.0.0")).toMatchObject({ norm: "3GPPTR21.905:REL-10/10.0.0" });
  });

  it("build-search writes the same keys as ingest", async () => {
    const keys = ["ISO 19115:2003", "3GPP TR 21.905:REL-10/10.0.0", "RFC 2045"];
    const ingested = await Promise.all(keys.map(storedKeys));
    for (const key of keys) await setStoredKeys(key, legacyOf(key));

    const res = await buildSearch("limit=500");
    expect(res.status).toBe(200);
    expect(await Promise.all(keys.map(storedKeys))).toEqual(ingested);
  });

  it("build-search with LANE_KEYS=legacy writes the deriveLegacyKeys keys", async () => {
    const { app } = createRelatonApi({ name: "api.relaton.org" });
    const res = await app.fetch(
      new Request("http://localhost/admin/build-search?limit=500", auth({ method: "POST" })),
      { ...env, LANE_KEYS: "legacy" },
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(await storedKeys("ISO 19115:2003")).toEqual(legacyOf("ISO 19115:2003"));
    expect(await storedKeys("ISO 19115:2003")).toMatchObject({ undated_norm: "ISO5" });

    expect((await buildSearch("limit=500")).status).toBe(200);
    expect(await storedKeys("ISO 19115:2003")).toMatchObject({ undated_norm: "ISO19115" });
  });

  describe("dry_run=1", () => {
    it("counts the keys that change by flavor and column and writes nothing", async () => {
      await setStoredKeys("ISO 19115:2003", legacyOf("ISO 19115:2003"));
      const before = await storedKeys("ISO 19115:2003");

      const res = await buildSearch("limit=500&dry_run=1");
      expect(res.status).toBe(200);
      const body = await res.json<{
        dryRun: boolean;
        scanned: number;
        nextCursor: string | null;
        changed: Record<string, { rows: number; norm: number; undated_norm: number; allparts_norm: number }>;
        samples: { key: string; flavor: string; column: string; stored: string | null; derived: string }[];
      }>();

      expect(body.dryRun).toBe(true);
      expect(body.scanned).toBe(3);
      expect(body.nextCursor).toBeNull();
      expect(body.changed).toEqual({ iso: { rows: 1, norm: 0, undated_norm: 1, allparts_norm: 1 } });
      expect(body.samples).toContainEqual({
        key: "ISO 19115:2003", flavor: "iso", column: "undated_norm", stored: "ISO5", derived: "ISO19115",
      });
      expect(await storedKeys("ISO 19115:2003")).toEqual(before);
    });

    it("counts a document with no search row as changed in every column", async () => {
      await env.DB.prepare("DELETE FROM documents_search WHERE key = 'RFC 2045'").run();
      const body = await (await buildSearch("limit=500&dry_run=1")).json<{ changed: Record<string, unknown> }>();
      expect(body.changed.ietf).toEqual({ rows: 1, norm: 1, undated_norm: 1, allparts_norm: 1 });
      expect(await storedKeys("RFC 2045")).toBeNull();
    });
  });
});
