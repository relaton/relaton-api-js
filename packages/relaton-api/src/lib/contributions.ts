// The Contribution API's pure layer (relaton-api-js#181, D5 approved):
// input validation, the patch applied to a record, and the GitHub client
// that opens the data-repo pull request an approved contribution lands as.
//
// The corpus is git-backed and never mutated in place: an approved
// contribution becomes a branch, a commit authored by the contributor and a
// pull request against the target relaton-data-* repository — reviewable
// like any other data-repo change, revertable in one click.
import { dump as dumpYaml, load as loadYaml } from "js-yaml";

/** The top-level metadata fields a correction may rewrite. */
export const CORRECTABLE_FIELDS = [
  "title", "abstract", "edition", "status", "date", "contributor",
  "docidentifier", "docnumber", "series", "keyword", "uri", "link",
  "classification", "note", "source",
] as const;

export type ContributionKind = "correction" | "relation";

export type CorrectionPayload = { changes: Record<string, unknown> };
export type RelationPayload = { type: string; target: string };
export type ContributionPayload = CorrectionPayload | RelationPayload;

export interface ContributionInput {
  flavor: string;
  key: string;
  kind: ContributionKind;
  payload: ContributionPayload;
  rationale: string | null;
}

export interface ContributionRow {
  id: string;
  flavor: string;
  doc_key: string;
  kind: ContributionKind;
  payload: string;
  rationale: string | null;
  status: string;
  submitter: string;
  submitter_id: number | null;
  submitter_name: string | null;
  submitter_email: string | null;
  created_at: string;
  updated_at: string;
  reviewer: string | null;
  review_note: string | null;
  branch: string | null;
  pr_url: string | null;
  pr_number: number | null;
}

export interface ContributionEvent {
  seq: number;
  contribution_id: string;
  status: string;
  actor: string;
  note: string | null;
  created_at: string;
}

/** The public shape of a contribution (the submitter email stays internal). */
export function serializeContribution(row: ContributionRow, events: ContributionEvent[] = []) {
  return {
    id: row.id,
    flavor: row.flavor,
    key: row.doc_key,
    kind: row.kind,
    payload: JSON.parse(row.payload) as ContributionPayload,
    rationale: row.rationale,
    status: row.status,
    submitter: {
      login: row.submitter,
      name: row.submitter_name,
      id: row.submitter_id,
    },
    created_at: row.created_at,
    updated_at: row.updated_at,
    reviewer: row.reviewer,
    review_note: row.review_note,
    branch: row.branch,
    pr_url: row.pr_url,
    pr_number: row.pr_number,
    history: events.map((e) => ({
      seq: e.seq,
      status: e.status,
      actor: e.actor,
      note: e.note,
      created_at: e.created_at,
    })),
  };
}

export function parseContributionInput(
  body: unknown,
): { ok: true; value: ContributionInput } | { ok: false; detail: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, detail: "body must be a JSON object" };
  }
  const rec = body as Record<string, unknown>;
  const flavor = typeof rec.flavor === "string" ? rec.flavor.trim() : "";
  const key = typeof rec.key === "string" ? rec.key.trim() : "";
  if (!flavor) return { ok: false, detail: "flavor is required" };
  if (!key) return { ok: false, detail: "key is required" };
  const kind = rec.kind;
  if (kind !== "correction" && kind !== "relation") {
    return { ok: false, detail: "kind must be correction or relation" };
  }
  const rationale = typeof rec.rationale === "string" && rec.rationale.trim()
    ? rec.rationale.trim()
    : null;
  const payload = rec.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, detail: "payload must be a JSON object" };
  }
  if (kind === "correction") {
    const changes = (payload as Record<string, unknown>).changes;
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return { ok: false, detail: "payload.changes must be an object of field to new value" };
    }
    const fields = Object.keys(changes as Record<string, unknown>);
    if (!fields.length) return { ok: false, detail: "payload.changes must change at least one field" };
    const unknown = fields.filter((f) => !(CORRECTABLE_FIELDS as readonly string[]).includes(f));
    if (unknown.length) {
      return {
        ok: false,
        detail: `field(s) not correctable: ${unknown.join(", ")}; allowed: ${CORRECTABLE_FIELDS.join(", ")}`,
      };
    }
    return {
      ok: true,
      value: {
        flavor, key, kind,
        payload: { changes: changes as Record<string, unknown> },
        rationale,
      },
    };
  }
  const relation = payload as Record<string, unknown>;
  const type = typeof relation.type === "string" ? relation.type.trim() : "";
  const target = typeof relation.target === "string" ? relation.target.trim() : "";
  if (!type) return { ok: false, detail: "payload.type (the relation type) is required" };
  if (!target) return { ok: false, detail: "payload.target (the related document identifier) is required" };
  return {
    ok: true,
    value: { flavor, key, kind: "relation", payload: { type, target }, rationale },
  };
}

/** The record with the contribution applied (never mutating the source). */
export function applyContribution(
  data: Record<string, unknown>,
  kind: ContributionKind,
  payload: ContributionPayload,
): Record<string, unknown> {
  const out = { ...data };
  if (kind === "correction") {
    for (const [field, value] of Object.entries((payload as CorrectionPayload).changes)) {
      out[field] = value;
    }
    return out;
  }
  const { type, target } = payload as RelationPayload;
  const existing = out.relation;
  const relations = Array.isArray(existing) ? [...existing] : existing ? [existing] : [];
  relations.push({ type, bibitem: { docidentifier: [{ content: target }] } });
  out.relation = relations;
  return out;
}

/** The record's YAML as the data repo holds it, with the contribution applied. */
export function applyContributionToYaml(
  yaml: string,
  kind: ContributionKind,
  payload: ContributionPayload,
): string {
  const loaded = loadYaml(yaml);
  if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
    throw new GitHubError("the data-repo record is not a YAML mapping", 0);
  }
  const updated = applyContribution(loaded as Record<string, unknown>, kind, payload);
  return `${dumpYaml(updated, { lineWidth: -1 })}`;
}

export class GitHubError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export interface GitHubUser {
  login: string;
  id: number;
  name: string | null;
  email: string | null;
}

const GITHUB_API = "https://api.github.com";

// The transport the GitHub calls ride (tests inject a fake).
let githubTransport: typeof fetch | undefined;

/** Test seam: override the outbound GitHub transport (undefined restores fetch). */
export function setGitHubTransport(transport: typeof fetch | undefined): void {
  githubTransport = transport;
}

function transport(): typeof fetch {
  return githubTransport ?? fetch;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "relaton-api-contributions",
  };
}

/** The GitHub user a contributor token names, or null when the token is not valid. */
export async function githubUser(
  token: string,
  fetchImpl: typeof fetch = transport(),
): Promise<GitHubUser | null> {
  const res = await fetchImpl(`${GITHUB_API}/user`, { headers: githubHeaders(token) });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new GitHubError(`GitHub /user answered ${res.status}`, res.status);
  const body = (await res.json()) as { login?: string; id?: number; name?: string | null; email?: string | null };
  if (!body.login || typeof body.id !== "number") return null;
  return { login: body.login, id: body.id, name: body.name ?? null, email: body.email ?? null };
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(encoded: string): string {
  const binary = atob(encoded.replace(/\s+/g, ""));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function githubJson<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) {
    throw new GitHubError(`${what} answered ${res.status}`, res.status);
  }
  return (await res.json()) as T;
}

export interface ContributionPullRequest {
  url: string;
  number: number;
  branch: string;
}

export interface OpenPullRequestOptions {
  token: string;
  repo: string;
  file: string;
  contribution: ContributionRow;
  fetchImpl?: typeof fetch;
}

/**
 * Open the data-repo pull request an approved contribution lands as:
 * a branch off main, one commit authored by the contributor, and the PR.
 */
export async function openContributionPullRequest(
  opts: OpenPullRequestOptions,
): Promise<ContributionPullRequest> {
  const fetchImpl = opts.fetchImpl ?? transport();
  const { token, repo, file, contribution } = opts;
  const headers = { ...githubHeaders(token), "Content-Type": "application/json" };
  const branch = `contribution/${contribution.id}`;

  const ref = await githubJson<{ object: { sha: string } }>(
    await fetchImpl(`${GITHUB_API}/repos/${repo}/git/ref/heads/main`, { headers }),
    "GitHub ref heads/main",
  );

  const fileRes = await fetchImpl(
    `${GITHUB_API}/repos/${repo}/contents/${encodeURIComponent(file).replace(/%2F/g, "/")}?ref=main`,
    { headers },
  );
  const current = await githubJson<{ content: string; sha: string }>(fileRes, "GitHub contents read");
  const original = fromBase64(current.content);
  const updated = applyContributionToYaml(
    original,
    contribution.kind,
    JSON.parse(contribution.payload) as ContributionPayload,
  );

  const author = {
    name: contribution.submitter_name || contribution.submitter,
    email: contribution.submitter_email
      || `${contribution.submitter_id ?? 0}+${contribution.submitter}@users.noreply.github.com`,
  };

  const createRef = await fetchImpl(`${GITHUB_API}/repos/${repo}/git/refs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: ref.object.sha }),
  });
  if (!createRef.ok) throw new GitHubError(`GitHub branch creation answered ${createRef.status}`, createRef.status);

  const commitMessage = contributionCommitMessage(contribution);
  const put = await fetchImpl(`${GITHUB_API}/repos/${repo}/contents/${encodeURIComponent(file).replace(/%2F/g, "/")}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      message: commitMessage,
      content: toBase64(updated),
      sha: current.sha,
      branch,
      author,
    }),
  });
  if (!put.ok) throw new GitHubError(`GitHub contents write answered ${put.status}`, put.status);

  const pr = await githubJson<{ html_url: string; number: number }>(
    await fetchImpl(`${GITHUB_API}/repos/${repo}/pulls`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: contributionPullRequestTitle(contribution),
        head: branch,
        base: "main",
        body: contributionPullRequestBody(contribution),
      }),
    }),
    "GitHub pull creation",
  );

  return { url: pr.html_url, number: pr.number, branch };
}

export function contributionCommitMessage(c: ContributionRow): string {
  const what = c.kind === "correction" ? "Correction" : "Relation addition";
  const first = c.rationale ? `: ${c.rationale.split("\n")[0]!.slice(0, 72)}` : "";
  return `${what} for ${c.doc_key} (${c.id})${first}`;
}

export function contributionPullRequestTitle(c: ContributionRow): string {
  const what = c.kind === "correction" ? "correction" : "relation addition";
  return `Contribution ${c.id}: ${what} for ${c.doc_key} (${c.flavor})`;
}

export function contributionPullRequestBody(c: ContributionRow): string {
  const lines = [
    "## Contribution",
    "",
    `- contribution: \`${c.id}\``,
    `- kind: ${c.kind}`,
    `- record: \`${c.flavor}\` / \`${c.doc_key}\``,
    `- submitted by: @${c.submitter}${c.submitter_name ? ` (${c.submitter_name})` : ""}`,
  ];
  if (c.rationale) lines.push(`- rationale: ${c.rationale}`);
  lines.push(
    "",
    "Opened by the Relaton Contribution API (relaton/relaton-api-js#181) after moderator approval.",
    "Review like any other data-repo change; merge to publish, or revert in one click to discard.",
  );
  return lines.join("\n");
}
