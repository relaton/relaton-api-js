import { beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { dump as dumpYaml, load as loadYaml } from "js-yaml";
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
import storeJournalSnapshotSql from "../migrations/0021_store_journal_snapshot.sql?raw";
import contributionsSql from "../migrations/0022_contributions.sql?raw";
import { splitSqlStatements } from "./split-sql";
import { applyContribution, applyContributionToYaml, setGitHubTransport } from "../src/lib/contributions";

// The Contribution API (relaton-api-js#181, D5 approved): authenticated
// submission, the moderation state machine, and the data-repo pull request
// an approved contribution lands as.

const DOC = (key: string, year: string, title: string) => ({
  doctype: "standard",
  docidentifier: [{ content: key, type: "ISO", primary: true }],
  title: [{ content: title, type: "main", language: ["en"] }],
  date: [{ type: "published", at: `${year}-01-01` }],
});

const ROW_A = { key: "ISO 19115-1:2014", file: "data/iso-19115-1-2014.yaml", data: DOC("ISO 19115-1:2014", "2014", "Metadata"), keys: ["ISO19115-1:2014"] };
const RECORD_YAML = dumpYaml(DOC("ISO 19115-1:2014", "2014", "Metadata"), { lineWidth: -1 });

function b64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function unb64(encoded: string): string {
  const binary = atob(encoded.replace(/\s+/g, ""));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
}

function adminAuth(init: RequestInit = {}): RequestInit {
  const token = (env as unknown as { ADMIN_TOKEN?: string }).ADMIN_TOKEN;
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

function contributor(token: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  };
}

interface GhCall {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

/** A fake GitHub API: token verification, the contents/refs/pulls calls. */
class FakeGitHub {
  calls: GhCall[] = [];
  failOn: string | null = null;
  fileYaml = RECORD_YAML;

  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(new Headers(init?.headers ?? {}).entries());
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    this.calls.push({ method, url, body, headers });

    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

    if (url === "https://api.github.com/user") {
      if (headers.authorization === "Bearer good-token") {
        return json(200, { login: "octocat", id: 583231, name: "The Octocat", email: null });
      }
      return json(401, { message: "Bad credentials" });
    }
    if (this.failOn && url.includes(this.failOn)) return json(422, { message: "fake failure" });

    let m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/git\/ref\/heads\/main$/.exec(url);
    if (m && method === "GET") return json(200, { object: { sha: "main-sha" } });

    m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/contents\/(.+?)\?ref=main$/.exec(url);
    if (m && method === "GET") {
      return json(200, {
        content: b64(this.fileYaml),
        sha: "file-sha",
      });
    }

    m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/git\/refs$/.exec(url);
    if (m && method === "POST") return json(201, { ref: (body as { ref: string }).ref });

    m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url);
    if (m && method === "PUT") return json(200, { content: { path: m[2] } });

    m = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(url);
    if (m && method === "POST") {
      return json(201, { html_url: "https://github.com/relaton/relaton-data-iso/pull/7", number: 7 });
    }
    return json(404, { message: `no fake route ${method} ${url}` });
  }
}

let gh: FakeGitHub;

beforeEach(() => {
  gh = new FakeGitHub();
  setGitHubTransport(gh.fetch.bind(gh) as typeof fetch);
});

afterEach(() => {
  setGitHubTransport(undefined);
});

async function submit(body: unknown, token = "good-token") {
  return SELF.fetch("http://localhost/v3/contributions", contributor(token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

function correction(key = ROW_A.key, changes: Record<string, unknown> = { edition: "2" }) {
  return { flavor: "iso", key, kind: "correction", payload: { changes }, rationale: "edition fix" };
}

async function moderationCall(id: string, action: string, body: unknown = {}) {
  return SELF.fetch(
    `http://localhost/v3/contributions/${id}/${action}`,
    adminAuth({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

beforeAll(async () => {
  for (const sql of [
    schemaSql, storageV2Sql, searchV2Sql, otherTitlesSql, otherTitlesFtsSql, dropV1Sql, trigramSql, realizationsSql, realizationsDigestSql,
    storeProtocolSql, storeJournalSnapshotSql, contributionsSql,
  ]) {
    const statements = splitSqlStatements(sql);
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
  }
  const seed = await SELF.fetch("http://localhost/admin/ingest-v2/iso", adminAuth({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      flavor: "iso",
      repo: "relaton/relaton-data-iso",
      final: true,
      relatonVersion: "3.0.4",
      rows: [ROW_A],
      blobs: {},
    }),
  }));
  expect(seed.status).toBe(200);
});

describe("the patch helpers", () => {
  it("applies a correction without mutating the source", () => {
    const data = DOC("ISO 1", "2020", "Old");
    const out = applyContribution(data, "correction", { changes: { title: [{ content: "New" }] } });
    expect((out.title as { content: string }[])[0]!.content).toBe("New");
    expect((data.title as { content: string }[])[0]!.content).toBe("Old");
  });

  it("appends a relation addition to the record's relations", () => {
    const out = applyContribution(
      { ...DOC("ISO 1", "2020", "T"), relation: [{ type: "cites", bibitem: { docidentifier: [{ content: "X" }] } }] },
      "relation",
      { type: "obsoletes", target: "ISO 2:1990" },
    );
    expect(out.relation).toEqual([
      { type: "cites", bibitem: { docidentifier: [{ content: "X" }] } },
      { type: "obsoletes", bibitem: { docidentifier: [{ content: "ISO 2:1990" }] } },
    ]);
  });

  it("rewrites the record YAML with the contribution applied", () => {
    const updated = applyContributionToYaml(RECORD_YAML, "correction", { changes: { edition: "2" } });
    const parsed = loadYaml(updated) as Record<string, unknown>;
    expect(parsed.edition).toBe("2");
    expect(parsed.doctype).toBe("standard");
  });
});

describe("POST /v3/contributions", () => {
  it("requires a valid GitHub token", async () => {
    const noAuth = await SELF.fetch("http://localhost/v3/contributions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(correction()),
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("content-type")).toContain("problem+json");

    const bad = await submit(correction(), "bad-token");
    expect(bad.status).toBe(401);
    expect(gh.calls.some((c) => c.url === "https://api.github.com/user")).toBe(true);
  });

  it("accepts a correction and records the submitter and history", async () => {
    const res = await submit(correction());
    expect(res.status).toBe(201);
    const body = await res.json<{
      id: string; status: string; kind: string; submitter: { login: string; name: string };
      history: { status: string; actor: string }[];
    }>();
    expect(body.status).toBe("submitted");
    expect(body.kind).toBe("correction");
    expect(body.submitter).toMatchObject({ login: "octocat", name: "The Octocat" });
    expect(body.history.map((h) => h.status)).toEqual(["submitted"]);
    expect(body.history[0]!.actor).toBe("octocat");
  });

  it("accepts a relation addition", async () => {
    const res = await submit({
      flavor: "iso",
      key: ROW_A.key,
      kind: "relation",
      payload: { type: "obsoletes", target: "ISO 19115-1:2004" },
    });
    expect(res.status).toBe(201);
    const body = await res.json<{ kind: string; payload: { type: string; target: string } }>();
    expect(body.kind).toBe("relation");
    expect(body.payload).toEqual({ type: "obsoletes", target: "ISO 19115-1:2004" });
  });

  it("refuses unknown targets, flavor mismatches and invalid payloads", async () => {
    expect((await submit(correction("NOPE"))).status).toBe(422);
    expect((await submit({ ...correction(), flavor: "iec" })).status).toBe(422);
    expect((await submit({ ...correction(), kind: "nope" })).status).toBe(422);
    expect((await submit({ ...correction(), payload: { changes: {} } })).status).toBe(422);
    expect((await submit({ ...correction(), payload: { changes: { id: "x" } } })).status).toBe(422);
    expect((await submit({ flavor: "iso", key: ROW_A.key, kind: "relation", payload: { type: "cites" } })).status).toBe(422);
  });
});

describe("the moderation queue", () => {
  it("is moderator-only and lists contributions by status", async () => {
    const id = (await (await submit(correction())).json<{ id: string }>()).id;
    const denied = await SELF.fetch("http://localhost/v3/contributions");
    expect(denied.status).toBe(403);
    const list = await SELF.fetch("http://localhost/v3/contributions?status=submitted", adminAuth());
    expect(list.status).toBe(200);
    const body = await list.json<{ contributions: { id: string }[] }>();
    expect(body.contributions.some((c) => c.id === id)).toBe(true);
  });

  it("enforces the state machine: submitted -> reviewing -> approved | rejected", async () => {
    const id = (await (await submit(correction())).json<{ id: string }>()).id;

    // Not reviewing yet: approve and reject are refused; reviewing needs the admin token.
    expect((await moderationCall(id, "approve")).status).toBe(409);
    expect((await moderationCall(id, "reject")).status).toBe(409);
    const unauthReview = await SELF.fetch(`http://localhost/v3/contributions/${id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unauthReview.status).toBe(403);

    const review = await moderationCall(id, "review");
    expect(review.status).toBe(200);
    expect((await review.json<{ status: string; reviewer: string }>()).status).toBe("reviewing");
    expect((await moderationCall(id, "review")).status).toBe(409);

    const reject = await moderationCall(id, "reject", { note: "not a real correction" });
    expect(reject.status).toBe(200);
    const rejected = await reject.json<{ status: string; review_note: string; history: { status: string }[] }>();
    expect(rejected.status).toBe("rejected");
    expect(rejected.review_note).toBe("not a real correction");
    expect(rejected.history.map((h) => h.status)).toEqual(["submitted", "reviewing", "rejected"]);
  });

  it("serves a contribution publicly with its history", async () => {
    const id = (await (await submit(correction())).json<{ id: string }>()).id;
    const res = await SELF.fetch(`http://localhost/v3/contributions/${id}`);
    expect(res.status).toBe(200);
    const body = await res.json<{ id: string; status: string; history: unknown[] }>();
    expect(body.id).toBe(id);
    expect(body.status).toBe("submitted");
    expect(body.history).toHaveLength(1);
    expect((await SELF.fetch("http://localhost/v3/contributions/NOPE")).status).toBe(404);
  });
});

describe("approving a contribution opens the data-repo pull request", () => {
  it("creates the branch, the contributor-authored commit and the PR", async () => {
    const id = (await (await submit(correction())).json<{ id: string }>()).id;
    await moderationCall(id, "review");
    const res = await moderationCall(id, "approve", { note: "looks right" });
    expect(res.status).toBe(200);
    const body = await res.json<{
      status: string; pr_url: string; pr_number: number; branch: string;
      review_note: string; history: { status: string }[];
    }>();
    expect(body.status).toBe("approved");
    expect(body.pr_url).toBe("https://github.com/relaton/relaton-data-iso/pull/7");
    expect(body.pr_number).toBe(7);
    expect(body.branch).toBe(`contribution/${id}`);
    expect(body.review_note).toBe("looks right");
    expect(body.history.map((h) => h.status)).toEqual(["submitted", "reviewing", "approved"]);

    const branchCall = gh.calls.find((c) => c.method === "POST" && c.url.endsWith("/git/refs"));
    expect(branchCall?.body).toEqual({ ref: `refs/heads/contribution/${id}`, sha: "main-sha" });

    const put = gh.calls.find((c) => c.method === "PUT" && c.url.includes("/contents/"));
    expect(put?.url).toBe("https://api.github.com/repos/relaton/relaton-data-iso/contents/data/iso-19115-1-2014.yaml");
    const putBody = put!.body as { content: string; branch: string; sha: string; author: { name: string; email: string }; message: string };
    expect(putBody.branch).toBe(`contribution/${id}`);
    expect(putBody.sha).toBe("file-sha");
    expect(putBody.author).toEqual({ name: "The Octocat", email: "583231+octocat@users.noreply.github.com" });
    const updatedYaml = unb64(putBody.content);
    expect((loadYaml(updatedYaml) as Record<string, unknown>).edition).toBe("2");

    const pr = gh.calls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"));
    const prBody = pr!.body as { head: string; base: string; title: string; body: string };
    expect(prBody.head).toBe(`contribution/${id}`);
    expect(prBody.base).toBe("main");
    expect(prBody.title).toContain(id);
    expect(prBody.body).toContain("@octocat");
  });

  it("leaves the contribution reviewing when GitHub refuses, and answers 502", async () => {
    const id = (await (await submit(correction())).json<{ id: string }>()).id;
    await moderationCall(id, "review");
    gh.failOn = "/pulls";
    const res = await moderationCall(id, "approve");
    expect(res.status).toBe(502);
    expect(res.headers.get("content-type")).toContain("problem+json");
    const row = await SELF.fetch(`http://localhost/v3/contributions/${id}`);
    expect((await row.json<{ status: string }>()).status).toBe("reviewing");
  });
});
