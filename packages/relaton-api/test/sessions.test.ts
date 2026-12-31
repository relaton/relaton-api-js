import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";

// relaton#851: D1 read replication is enabled on both databases
// (read_replication.mode = auto) but Cloudflare reaches it only through the
// Sessions API. A GET/HEAD request — and a read-only POST such as the batch
// document fetch — runs on a fresh unconstrained session; a write POST keeps
// the plain binding (the primary).
function fakeDb(seen: string[]) {
  const statement = (name: string) => {
    const stmt = {
      bind: () => stmt,
      first: async () => {
        seen.push(`${name}.first`);
        return { v: 1 };
      },
      all: async () => {
        seen.push(`${name}.all`);
        return { results: [] };
      },
      run: async () => {
        seen.push(`${name}.run`);
        return { results: [] };
      },
    };
    return stmt;
  };
  return {
    prepare: () => {
      seen.push("primary.prepare");
      return statement("primary");
    },
    batch: async () => [],
    withSession: (constraint: string) => {
      seen.push(`withSession:${constraint}`);
      return {
        prepare: () => {
          seen.push("session.prepare");
          return statement("session");
        },
        batch: async () => [],
        getBookmark: () => "bookmark-1",
      };
    },
  };
}

describe("D1 read replication sessions (relaton#851)", () => {
  it("serves a GET through a fresh first-unconstrained session", async () => {
    const seen: string[] = [];
    const app = createApp({});
    const res = await app.request(
      "https://api.relaton.org/v3/status",
      {},
      { DB: fakeDb(seen), API_VERSION: "9.9.9" } as never,
    );
    expect(res.status).toBe(200);
    expect(seen).toContain("withSession:first-unconstrained");
    expect(seen).toContain("session.prepare");
    expect(seen).not.toContain("primary.prepare");
    const body = (await res.json()) as { status: string; release: string };
    expect(body.status).toBe("ok");
    // The derived env still resolves the other bindings (prototype chain).
    expect(body.release).toBe("9.9.9");
  });

  it("keeps a POST on the plain binding", async () => {
    const seen: string[] = [];
    const app = createApp({});
    const res = await app.request(
      "https://api.relaton.org/create/preview",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      { DB: fakeDb(seen) } as never,
    );
    expect(res.status).toBe(200);
    expect(seen.filter((s) => s.startsWith("withSession"))).toEqual([]);
  });

  it("serves the read-only batch POST through a fresh first-unconstrained session", async () => {
    const seen: string[] = [];
    const app = createApp({});
    const res = await app.request(
      "https://api.relaton.org/v3/documents/batch",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ queries: ["ISO 9001"] }),
      },
      { DB: fakeDb(seen) } as never,
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(seen).toContain("withSession:first-unconstrained");
    expect(seen).toContain("session.prepare");
    expect(seen).not.toContain("primary.prepare");
  });
});
