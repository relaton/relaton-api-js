import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../env";
import { tokenMatches } from "../lib/admin_auth";
import {
  GitHubError,
  githubUser,
  openContributionPullRequest,
  parseContributionInput,
  serializeContribution,
  type ContributionEvent,
  type ContributionRow,
} from "../lib/contributions";

// The Contribution API (relaton-api-js#181, D5 approved): the corrections
// flywheel. Community corrections and relation additions flow through an
// authenticated endpoint into a moderation queue (submitted -> reviewing ->
// approved | rejected), and an approved contribution lands as a pull request
// against the target relaton-data-* repository — git is the review workflow
// and the source of truth; source records are never mutated in place.
//
//   POST /v3/contributions                 (contributor: GitHub token)  -> 201
//   GET  /v3/contributions?status=         (moderator: admin token)
//   GET  /v3/contributions/{id}            (public: status + history)
//   POST /v3/contributions/{id}/review     (moderator: submitted -> reviewing)
//   POST /v3/contributions/{id}/approve    (moderator: reviewing -> approved, opens the PR)
//   POST /v3/contributions/{id}/reject     (moderator: reviewing -> rejected)

function problem(c: any, status: number, title: string, detail?: string) {
  return c.json({ type: "about:blank", title, status, ...(detail ? { detail } : {}) }, status as 400, {
    "content-type": "application/problem+json",
  });
}
function isModerator(c: any): boolean {
  return Boolean(c.env.ADMIN_TOKEN) && tokenMatches(c.req.header("Authorization"), c.env.ADMIN_TOKEN);
}

async function loadContribution(db: D1Database, id: string): Promise<ContributionRow | null> {
  return db.prepare("SELECT * FROM contributions WHERE id = ?1").bind(id).first<ContributionRow>();
}

async function loadEvents(db: D1Database, id: string): Promise<ContributionEvent[]> {
  const { results } = await db
    .prepare("SELECT * FROM contribution_events WHERE contribution_id = ?1 ORDER BY seq")
    .bind(id)
    .all<ContributionEvent>();
  return results ?? [];
}

async function appendEvent(c: any, id: string, status: string, actor: string, note: string | null): Promise<void> {
  await c.env.DB.prepare(
    "INSERT INTO contribution_events (contribution_id, status, actor, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  ).bind(id, status, actor, note, new Date().toISOString()).run();
}

const contributionsRoute = createRoute({
  method: "get",
  path: "/v3/contributions",
  request: {
    query: z.object({
      status: z.enum(["submitted", "reviewing", "approved", "rejected"]).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
  },
  responses: {
    200: {
      description: "The moderation queue (moderator: admin token), newest first",
      content: { "application/json": { schema: z.any() } },
    },
    403: { description: "Admin token required" },
  },
});

const contributionSubmitRoute = createRoute({
  method: "post",
  path: "/v3/contributions",
  request: {
    body: { content: { "application/json": { schema: z.any() } } },
  },
  responses: {
    201: {
      description: "The submitted contribution (status submitted)",
      content: { "application/json": { schema: z.any() } },
    },
    400: { description: "Body is not a JSON object", content: { "application/problem+json": { schema: z.any() } } },
    401: { description: "A valid GitHub token is required", content: { "application/problem+json": { schema: z.any() } } },
    422: { description: "Invalid contribution or unknown target record", content: { "application/problem+json": { schema: z.any() } } },
    502: { description: "GitHub token verification failed", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const contributionGetRoute = createRoute({
  method: "get",
  path: "/v3/contributions/{id}",
  request: { params: z.object({ id: z.string().min(1) }) },
  responses: {
    200: {
      description: "The contribution, its status and moderation history",
      content: { "application/json": { schema: z.any() } },
    },
    404: { description: "Unknown contribution", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const contributionReviewRoute = createRoute({
  method: "post",
  path: "/v3/contributions/{id}/review",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: { content: { "application/json": { schema: z.any() } } },
  },
  responses: {
    200: { description: "The contribution is now reviewing", content: { "application/json": { schema: z.any() } } },
    403: { description: "Admin token required" },
    404: { description: "Unknown contribution", content: { "application/problem+json": { schema: z.any() } } },
    409: { description: "Not in a state that allows this transition", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const contributionApproveRoute = createRoute({
  method: "post",
  path: "/v3/contributions/{id}/approve",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: { content: { "application/json": { schema: z.any() } } },
  },
  responses: {
    200: { description: "Approved; the data-repo pull request was opened", content: { "application/json": { schema: z.any() } } },
    403: { description: "Admin token required" },
    404: { description: "Unknown contribution", content: { "application/problem+json": { schema: z.any() } } },
    409: { description: "Contribution is not reviewing", content: { "application/problem+json": { schema: z.any() } } },
    422: { description: "The target record is no longer present", content: { "application/problem+json": { schema: z.any() } } },
    502: { description: "GitHub refused the pull request", content: { "application/problem+json": { schema: z.any() } } },
    503: { description: "The PR token (GITHUB_TOKEN) is not configured", content: { "application/problem+json": { schema: z.any() } } },
  },
});

const contributionRejectRoute = createRoute({
  method: "post",
  path: "/v3/contributions/{id}/reject",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: { content: { "application/json": { schema: z.any() } } },
  },
  responses: {
    200: { description: "Rejected", content: { "application/json": { schema: z.any() } } },
    403: { description: "Admin token required" },
    404: { description: "Unknown contribution", content: { "application/problem+json": { schema: z.any() } } },
    409: { description: "Contribution is not reviewing", content: { "application/problem+json": { schema: z.any() } } },
  },
});

export const contributionRoutes = new OpenAPIHono<AppEnv>();

contributionRoutes.openapi(contributionSubmitRoute, async (c) => {
  const body = c.req.valid("json") as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return problem(c, 400, "Bad Request", "body must be a JSON object");
  }
  const parsed = parseContributionInput(body);
  if (!parsed.ok) return problem(c, 422, "Unprocessable Content", parsed.detail);

  const auth = c.req.header("Authorization");
  if (!auth || !auth.startsWith("Bearer ") || auth.slice(7).trim().length === 0) {
    return problem(c, 401, "Unauthorized", "a GitHub access token is required (Authorization: Bearer <token>)");
  }
  const token = auth.slice(7).trim();
  let user;
  try {
    user = await githubUser(token);
  } catch (err) {
    return problem(c, 502, "Bad Gateway", err instanceof Error ? err.message : String(err));
  }
  if (!user) return problem(c, 401, "Unauthorized", "the GitHub token is not valid");

  const input = parsed.value;
  const doc = await c.env.DB.prepare(
    "SELECT key, flavor FROM documents_v2 WHERE key = ?1",
  ).bind(input.key).first<{ key: string; flavor: string }>();
  const realization = doc ? null : await c.env.DB.prepare(
    "SELECT key, flavor FROM document_realizations WHERE key = ?1 AND flavor = ?2",
  ).bind(input.key, input.flavor).first<{ key: string; flavor: string }>();
  if (!doc && !realization) {
    return problem(c, 422, "Unprocessable Content", `unknown document key: ${input.key}`);
  }
  if (doc && doc.flavor !== input.flavor) {
    return problem(c, 422, "Unprocessable Content", `key ${input.key} belongs to flavor ${doc.flavor}, not ${input.flavor}`);
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO contributions
         (id, flavor, doc_key, kind, payload, rationale, status, submitter, submitter_id,
          submitter_name, submitter_email, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'submitted', ?7, ?8, ?9, ?10, ?11, ?11)`,
    ).bind(
      id, input.flavor, input.key, input.kind, JSON.stringify(input.payload), input.rationale,
      user.login, user.id, user.name, user.email, now,
    ),
    c.env.DB.prepare(
      "INSERT INTO contribution_events (contribution_id, status, actor, note, created_at) VALUES (?1, 'submitted', ?2, NULL, ?3)",
    ).bind(id, user.login, now),
  ]);
  const row = await loadContribution(c.env.DB, id);
  return c.json(serializeContribution(row!, await loadEvents(c.env.DB, id)), 201);
});

contributionRoutes.openapi(contributionGetRoute, async (c) => {
  const { id } = c.req.valid("param");
  const row = await loadContribution(c.env.DB, id);
  if (!row) return problem(c, 404, "Not Found", `unknown contribution: ${id}`);
  return c.json(serializeContribution(row, await loadEvents(c.env.DB, id)));
});

contributionRoutes.openapi(contributionsRoute, async (c) => {
  if (!isModerator(c)) return problem(c, 403, "Forbidden", "admin token required");
  const q = c.req.valid("query");
  const limit = q.limit ?? 50;
  const sql = q.status
    ? "SELECT * FROM contributions WHERE status = ?1 ORDER BY created_at DESC LIMIT ?2"
    : "SELECT * FROM contributions ORDER BY created_at DESC LIMIT ?1";
  const stmt = q.status
    ? c.env.DB.prepare(sql).bind(q.status, limit)
    : c.env.DB.prepare(sql).bind(limit);
  const { results } = await stmt.all<ContributionRow>();
  return c.json({ contributions: (results ?? []).map((row) => serializeContribution(row)) });
});

// The conditional state transition: only a contribution still in `from`
// moves to `to` (a concurrent moderator never overwrites another's move).
async function transition(
  c: any,
  id: string,
  from: string,
  to: string,
  extra: { set?: string; binds?: unknown[] } = {},
): Promise<boolean> {
  const sql = `UPDATE contributions SET status = ?, updated_at = ?${extra.set ?? ""} WHERE id = ? AND status = ?`;
  const res = await c.env.DB.prepare(sql)
    .bind(to, new Date().toISOString(), ...(extra.binds ?? []), id, from)
    .run();
  const changed = (res?.meta as { changes?: number } | undefined)?.changes ?? 0;
  return changed > 0;
}

contributionRoutes.openapi(contributionReviewRoute, async (c) => {
  if (!isModerator(c)) return problem(c, 403, "Forbidden", "admin token required");
  const { id } = c.req.valid("param");
  const body = (c.req.valid("json") ?? {}) as { reviewer?: unknown };
  const reviewer = typeof body.reviewer === "string" && body.reviewer.trim() ? body.reviewer.trim() : "moderator";
  const row = await loadContribution(c.env.DB, id);
  if (!row) return problem(c, 404, "Not Found", `unknown contribution: ${id}`);
  const ok = await transition(c, id, "submitted", "reviewing", {
    set: ", reviewer = ?",
    binds: [reviewer],
  });
  if (!ok) {
    const current = await loadContribution(c.env.DB, id);
    return problem(c, 409, "Conflict", `contribution ${id} is ${current?.status ?? "gone"}, not submitted`);
  }
  await appendEvent(c, id, "reviewing", reviewer, null);
  const updated = await loadContribution(c.env.DB, id);
  return c.json(serializeContribution(updated!, await loadEvents(c.env.DB, id)));
});

contributionRoutes.openapi(contributionApproveRoute, async (c) => {
  if (!isModerator(c)) return problem(c, 403, "Forbidden", "admin token required");
  const { id } = c.req.valid("param");
  const body = (c.req.valid("json") ?? {}) as { note?: unknown };
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
  const row = await loadContribution(c.env.DB, id);
  if (!row) return problem(c, 404, "Not Found", `unknown contribution: ${id}`);
  if (row.status !== "reviewing") {
    return problem(c, 409, "Conflict", `contribution ${id} is ${row.status}, not reviewing`);
  }
  const token = (c.env as { GITHUB_TOKEN?: string }).GITHUB_TOKEN;
  if (!token) {
    return problem(c, 503, "Service Unavailable", "the contribution PR token (GITHUB_TOKEN) is not configured");
  }

  const target = await c.env.DB.prepare(
    "SELECT key, flavor, file FROM documents_v2 WHERE key = ?1 AND flavor = ?2",
  ).bind(row.doc_key, row.flavor).first<{ key: string; flavor: string; file: string }>()
    ?? await c.env.DB.prepare(
      "SELECT key, flavor, file FROM document_realizations WHERE key = ?1 AND flavor = ?2",
    ).bind(row.doc_key, row.flavor).first<{ key: string; flavor: string; file: string }>();
  if (!target) {
    return problem(c, 422, "Unprocessable Content", `the target record ${row.doc_key} (${row.flavor}) is no longer present`);
  }
  const flavorRow = await c.env.DB.prepare("SELECT repo FROM flavors_v2 WHERE flavor = ?1")
    .bind(row.flavor).first<{ repo: string | null }>();
  const repo = flavorRow?.repo || `relaton/relaton-data-${row.flavor}`;

  let pr;
  try {
    pr = await openContributionPullRequest({ token, repo, file: target.file, contribution: row });
  } catch (err) {
    const detail = err instanceof GitHubError
      ? `${err.message} (${err.status})`
      : err instanceof Error ? err.message : String(err);
    return problem(c, 502, "Bad Gateway", detail);
  }

  const ok = await transition(c, id, "reviewing", "approved", {
    set: ", review_note = ?, branch = ?, pr_url = ?, pr_number = ?",
    binds: [note, pr.branch, pr.url, pr.number],
  });
  if (!ok) {
    return problem(c, 409, "Conflict", `contribution ${id} changed while approving`);
  }
  await appendEvent(c, id, "approved", "moderator", note);
  const updated = await loadContribution(c.env.DB, id);
  return c.json(serializeContribution(updated!, await loadEvents(c.env.DB, id)));
});

contributionRoutes.openapi(contributionRejectRoute, async (c) => {
  if (!isModerator(c)) return problem(c, 403, "Forbidden", "admin token required");
  const { id } = c.req.valid("param");
  const body = (c.req.valid("json") ?? {}) as { note?: unknown };
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
  const row = await loadContribution(c.env.DB, id);
  if (!row) return problem(c, 404, "Not Found", `unknown contribution: ${id}`);
  if (row.status !== "reviewing") {
    return problem(c, 409, "Conflict", `contribution ${id} is ${row.status}, not reviewing`);
  }
  const ok = await transition(c, id, "reviewing", "rejected", {
    set: ", review_note = ?",
    binds: [note],
  });
  if (!ok) return problem(c, 409, "Conflict", `contribution ${id} changed while rejecting`);
  await appendEvent(c, id, "rejected", "moderator", note);
  const updated = await loadContribution(c.env.DB, id);
  return c.json(serializeContribution(updated!, await loadEvents(c.env.DB, id)));
});
