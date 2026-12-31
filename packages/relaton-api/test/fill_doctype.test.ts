import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { docBodyKey, digestHex } from "../src/lib/doc_bodies";

// /admin/fill-doctype (relaton-api-js#368): derives documents_search.doctype
// from the stored record bodies (ext.doctype.content) and writes only the
// rows that differ, with an UPDATE that names doctype alone so the full-text
// sync triggers do not fire. The D1 binding and the bucket are faked.

interface FillRow {
  key: string;
  digest: string;
  stored_doctype: string | null;
}

function digestOfHex(hex: string): string {
  return `sha256:${hex.repeat(64).slice(0, 64)}`;
}

const DIGEST = digestOfHex;

function envFor(rows: FillRow[], bodies: Record<string, string>, probe: { key: string } | null = null) {
  const stats = { updates: [] as { sql: string; binds: unknown[] }[], probes: 0 };
  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          binds = args;
          return stmt;
        },
        all: async () =>
          sql.includes("FROM documents_v2 AS d JOIN documents_search") ? { results: rows } : { results: [] },
        first: async () => {
          if (sql.startsWith("SELECT d.key FROM documents_v2")) {
            stats.probes += 1;
            return probe;
          }
          return null;
        },
        run: async () => {
          stats.updates.push({ sql, binds });
          return { success: true };
        },
      };
      return stmt;
    },
  };
  const bucket = {
    get: async (key: string) => {
      const text = bodies[key];
      return text === undefined ? null : { text: async () => text };
    },
  };
  return { env: { DB: db, BUCKET: bucket, ADMIN_TOKEN: "test-token" }, stats };
}

function bodyKeyOf(digest: string): string {
  return docBodyKey(digestHex(digest)!);
}

function fill(env: unknown, query: string, auth = true) {
  const app = createApp({});
  return app.request(
    `/admin/fill-doctype?${query}`,
    { method: "POST", headers: auth ? { Authorization: "Bearer test-token" } : {} },
    env as never,
  );
}

describe("/admin/fill-doctype (relaton-api-js#368)", () => {
  const d1 = DIGEST("1");
  const d2 = DIGEST("2");
  const d3 = DIGEST("3");
  const d4 = DIGEST("4");
  const d5 = DIGEST("5");
  const bodies = {
    [bodyKeyOf(d1)]: JSON.stringify({ type: "standard", ext: { doctype: { content: "international-standard" } } }),
    [bodyKeyOf(d2)]: JSON.stringify({ type: "standard", ext: { doctype: { content: "rfc" } } }),
    [bodyKeyOf(d3)]: JSON.stringify({ type: "standard", ext: { flavor: "w3c" } }),
    [bodyKeyOf(d4)]: JSON.stringify({ type: "standard" }),
    // d5: no stored object — the row is left alone.
  };

  it("writes only the rows whose stored doctype differs, with doctype-only UPDATEs", async () => {
    const { env, stats } = envFor(
      [
        { key: "K1", digest: d1, stored_doctype: null },
        { key: "K2", digest: d2, stored_doctype: "rfc" },
        { key: "K3", digest: d3, stored_doctype: null },
        { key: "K4", digest: d4, stored_doctype: "standard" },
        { key: "K5", digest: d5, stored_doctype: "old" },
      ],
      bodies,
      null,
    );
    const res = await fill(env, "limit=10");
    expect(res.status).toBe(200);
    const out = await res.json<{ scanned: number; updated: number; after: string; next: string | null }>();
    expect(out).toEqual({ scanned: 5, updated: 2, after: "K5", next: null });

    expect(stats.updates).toHaveLength(1);
    const [update] = stats.updates;
    expect(update!.sql).toContain("UPDATE documents_search SET doctype = filled.value");
    expect(update!.sql).toContain("documents_search.doctype IS NOT filled.value");
    // The sync triggers fire on UPDATE OF docid, title, abstract / norm: the
    // fill's UPDATE must not name any of them.
    for (const column of ["docid", "title", "abstract", "norm"]) {
      expect(update!.sql).not.toContain(column);
    }
    // K1 takes ext.doctype.content; K4's vanished doctype becomes NULL; K2 and
    // K3 are unchanged; K5's unreadable body leaves its row alone.
    expect(JSON.parse(String(update!.binds[0]))).toEqual({ K1: "international-standard", K4: null });
  });

  it("reads a top-level doctype as the fallback, and ext.doctype.content first", async () => {
    const { env, stats } = envFor(
      [
        { key: "T1", digest: d1, stored_doctype: null },
        { key: "T2", digest: d2, stored_doctype: null },
      ],
      {
        [bodyKeyOf(d1)]: JSON.stringify({ doctype: "standard" }),
        [bodyKeyOf(d2)]: JSON.stringify({ doctype: "standard", ext: { doctype: { content: "rfc" } } }),
      },
      null,
    );
    await fill(env, "");
    expect(JSON.parse(String(stats.updates[0]!.binds[0]))).toEqual({ T1: "standard", T2: "rfc" });
  });

  it("keeps the cursor when a short page is followed by more rows; answers next: null only on confirmation", async () => {
    const { env, stats } = envFor(
      [{ key: "K1", digest: d1, stored_doctype: null }],
      bodies,
      { key: "K2" },
    );
    const out = await (await fill(env, "limit=5")).json<{ scanned: number; after: string; next: string | null }>();
    expect(out.scanned).toBe(1);
    expect(out.after).toBe("K1");
    expect(out.next).toBe("K1");
    expect(stats.probes).toBe(1);
  });

  it("advances a full page to its last key without probing", async () => {
    const { env, stats } = envFor(
      [
        { key: "K1", digest: d1, stored_doctype: null },
        { key: "K2", digest: d1, stored_doctype: null },
      ],
      bodies,
      { key: "K3" },
    );
    const out = await (await fill(env, "limit=2")).json<{ next: string | null }>();
    expect(out.next).toBe("K2");
    expect(stats.probes).toBe(0);
  });

  it("refuses a request without the admin token", async () => {
    const { env, stats } = envFor([], {});
    const res = await fill(env, "", false);
    expect(res.status).toBe(403);
    expect(stats.updates).toHaveLength(0);
  });
});
