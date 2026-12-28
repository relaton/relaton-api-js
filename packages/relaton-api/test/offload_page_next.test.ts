import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";

// /admin/offload-bodies must not report `next: null` for a page that was cut
// short (relaton-api-js#335): the drivers read null as "range complete".
// A short page is confirmed with a bounded probe before the range is called
// exhausted. The D1 binding is faked so a short page can happen while rows
// remain — the condition a busy D1 produces and a live query cannot.

interface OffloadRow {
  key: string;
  data: string;
  digest: string;
}

const DIGEST = `sha256:${"0".repeat(64)}`;

function envFor(rows: OffloadRow[], probe: { key: string } | null) {
  const stats = { probes: 0, updates: 0, puts: 0 };
  const db = {
    prepare(sql: string) {
      const stmt = {
        bind(..._args: unknown[]) {
          return stmt;
        },
        all: async () =>
          sql.startsWith("SELECT key, data, digest FROM documents_v2") ? { results: rows } : { results: [] },
        first: async () => {
          if (sql.startsWith("SELECT key FROM documents_v2")) {
            stats.probes += 1;
            return probe;
          }
          return null;
        },
        run: async () => {
          stats.updates += 1;
          return { success: true };
        },
      };
      return stmt;
    },
  };
  const bucket = {
    put: async () => {
      stats.puts += 1;
    },
  };
  return { env: { DB: db, BUCKET: bucket, ADMIN_TOKEN: "test-token" }, stats };
}

function offload(env: unknown, query: string) {
  const app = createApp({});
  return app.request(
    `/admin/offload-bodies?${query}`,
    { method: "POST", headers: { Authorization: "Bearer test-token" } },
    env as never,
  );
}

describe("/admin/offload-bodies page cursor (relaton-api-js#335)", () => {
  it("keeps the cursor when a short page is followed by more inline rows", async () => {
    const { env, stats } = envFor(
      [{ key: "K1", data: "{}", digest: DIGEST }, { key: "K2", data: "{}", digest: DIGEST }],
      { key: "K3" },
    );
    const res = await offload(env, "limit=3");
    expect(res.status).toBe(200);
    const out = await res.json<{ scanned: number; offloaded: number; after: string; next: string | null }>();
    expect(out.scanned).toBe(2);
    expect(out.offloaded).toBe(2);
    expect(out.after).toBe("K2");
    // 2 rows < limit 3, but a row remains after K2: the range is not done.
    expect(out.next).toBe("K2");
    expect(stats.probes).toBe(1);
  });

  it("answers next: null on a short page only when the probe finds nothing", async () => {
    const { env, stats } = envFor([{ key: "K1", data: "{}", digest: DIGEST }], null);
    const out = await (await offload(env, "limit=3")).json<{ next: string | null }>();
    expect(out.next).toBeNull();
    expect(stats.probes).toBe(1);
  });

  it("does not probe a full page: it advances to its last key", async () => {
    const { env, stats } = envFor(
      ["K1", "K2", "K3"].map((key) => ({ key, data: "{}", digest: DIGEST })),
      { key: "K4" },
    );
    const out = await (await offload(env, "limit=3")).json<{ next: string | null }>();
    expect(out.next).toBe("K3");
    expect(stats.probes).toBe(0);
  });

  it("answers next: null on an empty page without probing", async () => {
    const { env, stats } = envFor([], { key: "K1" });
    const out = await (await offload(env, "limit=3")).json<{ scanned: number; next: string | null }>();
    expect(out.scanned).toBe(0);
    expect(out.next).toBeNull();
    expect(stats.probes).toBe(0);
  });
});
