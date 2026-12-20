# Contribution API (relaton-api-js#181)

The corrections flywheel: community-proposed metadata corrections and
relation additions flow through an authenticated endpoint into a moderation
queue, and an approved contribution lands as a **pull request against the
target `relaton-data-*` repository**. Git is the review workflow — there is
no mutable database of truth, source records are never mutated in place, and
every approved change is a reviewable diff that can be reverted in one click.

## Flow

1. **Submit** — `POST /v3/contributions` with a GitHub access token as the
   bearer credential (`Authorization: Bearer <token>`; the worker verifies it
   with `GET https://api.github.com/user` and records the submitter's login,
   id, name and email).
2. **Moderate** — a moderator (the admin token) walks the queue:
   `POST /v3/contributions/{id}/review` (submitted → reviewing), then
   `POST /v3/contributions/{id}/approve` (reviewing → approved; opens the PR)
   or `POST /v3/contributions/{id}/reject` (reviewing → rejected, with a
   note). Transitions are conditional — a concurrent moderator never
   overwrites another's move (409 on a stale state).
3. **Land** — approve opens the PR: a branch `contribution/<id>` off main,
   one commit **authored by the contributor** (their GitHub name and the
   `<id>+<login>@users.noreply.github.com` address when GitHub hides their
   email), the record YAML with the contribution applied, and the pull
   request (`head` the branch, `base` main, body naming the contribution,
   the submitter and the rationale).

## Endpoints

| Request | Auth | Meaning |
|---|---|---|
| `POST /v3/contributions` | contributor (GitHub token) | Submit `{flavor, key, kind, payload, rationale?}` → 201 with `status: submitted`. |
| `GET /v3/contributions/{id}` | public | The contribution, its status and moderation history. |
| `GET /v3/contributions?status=&limit=` | admin | The moderation queue, newest first. |
| `POST /v3/contributions/{id}/review` | admin | `submitted → reviewing` (body `{reviewer?}`). |
| `POST /v3/contributions/{id}/approve` | admin | `reviewing → approved`; opens the data-repo PR (body `{note?}`). |
| `POST /v3/contributions/{id}/reject` | admin | `reviewing → rejected` (body `{note?}`). |

### Payloads

- **`correction`** — `payload: { "changes": { "<field>": <new value>, … } }`.
  The correctable fields are the top-level metadata fields: `title`,
  `abstract`, `edition`, `status`, `date`, `contributor`, `docidentifier`,
  `docnumber`, `series`, `keyword`, `uri`, `link`, `classification`, `note`,
  `source`.
- **`relation`** — `payload: { "type": "<relation type>", "target":
  "<related document identifier>" }`; appended to the record's `relation`
  list as `{ type, bibitem: { docidentifier: [{ content: target }] } }`.

The target `(flavor, key)` must exist in `documents_v2` (or as a
`document_realizations` row of that flavor); a mismatch answers 422.

## Configuration

- `ADMIN_TOKEN` — the admin bearer token (also the moderator credential).
- `GITHUB_TOKEN` — a GitHub token with repository write access on the
  target `relaton-data-*` repositories. Absent → `approve` answers 503
  ("the contribution PR token (GITHUB_TOKEN) is not configured"); the
  contribution stays `reviewing`.

## Storage

`contributions` (migration 0022) holds the submission, its moderation
fields (`status`, `reviewer`, `review_note`, `branch`, `pr_url`,
`pr_number`) and the submitter identity; `contribution_events` is the
append-only moderation log (status, actor, note, time) rendered as the
contribution's `history`.

## Implementation

- `packages/relaton-api/migrations/0022_contributions.sql`
- `packages/relaton-api/src/lib/contributions.ts` — input validation, the
  record patch (pure) and the GitHub client.
- `packages/relaton-api/src/routes/contributions.ts` — the routes.
- `packages/relaton-api/test/contributions.test.ts` — submission, the state
  machine, and the PR flow against a fake GitHub API.
