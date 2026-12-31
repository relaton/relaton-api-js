import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { docBodyKey, digestHex } from "../src/lib/doc_bodies";
import { digestOf } from "../src/lib/store_protocol";

// /admin/offload-realizations (relaton-api-js#370): puts each inline
// secondary realization body into the BUCKET under its digest and clears
// the inline copy (data = '', digest = …). The D1 binding and the bucket
// are faked.

interface InlineRow {
  rowid: number;
  key: string;
  flavor: string;
  data: string;
}

function envFor(rows: InlineRow[], probe: { rowid: number } | null = null) {
  const stats = { puts: [] as { key: string; body: string }[], updates: [] as { sql: string; binds: unknown[] }[], probes: 0 };
  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        __sql: sql,
        get __binds() {
          return binds;
        },
        bind(...args: unknown[]) {
          binds = args;
          return stmt;
        },
        all: async () => (sql.startsWith("SELECT rowid, key, flavor, data") ? { results: rows } : { results: [] }),
        first: async () => {
          if (sql.startsWith("SELECT rowid FROM document_realizations")) {
            stats.probes += 1;
            return probe;
          }
          return null;
        },
        run: async () => ({ success: true }),
      };
      return stmt;
    },
    batch: async (stmts: { __sql: string; __binds: unknown[] }[]) => {
      for (const s of stmts) stats.updates.push({ sql: s.__sql, binds: s.__binds });
      return [];
    },
  };
  const bucket = {
    put: async (key: string, body: string) => {
      stats.puts.push({ key, body });
    },
  };
  return { env: { DB: db, BUCKET: bucket, ADMIN_TOKEN: "test-token" }, stats };
}

function offload(env: unknown, query: string, auth = true) {
  const app = createApp({});
  return app.request(
    `/admin/offload-realizations?${query}`,
    { method: "POST", headers: auth ? { Authorization: "Bearer test-token" } : {} },
    env as never,
  );
}

describe("/admin/offload-realizations (relaton-api-js#370)", () => {
  const bodyOf = (edition: string) => JSON.stringify({ title: [{ content: edition }] });

  it("puts an inline body in the bucket under its digest and clears the inline copy", async () => {
    const data = bodyOf("IEC edition");
    const digest = await digestOf(JSON.parse(data));
    const { env, stats } = envFor([{ rowid: 7, key: "ISO/IEC 27001:2013", flavor: "iec", data }], null);
    const res = await offload(env, "limit=10");
    expect(res.status).toBe(200);
    const out = await res.json<{ scanned: number; offloaded: number; bytes: number; after: string; next: string | null }>();
    expect(out).toEqual({ scanned: 1, offloaded: 1, bytes: data.length, after: "7", next: null });

    expect(stats.puts).toEqual([{ key: docBodyKey(digestHex(digest)!), body: data }]);
    expect(stats.updates).toHaveLength(1);
    expect(stats.updates[0]!.sql).toContain("UPDATE document_realizations");
    expect(stats.updates[0]!.sql).toContain("SET data = '', digest =");
    expect(stats.updates[0]!.binds).toEqual([7, digest]);
  });

  it("leaves a row whose body is not JSON alone, and reports only what it moved", async () => {
    const good = bodyOf("IEC edition");
    const { env, stats } = envFor(
      [
        { rowid: 1, key: "K1", flavor: "iec", data: "not json" },
        { rowid: 2, key: "K2", flavor: "iec", data: good },
      ],
      null,
    );
    const out = await (await offload(env, "limit=10")).json<{ scanned: number; offloaded: number; after: string }>();
    expect(out.scanned).toBe(2);
    expect(out.offloaded).toBe(1);
    expect(out.after).toBe("2");
    expect(stats.puts).toHaveLength(1);
    expect(stats.updates[0]!.binds[0]).toBe(2);
  });

  it("keeps the cursor when a short page is followed by more rows; answers next: null only on confirmation", async () => {
    const { env, stats } = envFor([{ rowid: 5, key: "K1", flavor: "iec", data: bodyOf("x") }], { rowid: 9 });
    const out = await (await offload(env, "limit=5")).json<{ after: string; next: string | null }>();
    expect(out.after).toBe("5");
    expect(out.next).toBe("5");
    expect(stats.probes).toBe(1);
  });

  it("advances a full page without probing, and answers next: null on an empty page", async () => {
    const rows = [1, 2].map((rowid) => ({ rowid, key: `K${rowid}`, flavor: "iec", data: bodyOf(`e${rowid}`) }));
    const full = envFor(rows, { rowid: 3 });
    expect((await (await offload(full.env, "limit=2")).json<{ next: string | null }>()).next).toBe("2");
    expect(full.stats.probes).toBe(0);

    const empty = envFor([], { rowid: 1 });
    const out = await (await offload(empty.env, "limit=2")).json<{ scanned: number; next: string | null }>();
    expect(out.scanned).toBe(0);
    expect(out.next).toBeNull();
    expect(empty.stats.probes).toBe(0);
  });

  it("refuses a request without the admin token", async () => {
    const { env, stats } = envFor([], null);
    expect((await offload(env, "", false)).status).toBe(403);
    expect(stats.puts).toHaveLength(0);
  });
});
