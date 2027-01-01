# api.relaton.org (Cloudflare Workers)

TypeScript rewrite of the Relaton public API, served entirely from Cloudflare
(Workers + D1 + R2). Replaces the Ruby/AWS Lambda deployment. Any organization
can deploy its own instance of this API — see [Deploying your own](#deploying-your-own).

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | Landing page with live coverage stats and a search demo |
| `GET /v3/documents/{key}` | One document by key — `Accept: application/json` (default) / `application/relaton+xml` / `application/yaml`; strong ETag + immutable caching, `If-None-Match` → 304, HEAD; unknown keys fall back through normalized tokens (case/spacing/hyphens). `<base> (all parts)` serves the synthesized all-parts aggregate; an undated key serves the most-recent-reference form of its edition; `publication_date_before=` / `publication_date_after=` (YYYY-MM-DD) select an edition by publication date. The JSON representation carries `availability` (`open` / `preview` / `commercial` / `unknown` — the flavour class the facet and the search filter count) and `access`, the places the document can be obtained from: the record's own normalised link (`role: publisher`, `reseller` for a resold designation), the recorded preview link (`role: preview`), and the other realizations of the same work (co-publisher editions and the authorised reseller's page, e.g. BSI's for an ASTM work). A key no dataset document answers may be a **remote-cache** identity (a DOI or ISBN, when its namespace is allowlisted — see [Remote cache](#remote-cache)): the answer is the item this API fetched, validated and stored from the upstream, served with `X-Relaton-Remote-*` provenance headers |
| `POST /v3/documents/batch` | Batch document fetch: `{"queries": ["ISO 9001:2015", {"query": "ISO 9001", "publication_date_before": "2010-01-01"}, {"query": "GB/T 15843", "all_parts": true}, {"query": "ISO/IEC DIR 1", "flavor": "iec"}, …], "format"?: "json\|yaml\|bibtex\|ris\|csl-json", "select"?: ["title", "date", …], "access"?: true}` → one result per query in request order, max 100 queries (bare strings and options objects may mix). Each query walks the same identity lanes as `GET /v3/documents/{key}` (stored key, publisher-qualified realization docid, normalised lookup keys, recorded identifiers, pubid slug, then the undated lane's newest edition; a bare code of an all-parts family answers its family aggregate) and reports `matched_by` (`key`/`lookup`/`slug`/`docid`/`undated`/`all_parts`/`range`/`remote`), `key`, `flavor`, `indexed_at`, `availability` and the record (or `content` in another format), plus `summary: {total, found, not_found, deferred, errors}`. Per-query options carry the GET parity selections: `flavor` (publisher realization), `publication_date_before`/`publication_date_after` (range selection and date filter) and `all_parts` (the synthesized `… (all parts)` aggregate); an invalid option value is a per-query `error` result and never fails the rest of the batch. `"access": true` adds the JSON `access` links GET returns (off by default: each found document reads its realization and sibling records, so a large JSON batch skips them; a follow-up GET carries them too). All identity lookups share one D1 batch and parallel R2 body reads; `select` (JSON only) projects top-level fields. A remote-cache identity (a DOI, an ISBN) the dataset misses answers from the remote cache (`matched_by: "remote"`): stored entries freely, the first 8 cold remote queries of a request fetched from the upstream; a cold remote key past that budget answers `status: "deferred"` (`reason: "remote_fetch_budget"`, `retryable: true`, counted in `summary.deferred`, not in `not_found`) and a retry answers it from the stored entries or the next fetch budget; a cold key fetched within the budget whose upstream could not answer (a transient failure or a rejected payload — the GET 503 cases) also answers `status: "deferred"` with `reason: "remote_upstream_unavailable"`, never `not_found` |
| `GET /v3/documents?q=&flavor=&doctype=&status=&year=&cursor=&limit=` | Key-ordered search with cursor paging (`Link: rel="next"`, `next_cursor`); RFC 9457 problem+json errors. A `q` of 3+ characters matches a substring of the primary identifier or of the title that the result shows (the English main title, or the first available title), in any script and any letter case, through the trigram index, and the titles in other languages by words through the keyword index (`documents_search_fts.other_titles`, migration 0027, relaton-api-js#369). A shorter `q` matches a substring of the identifier, the shown title or an other-language title. An item whose match is in an other-language title carries `highlight` — the matched title with the matched words in `<mark>`. The `fuzzy_hits` lane adds normalized-token matches |
| `GET /v3/documents/keys?flavor=&cursor=&limit=` | Every document key of one flavor, key-ordered, up to 50,000 a page (default 10,000) → `{keys, next_cursor, total}`. Each key resolves at `/v3/documents/{key}`; `total` is `doc_count` of `/v3/flavors`, which every ingest keeps equal to the rows of the flavor. Strong ETag, `If-None-Match` → 304, `Cache-Control: public, max-age=300`. Use it for sitemaps (#215) |
| `GET /v3/search?q=&flavor=&doctype=&status=&year=&availability=&semantic=&cursor=&limit=` | Relevance-ranked hybrid search: identifier pin, then keyword (bm25) + trigram + semantic lanes fused by weighted RRF, per-lane ranks on every item, each item's `availability` and an `availability` facet beside `flavor`/`doctype`/`status` — see [the rank contract](docs/search-rank-contract.md). The keyword lane searches docid, title, abstract and the titles in other languages (`other_titles`); `highlight` is the matched text — the other-language title snippet (`<mark>` around the matched words) when the keyword lane matched there, else the trigram lane's docid/title snippet. Each lane scores or orders at most 4,000 FTS matches (`laneCandidates`); the trigram lane returns matches in FTS match order (no rank sort). The semantic lane is opt-in (`?semantic=1`). `availability=` keeps one level in every lane, the identifier pin included |
| `GET /v3/documents/facets?q=&flavor=&year=&doctype=` | Per-field value counts for the current query — the drill-down filters: `publisher`, `doctype`, `flavor`, `year` and `availability` (`open` freely downloadable, `preview` a free preview link is recorded, `commercial` purchase required, `unknown` no recorded evidence) |
| `POST /v3/validate` | Citation validation (#182): `{references: [...]}` or `{text}` (one reference per line; list markers and titles after the first comma are dropped), optional `style`/`lang` → per reference `verdict` (`ok`/`warning`/`error`) with `parsed`, `resolved`, `dated`, `current`, `superseded`, `cited` checks and a `summary`; max 50 references; `?format=markdown` (or `Accept: text/markdown`) gives a report table. An undated reference is a warning that lists its editions as `alternatives` — the API never picks an edition for it |
| `GET /v3/resolve?q=&flavor=&limit=&cursor=` | Any identifier string → the `@pubid/pubid` grammar parse (`parse_ok`, `flavor`, `parsed`, `canonical`) + ranked candidate record keys, one per record at its best tier: `exact` (record key, or the same id by the pubid model) > `lookup` / `slug` / `docid` (identity lanes) > `dated` > `undated` (newest first) > `subset` (adds a part or a copublisher) > `supplement` (all confirmed by the pubid subset match) > `substring` > `fuzzy` (trigram; these two only when nothing else matched). Cursor paging (`cursor` → `next_cursor`, `Link: rel="next"`) continues the ranked list while it has more. Candidates are discovery aids, never authority. Every flavor parses through its `@pubid/pubid` worker entry. The leading publisher token of the input selects its grammar first (e.g. `IEEE …` reads with the ieee grammar without trying the earlier ones; an adoption prefix such as `ANSI/…` keeps the full try order). The PARG flavors and itu load the shared wasm on first use. Wire types: `ResolveResponse` from `@relaton/api` |
| `GET /v3/flavors`, `GET /v3/version` | Per-flavor coverage — `[{flavor, repo, last_modified, indexed_at, doc_count, index_sha256, ingest}]`, flavor-ordered; `ingest: false` marks a dataset the fleet no longer ingests (a combined dataset supersedes it, so its `indexed_at` is frozen by decision); release + model versions |
| `GET /v3/updates?since=YYYY-MM-DD` | Per-flavor last update → `{generated_at, flavors: [{flavor, repo, doc_count, updated_at, indexed_at, index_sha256, ingest}]}`, flavor-ordered. `updated_at` is the dataset's own last-update date — the machine index manifest's `generated`, stamped on ingest as `last_modified` — falling back to `indexed_at` while it is null. `since` (a date, or a full ISO timestamp; a bare date reads at its UTC day start) keeps only record sets whose `updated_at` is on/after that point; an invalid value is 400 problem+json. Strong ETag, `If-None-Match` → 304, `Cache-Control: public, max-age=60` |
| `GET /schema`, `GET /schema/relaton-{bib-item,ietf-item}.json` | The model JSON Schemas (draft 2020-12), served from the `relaton` npm package |
| `GET /openapi.json`, `GET /docs` | OpenAPI 3.1 spec + Scalar UI |
| `POST /graphql` | GraphQL across all flavors. The schema is derived from the Relaton model schema served at `/schema/relaton-bib-item.json`: one GraphQL type per model definition (`BibliographicItem`, `Title`, `Docidentifier`, `Contributor`, `Date`, `Relation`, `Ext`, …) and every model attribute as a field, resolved by attribute name from the stored record JSON. `document(key)` resolves through the same identifier lanes as the REST document route (the remote cache included: a DOI or ISBN key answers the fetched item); `documentsByKeys(keys: [ID!]!)` resolves up to 100 identifiers or keys in one operation (results aligned with the input and `null` where unknown; remote-cache keys: stored entries freely, the first 8 cold remote keys of the operation fetched from the upstream, and a cold remote key past that budget is `null` here); `documentsByKeysStatus(keys: [ID!]!)` is the same lookup with each key's `status` (`found` | `not_found` | `deferred`), `deferred`/`retryable` booleans and `reason` (`remote_fetch_budget`), so a caller can tell a deferred cold remote key from a checked miss; `documents(key/flavor/title/year/doctype/status/contributor/relation, first/after)` searches; `flavors` and `version` complete the surface. API extension fields: `key`, `flavor`, `indexedAt`, opt-in `xml` from R2, `raw` (the stored JSON exactly as stored), `unmodeled` (stored properties the model type does not declare, or whose shape differs — lossless), and `relation { target item }` traversal. Per-request batching fetches the documents of one operation in a single D1 batch instead of one query per field. GraphiQL playground at GET `/graphql` |
| `POST /admin/ingest/:flavor` | Chunked ingestion (Bearer `ADMIN_TOKEN`) |
| `POST /admin/remote-fetch` | Warm the remote cache (Bearer `ADMIN_TOKEN`): `{"identifiers": ["10.1002/9781118653128", …]}` → per-identifier outcome plus the cache's size and per-host load. The only way in besides a cold read; there is no public write |
| `GET /admin/freshness` | Freshness SLA report (Bearer `ADMIN_TOKEN`): `{ok, checked_at, sla: {lag_hours, age_hours}, flavors, problems}` — the `ingest: true` flavors whose `indexed_at` is older than 26 h or lags its `last_modified` by more than 48 h |

The public API is read-only and requires no authentication.

## Architecture

- **Worker** (`src/`): Hono + `@hono/zod-openapi` (REST/OpenAPI), `graphql-yoga`
  (GraphQL). Pure lookup layer — no document conversion at request time.
- **D1**: the cross-flavor index. `documents` rows carry normalized lookup
  keys (`norm`, `undated_norm`, `allparts_norm`); `docids` holds every
  identifier variant including pubid-canonical ones.
- **R2**: full bibdata XML per document at `<flavor>/<path>`, produced by the
  Ruby relaton gem at ingestion time so responses are byte-compatible with
  the old API.
- **`packages/pubid-ts`**: TypeScript port of the pubid identifier parser.
  Query codes are canonicalized with it (update_codes rules + grammar +
  canonical render). Validated against a golden corpus generated from Ruby
  pubid over real docids — 100% canonical/year parity
  (`packages/pubid-ts/test/corpus.json`, regenerate with `tools/gen_corpus.rb`).
- **Ingestion** (`tools/`): Ruby (relaton + pubid gems) walks a
  `relaton-data-*` checkout, converts YAML or IETF bibxml into bibdata XML,
  extracts lookup keys and pubid-canonical variants, emits JSON chunks;
  `post_chunks.sh` uploads them through the admin endpoint (idempotent
  upserts, resumable via `.posted-*` markers). `tools/backfill.sh` runs all
  local clones; `.github/workflows/ingest.yml` keeps data fresh on a schedule.

`ingest.yml` has three triggers:

- **Push dispatch.** Each `relaton-data-*` repo sends `relaton-data-update` on push. The run ingests that flavor, unless its `configs.yml` row sets `ingest: false`.
- **Weekly sweep** (Monday 03:00 UTC). The run ingests every ingest member of `configs.yml`.
- **Hourly stale sweep** (minute 17). The run ingests only the stale flavors. A stale flavor has a published `manifest.json` sha256 that is not equal to its `index_sha256:<flavor>` row in `meta`.

All ingest jobs use the `ingest-d1` concurrency group. GitHub keeps only one pending run in a group, so a newer run cancels a waiting dispatch. The hourly stale sweep ingests that flavor within one hour. The stale sweep does nothing while another scheduled ingest run is in progress.

### Lane keys

The `documents_search` columns `norm`, `undated_norm` and `allparts_norm` are
the lane keys. Three paths write them: `POST /admin/ingest-v2/:flavor`,
`POST /admin/build-search`, and the CLI bulk dump (`ingest --v2 --dump-sql`).
All three use one derivation:

- The record's primary docid is parsed with the pubid flavor of its collection
  (`3gpp` → `tgpp`, `itu-r` → `itu`, `rfcs` and `rfcsubseries` → `ietf`).
- A parsed docid gets `laneKeysOf(id)` from `@pubid/pubid/dist/lane-keys.js`.
- A docid that does not parse, or a collection with no pubid grammar, gets
  `laneKeysFrom(docid, {})`.

To count the stored keys that a change would rewrite, without a write:

- Before a merge, run the `d1-diff` workflow on the branch with
  `mode=lane-keys`. It reads `documents_search` and derives the keys with the
  node grammars (an estimate).
- After a deploy, run the `backfill-search` workflow with `dry_run`. It calls
  `/admin/build-search?dry_run=1` on every page (the exact counts).

To move the stored rows to the current keys, run `backfill-search` without
`dry_run`. It first writes the D1 Time Travel bookmark to the job summary.

The walk writes only the rows that change, but it reads every row. On a
database near its D1 limit, the reads can cause a 503 on the public API.
Use these inputs to lower the read load:

- `limit`: the rows in each page (1-500, default 300).
- `page_wait`: the seconds to wait between pages (default 0).
- `cursor` and `end_key`: walk only the keys after `cursor`, and stop after
  the page whose last key reaches `end_key`. For example, `cursor=NIST HB`
  and `end_key=NIST HC` read only the `NIST HB` keys.

To roll back the keys, restore the database that the job summary names to
the bookmark: `wrangler d1 time-travel restore <database> --bookmark=<bookmark>`.
This restores every table, so it also removes each ingest after the bookmark.
A restore to a point before the re-key brings back rows with the legacy keys.
These rows do not match a lookup until you run `backfill-search` on that database.

## Development

```sh
npm install
npm run dev              # wrangler dev on :8787 (local D1/R2 state)
npm test                 # vitest (workers pool) + pubid-ts corpus parity
npm run typecheck
npm run db:migrate:local # apply migrations/ to local D1
```

Local secrets go in `.dev.vars` (gitignored):

```
ADMIN_TOKEN=<random string, e.g. openssl rand -hex 32>
```

## Deploying your own

Everything runs on Cloudflare's free-tier-eligible stack. You need: a
Cloudflare account, the wrangler CLI (`npm i -g wrangler`), and this repo.

### 1. Cloudflare API token

Create a custom token at dash.cloudflare.com → My Profile → **API Tokens →
Create Token → Custom Token**, then export it:

```sh
export CLOUDFLARE_API_TOKEN=<token>   # keep out of shells/logs where possible
export CLOUDFLARE_ACCOUNT_ID=<account id>
```

Required permissions:

| Scope | Permission | Why |
|---|---|---|
| Account → Workers Scripts | Edit | Deploy the Worker |
| Account → D1 | Edit | Create/migrate the index database |
| Account → Workers R2 Storage | Edit | Bibdata blob bucket (activate R2 once in the dashboard) |
| Account → Workers KV Storage | Edit | Optional |
| Account → Workers Tail | Read | `wrangler tail` debugging |
| Account → Account Settings | Read | Wrangler account resolution |
| Zone (your domain) → Workers Routes | Edit | Attach a custom domain |
| Zone (your domain) → DNS | Edit | DNS record for the custom domain |

No Cloudflare token is needed for the public API itself — only for deploys,
ingestion, and DNS. The ingest endpoint authenticates with `ADMIN_TOKEN`,
which is just a random string you generate yourself (`openssl rand -hex 32`).

### 2. Create resources and deploy

```sh
npx wrangler d1 create <name>          # put the printed database_id in wrangler.jsonc
npx wrangler r2 bucket create <bucket> # bucket name goes in wrangler.jsonc
npx wrangler d1 migrations apply <name> --remote
echo "<your admin token>" | npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy                    # live at https://<worker>.<subdomain>.workers.dev
```

`API_VERSION` in `wrangler.jsonc` `vars` controls what `/v3/version` reports.

### 3. Custom domain

With the zone on the same Cloudflare account, a Workers route takes
precedence over existing origin DNS, so no records need to change:

```sh
curl -X POST "https://api.cloudflare.com/client/v4/zones/<zone_id>/workers/routes" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"pattern": "api.example.org/*", "script": "<worker-name>"}'
```

(If the hostname has no DNS record yet, add any proxied record — e.g.
`A 192.0.2.1` proxied — and attach the route as above.) Rollback is deleting
the route.

### 4. Load data

```sh
cd tools
bundle install   # see RELATON_GEM/PUBID_GEM below
bundle exec ruby build_ingest.rb -r /path/to/relaton-data-iso -f iso -o out/iso
./post_chunks.sh out/iso https://<your-host> <ADMIN_TOKEN>
```

Ingest supports three source shapes: relaton YAML v1.5 (`docidentifier`),
legacy v1.2 (`docid`/`id`, via the gem's HashParserV1), and IETF bibxml
(`<reference>`). Re-posting is idempotent. The Ruby side needs the relaton v3
APIs and the pubid monorepo; if the released gems are too old, point the
Gemfile at git sources:

```sh
export RELATON_GEM=git:https://github.com/relaton/relaton#main
export PUBID_GEM=git:https://github.com/pubid/pubid#main
```

### 5. CI (GitHub Actions)

| Setting | Kind | Used by |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | secret | `deploy` — typecheck, tests, D1 migrations, `wrangler deploy` on push to main; `ingest` — D1 imports and the dump's R2 body puts (R2 Storage: Edit) |
| `CLOUDFLARE_ACCOUNT_ID` | secret | `deploy` |
| `CLOUDFLARE_ADMIN_TOKEN` | secret | `ingest` — weekly rebuild+post of every `relaton-data-*` flavor |
| `RELATON_GEM` | variable | `ingest` — gem source (git URL or released version constraint) |
| `PUBID_GEM` | variable | `ingest` |

```sh
gh secret set CLOUDFLARE_API_TOKEN --repo <org>/<repo> --body "$CLOUDFLARE_API_TOKEN"
gh secret set CLOUDFLARE_ADMIN_TOKEN --repo <org>/<repo> --body "$ADMIN_TOKEN"
gh variable set RELATON_GEM --repo <org>/<repo> --body "git:https://github.com/relaton/relaton#main"
```

## Compatibility notes

- Error semantics match the Ruby API: 400 missing `code`, 404 not found;
  any non-200 is a miss for gem clients.
- Dataset horizon on an unknown key's 404 (relaton-api-js#354): a key no
  dataset document answers carries `X-Relaton-Flavor`,
  `X-Relaton-Dataset-Last-Modified` (the flavor's last dataset commit,
  `flavors_v2.last_modified`), `X-Relaton-Dataset-Indexed-At`, and
  `X-Relaton-Negative: authoritative | provisional`. `authoritative` means
  the key is dated and its edition year is strictly before the horizon year
  — the dataset's holdings for that year are complete — and only that 404
  gets `Cache-Control: public, max-age=300`. Undated keys, keys in the
  horizon year, keys that do not parse, and flavors with no `flavors_v2`
  row are `provisional` (or carry no horizon headers). The remote-cache
  negative keeps `X-Relaton-Cache: negative` and carries no horizon.
- Identifier matching follows pubid semantics: query codes are
  canonicalized (update_codes rewrites, stages/supplements/directives
  grammar) before lookup, with copublisher and scope-wrapper fallbacks.
- `all_parts` returns the synthesized "(all parts)" aggregate record (relaton-api-js#300), as the Ruby gem's `HitCollection#to_all_parts` builds it: from the part-bearing members of the family (parsed with pubid; the `part` column is not required), the base record is the lowest numeric part (newest docid on a tie). Its title parts are dropped and each language's main title is re-joined from the remaining titles, identifiers are rewritten to the all-parts form (`ISO 19115 (all parts)`, `ISO 19115(E) (all parts)`, `urn:iso:std:iso:19115:ser`), redundant `iso-undated` identifiers are dropped, status and date are removed, and `structuredidentifier` loses its part/date. An `instanceOf` relation to the original record is appended, followed by one `instanceOf` per other part (docid descending). The answer has no stored XML (406 on XML). A family with no part-bearing member answers 404 (the gem's `HitCollection#fetch_doc` returns a single hit unchanged, which would not match the API's `(all parts)` key); a single part-bearing member still yields the aggregate form.
- Undated query keys return the most-recent-reference form of the resolved edition (relaton-api-js#300): docidentifier years are dropped with pubid's own `fromHash` (`ISO 19115-1:2014` → `ISO 19115-1`, `ISO 19115-1:2014(E)` → `ISO 19115-1(E)`, URNs unchanged), a redundant `iso-undated` identifier is dropped, `abstract` and `date` are removed, `id` is recomputed without the date, the `structuredidentifier` date is removed, and an `instanceOf` relation to the dated record is appended. Keys that are not identifiers, or records whose own docid is undated, are served as stored, and non-pubid keys resolve through normalized lookup tokens as before. Undated answers have no stored XML (406 on XML).
- Publication date ranges (`?publication_date_before=YYYY-MM-DD` exclusive, `?publication_date_after=YYYY-MM-DD` inclusive; an invalid value is 400 problem+json) select an edition of the key: rows of the key's `undated_norm` family lane whose `year` is inside the range (before: `year > before's year` excluded; after: `year < after's year` excluded), newest first, then the first whose published `at` satisfies the full-date bounds (a dated query key is first restricted to its own identifier year). The selected record gets `filter_item_by_date` applied: relations whose date falls outside the range are dropped, non-published dates at/after the before cut-off are removed, and a withdrawn stage 95.99 rewinds to 60.60 when every `obsoletedBy` successor postdates the cut-off. Reduced fidelity: relation dates fall back to a `:<year>` in the primary docid/formattedref as Jan 1 (no month/day); partial stored dates (`2014-04`) read as the first of the month/year; the family is the `undated_norm` lane, not the gem's full pubid subset match (no partless-to-parts widening, no base-chain/copublisher matching); a query key whose derived lane keys match no family rows is a 404; `keep_year` is not exposed. Undated keys under a range are served in the most-recent-reference form, as in the gem.
- Transformed answers (all parts, undated keys, publication date ranges, and the `filter_item_by_date` edit) are JSON/YAML only: XML requests answer 406 because no transformed bibdata XML blob exists. Their edge-cache entries are tagged with the transform so they never collide with the stored document's answer.

## Remote cache

A key no dataset document answers may still be an identity this API can answer
itself: a **shared read-through cache** for fetch results that are not curated
datasets — **DOI** (Crossref, relaton-api-js#308) and **ISBN** (OpenLibrary,
#308). The motivation is the fleet's compile traffic — one Wiley book DOI
carries 25 `has-part` relations, so a cold fetch costs a client five slow
upstream calls, and every client paid them separately
(metanorma/metanorma-pdfa#196, relaton/relaton#907).

**Enabled in the deployed configuration**: `wrangler.jsonc` sets
`REMOTE_CACHE_NAMESPACES: "doi,isbn"`. Three `vars` gate it:

| Var | Meaning |
|---|---|
| `REMOTE_CACHE_NAMESPACES` | the namespace allowlist, comma-separated (`doi,isbn`). Absent or empty = off: every key answers from the dataset alone, as before |
| `REMOTE_CACHE_DISABLED` | the kill switch: any truthy value turns reads *and* writes off, without touching the allowlist |
| `REMOTE_CACHE_READ_ONLY` | serve-only mode: stored entries answer, nothing is fetched and nothing is written |

### Read path

`GET /v3/documents/{key}` resolves a **dataset document first**, then a
remote-cache entry:

- Keys are **canonicalized before any lookup**: `doi:10.1002/9781118653128`,
  `https://doi.org/10.1002/9781118653128`, `http://dx.doi.org/…` and the bare
  `10.1002/9781118653128` are one entry, and a DOI is lower-cased (it is
  case-insensitive). A miss on one spelling can never be cached for another.
  An ISBN is one entry as its ISBN-13: `isbn:9780306406157`, the hyphenated
  printed form, `ISBN 0-306-40615-2`, `urn:isbn:…` and the ISBN-10
  `0306406152` all map to `isbn:9780306406157` (the ISBN-10 gets the 978
  prefix and a recomputed check digit, as `Relaton::Isbn::Isbn#parse` does);
  an ISBN whose check digit does not hold is not an ISBN and never becomes an
  entry.
- JSON (default), `application/relaton+xml` and `application/yaml`; one strong
  ETag per representation, `If-None-Match` → `304`, `HEAD` with headers only.
- `Cache-Control: public, max-age=<fresh window left>, stale-while-revalidate=<stale window left>`.
- Provenance: `X-Relaton-Cache` (`hit` | `stale` | `miss` | `negative`),
  `X-Relaton-Remote-Namespace`, `X-Relaton-Remote-Age` (seconds since the item
  was fetched), `X-Relaton-Flavor`, and — on a stale answer —
  `Warning: 110 - "Response is stale"` plus `X-Relaton-Remote-Stale-Reason`.
- A **source-confirmed miss** answers the ordinary 404 problem with
  `X-Relaton-Cache: negative`. An upstream that cannot answer, with nothing
  stored, answers `503` + `Retry-After: 60` and the problem type
  `https://api.relaton.org/problems/remote-unavailable` — never a 404, so a
  consumer falls back to its own flavor path instead of caching "not found".
- A stale entry answers immediately and revalidates in the background, so a slow
  or failing upstream never turns a cached document into a 503.

### Write path

Server-side only: nothing a client sends is ever stored, and there is no URL
parameter — only an adapter of this build can reach an upstream, and only for the
namespace it owns. On a miss the Worker fetches `doi.org/ra/{doi}` for the
registration agency, `api.crossref.org/works/{doi}` for the work, and then in
parallel the three enrichments the Ruby gem performs: the related works' titles
in **one batched lookup per 20 relations** (`filter=doi:…&select=DOI,title`) where
the gem spends a request per relation, the parent book of a book part, and the
publisher location of a chapter. Each enrichment runs inside its own failure —
one that fails leaves the field out instead of failing the fetch
(relaton/relaton#907).

An ISBN key takes one upstream call: `https://openlibrary.org/api/volumes/brief/isbn/<isbn13>.json`,
the endpoint `Relaton::Isbn::OpenLibrary` reads, mapped field for field as the
gem's `Relaton::Isbn::Parser` does (title and subtitle, the ISBN as the
primary `ISBN` docidentifier, the record URL as `source`, authors as person
contributors with role `author`, publishers as organization contributors with
role `publisher`, `publishDates`, `publish_places`, `ext.flavor = "isbn"`). A
record whose `details.bib_key` names another ISBN, or that fails the model, is
rejected and nothing is stored.

**Batch and GraphQL.** `POST /v3/documents/batch`, GraphQL `document(key)`,
`documentsByKeys(keys)`/`documentsByKeysStatus(keys)` and relation traversal
answer a remote identity the dataset misses from the same cache
(`matched_by: "remote"` in a batch): a stored entry answers freely (fresh or
stale, and a negative answer is a checked miss), and the **first 8 cold remote
keys of one request** are fetched from the upstream in request order, so one
request never turns into a burst against an upstream (relaton-api-js#308,
`lib/remote/lookup.ts`). The cold remote keys past that budget are **deferred,
not missed** (relaton-api-js#407): a batch result marks them
`status: "deferred"` with `reason: "remote_fetch_budget"` and `retryable: true`
(counted in `summary.deferred`, not `summary.not_found`), GraphQL
`documentsByKeysStatus` reports the same status, `documentsByKeys` returns
`null`, and a retry finds the fetched keys stored — answering them without
spending the budget — so the budget reaches the deferred keys. A cold key
fetched within the budget whose upstream could not answer — a transient
failure or a rejected payload, the cases GET answers 503 remote-unavailable
for — is **unavailable, not missed**: the batch marks it `status: "deferred"`
with `reason: "remote_upstream_unavailable"` and `retryable: true` (counted in
`summary.deferred`, not `not_found`), and GraphQL `documentsByKeysStatus`
reports the same status and reason; only a stored negative, an
upstream-confirmed miss or a key no enabled namespace claims is `not_found`.
A GET of §Read path is never limited: a single key always fetches on a miss.

`POST /admin/remote-fetch` is the operator's door: a list of identifiers, each
fetched and stored exactly as a cold read would, and the cache's status (row and
byte counts, per-host breaker state) in the same answer.

Guard rails, all in `src/remote/upstream.ts`:

- a 6 s per-attempt timeout inside a 15 s per-fetch budget;
- at most 3 attempts, retried only on a throttle, a 5xx or a transport failure
  (a 4xx is an answer), with the upstream's own `Retry-After` — delta-seconds
  only — or `X-Rate-Limit-Interval` as the backoff. A `Retry-After` longer than
  2 s is obeyed by abandoning the call rather than retrying inside it;
- per-host concurrency 3 (Crossref), 2 (doi.org) and 2 (openlibrary.org) with
  a 100–200 ms minimum gap, so a burst of cold keys cannot fan out into a
  burst against one host;
- a per-host circuit breaker: 5 consecutive failures open it for 30 s, then one
  probe goes through;
- concurrent misses of one key share a single upstream fetch.

**Identity validation.** Only a validated, identity-matching item is stored: the
Crossref payload's DOI must equal the requested DOI, the built item must claim
it as a `DOI` docidentifier, and the item must pass the relaton model
(`parseItem`). Anything else stores nothing and answers 503.

### Storage and TTL

Migration `0023_remote_cache.sql`. D1 holds **metadata only**: namespace,
canonical key, status (`ok`/`not_found`), flavor, reason, model version, grammar
hash, upstream `ETag`/`Last-Modified`, `fetched_at`, `valid_until`, `stale_until`,
source URL, content hash and payload bytes. R2 holds the normalized item JSON —
which *is* the JSON representation, so its sha256 is that representation's ETag —
and the generated XML, at `remote/<namespace>/<sha256 of the identifier>.{json,xml}`:
the convention a dataset document's blob uses, and equally evictable.

TTL per namespace. DOI: **6 h fresh, a 30-day stale window, 1 h negative** (an
expired miss is asked about again, never repeated — a negative entry has no stale
window). ISBN: **7 days fresh, a 30-day stale window, 6 h negative** — book
metadata is far more stable than a DOI's. An upstream `Cache-Control: max-age`
is honored within 60 s to 7 days.

**Invalidation is by version, not by deletion.** Every row carries the relaton
model version (the schema pin `relaton` ships) and its adapter's grammar hash; an
entry produced under another one is not servable and is refetched. A mapping
revision (`DOI_GRAMMAR_VERSION`), a relaton-ts bump or a model change therefore
invalidates the namespace on the next read, and nothing is dropped blindly.

### Adapters

`src/remote/adapters/`: `doi` and `isbn`. The `doi` adapter maps a Crossref
work field for field as the Ruby gem's `Relaton::Doi::Parser` does (the type
and relation tables, the title/subtitle/short split, the DOI/ISBN/ISSN
identifiers with the `issn.<type>` spelling, the source URIs, the contributor
set, the place split, the extent, the series, the medium, the `ext` doctype) —
so a cached item and a gem-built item are the same record to a client. A
**DataCite** DOI is a miss, not a *cached* miss: it answers 404 and stores
nothing, so a real DOI is never poisoned as absent. The `isbn` adapter maps
the OpenLibrary brief-volume record as `Relaton::Isbn::Parser` does (above).
A new upstream (DataCite, an expensive flavor lookup) is a namespace + adapter
entry and no route change.

### Remote cache metrics

One Analytics Engine datapoint per remote event, under the index
`remote_cache`: `blob1` = event (`hit`, `stale`, `miss`, `negative`,
`negative_expired`, `not_modified`, `unsupported`, `upstream_error`,
`identity_rejected`, `revalidate_failed`, `r2_miss`), `blob2` = namespace,
`blob3` = the upstream host, `blob4` = the reason, `blob5` = the key (capped at
128 chars); `double1` = 1, `double2` = upstream ms, `double3` = payload bytes,
`double4` = cache age in seconds, `double5` = upstream calls, `double6` =
retries, `double7` = the 304 flag, `double8` = the stale-serve flag.

```sql
SELECT blob1 AS event, SUM(_sample_interval) AS n,
       quantileWeighted(0.95, double2, _sample_interval) AS upstream_p95,
       SUM(double5 * _sample_interval) / SUM(_sample_interval) AS calls_per_read
FROM relaton_api_requests
WHERE index1 = 'remote_cache' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY event ORDER BY n DESC;
```

The two alert-worthy signals are a sustained `upstream_error` /
`revalidate_failed` rate (the upstream, or our budget for it, is in trouble) and
a growing `negative` count (a negative cache filling up). Either is a reason to
set `REMOTE_CACHE_DISABLED=1` and read `POST /admin/remote-fetch` for the row and
byte counts and the per-host breaker state.

## Observability

Every served response writes one Analytics Engine datapoint (dataset
`relaton_api_requests`): index = collapsed route label, blobs = method /
key / flavor, doubles = status and duration in ms (the `grammar_miss`
datapoints below use other fields). Query it with
[Workers Analytics SQL](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/)
— p50/p95 latency per route:

```sql
SELECT index1 AS route,
       quantileWeighted(0.5, double2, _sample_interval) AS p50,
       quantileWeighted(0.95, double2, _sample_interval) AS p95,
       SUM(_sample_interval) AS requests
FROM relaton_api_requests
WHERE timestamp > NOW() - INTERVAL '1' DAY AND index1 != 'grammar_miss'
GROUP BY route ORDER BY requests DESC;
```

Latency budget: search (`/v3/documents`, `/v3/search`), `/v3/resolve` and
`/v3/documents/{key}/timeline` must answer within 200 ms at p95 (#175). The daily
`.github/workflows/latency-budget.yml` reads the p95 of the 200 answers of
the last 24 hours per budgeted route. `tools/latency_budget.mjs` holds the
budgets and judges the result. The table also shows the share of the edge
cache hits, which does not change the result. An over-budget route opens or updates the
"fleet latency: over budget" issue. A run with every route in budget closes
it. A route with fewer than 50 requests or no data in the window makes the
run inconclusive, and the issue stays as it is. No data for every route
fails the job. Run it on demand with an `hours` input. It uses the same
`CLOUDFLARE_API_TOKEN` as the grammar-misses workflow.

Freshness SLA (#358): a flavor the fleet still ingests (`ingest: true`; a
retired dataset has `ingest: <flavor> = 'false'` in `meta`) must have an
`indexed_at` no more than 26 h old — the hourly stale sweep re-stamps an
unchanged dataset when it verifies it, so only a flavor that stopped being
swept fails this — and no more than 48 h after its `last_modified`
(`last_modified` is a date at UTC midnight; an ingest-enabled flavor's index
generation trails it by at most two days). `GET /admin/freshness` evaluates
the SLA over `flavors_v2`: `{ok, checked_at, sla: {lag_hours, age_hours},
flavors, problems}`, each problem `{flavor, problem: "lag" | "age", detail,
hours}`. `lib/freshness.ts` holds the rules, `test/freshness.test.ts` the
cases. The re-ingest triggers are the hourly stale sweep (a manifest whose
`sha256` moved from `index_sha256:<flavor>` is ingested; an unchanged one is
verified) and the `relaton-data-update` repository dispatches.

Phase timing (#295): the datapoint has more fields after the ones above.
`blob4` is `cold` for the first request of an isolate, else `warm`. `blob5`
is the edge cache result (`hit`, `miss`, or empty when the route has no edge
cache). `double3` is the grammars tried by the input parse, `double4` the
engines that the input parse loaded, `double5` the sum of the D1
`meta.duration` (ms), and `double6` the sum of the D1 `meta.rows_read`.
The row parses of `/v3/resolve` have their own counters in `Server-Timing`
only (`row_parses`, `row_cache_hits`, `row_engines`). Every D1 query the
budgeted GET routes run reports its totals, including the `/v3/documents`
listing without `q` and the `/v3/search` lanes. The
`trigram` phase of `/v3/documents?q=` is present only when the text search
does not fill the page: a full page has no `fuzzy_hits`. The first page of a
`q` with a space also skips it, because the phase can only repeat the items.
A long ASCII `q` searches only its 6 rarest trigrams, and the query then tests
the text of each row. `src/lib/common_trigrams.ts` holds the most common
trigrams of the corpus. To make it again, send one docid or title per line to
`node tools/common_trigrams.mjs`. The answers of
`/v3/resolve`, `/v3/documents`, `/v3/search` and the timeline from D1 also have a
`Server-Timing` header with the wall time of each phase, the D1 totals, and
the counters. An edge cache hit has `Server-Timing: edge;desc="hit"`. The
Workers clock moves only on I/O, so a phase of CPU work only (the parse)
shows 0 ms: read its counters. `/v3/search` skips the semantic lane while
the Vectorize index reports no vectors (the metadata is cached per isolate
for five minutes), so an unpopulated index costs no Workers AI call.
Split the p95 by cold or warm isolate and by edge cache result:

```sql
SELECT index1 AS route, blob4 AS isolate, blob5 AS edge,
       quantileWeighted(0.95, double2, _sample_interval) AS p95,
       quantileWeighted(0.95, double5, _sample_interval) AS d1_p95,
       SUM(double3 * _sample_interval) / SUM(_sample_interval) AS grammars,
       SUM(double4 * _sample_interval) / SUM(_sample_interval) AS engines,
       SUM(double6 * _sample_interval) / SUM(_sample_interval) AS rows_read,
       SUM(_sample_interval) AS requests
FROM relaton_api_requests
WHERE index1 IN ('/v3/documents', '/v3/resolve', '/v3/search') AND double1 = 200
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY route, isolate, edge ORDER BY route, p95 DESC;
```

Grammar misses: every `/v3/resolve` input that no worker grammar parses
also writes a datapoint with index `grammar_miss` (contract probes, which
send `X-Relaton-Probe`, are skipped) (blob1 = input, capped at
256 chars; blob2 = reason, `no_grammar` | `engine_unavailable`; blob3 = the
`flavor` hint) and a `grammar_miss` log line. The weekly
`.github/workflows/grammar-misses.yml` ranks them and posts the top 100 to
the "grammar misses: weekly" issue — the pubid-grammar rounds backlog. Run
it on demand with a `days` input. Its `CLOUDFLARE_API_TOKEN` needs the
"Account Analytics: Read" permission. The same run uploads every datapoint
of the window (the newest 10,000) as a `pubid-grammar-miss/v1` JSONL
artifact (`tools/grammar_miss_jsonl.mjs`, format in pubid-grammar
`docs/TELEMETRY-INTAKE.md`). Feed it to `rake telemetry:triage[<file>]` in
pubid-grammar. The datapoint's double2 is the full input length. The
export leaves out a capped input, because the intake needs each input
exactly as received. The repository is public, so any GitHub user can
download the artifact. It holds the raw inputs and expires after 14 days.
The ranking query by hand:

```sql
SELECT blob1 AS input, blob2 AS reason, SUM(_sample_interval) AS misses
FROM relaton_api_requests
WHERE index1 = 'grammar_miss' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY input, reason ORDER BY misses DESC LIMIT 100;
```

Structured logs are single-line JSON (`{"event": ...}`) readable in
`wrangler tail --format json` and Workers Logs. `r2_miss` is the
alert-worthy event — after a flavor's ingest it should sit at ~0; a
sustained nonzero rate means the D1 rows and the R2 blobs have diverged
(re-run the flavor's ingest). `route_unmatched` logs every 404 so gaps
in the surface surface in the logs.

Rate limiting: the worker reads an optional `RATE_LIMITER` rate-limit
binding and applies it to the public write endpoints (`/mcp`,
`/create/preview`); reads stay unlimited (they are pure GETs over
D1/R2). To enable, add the binding in `wrangler.jsonc`:

```jsonc
"unsafe": { "bindings": [{
  "name": "RATE_LIMITER", "type": "ratelimit",
  "namespace_id": "1001",
  "simple": { "limit": 100, "period": 10 }
}] }
```

## Status

`GET /v3/flavors` is the public health signal: per-flavor coverage (repo,
index timestamp, doc count, `ingest`). A flavor row with `ingest: false` is
a dataset a combined one supersedes (relaton/support's `configs.yml`): the
sweep never re-ingests it, its `indexed_at` is frozen by decision, and the
freshness census does not expect it to move (`ids`, `rfcs`, `rfcsubseries`,
`itu-r` today). Any other flavor row with a stale `indexed_at` or a
dropped count means its ingest wave did not finish — re-run
`relaton-api ingest <flavor> --v2`.

## Runbook

- **Remote cache off** — set `REMOTE_CACHE_DISABLED: "1"` in `wrangler.jsonc` `vars` and deploy. Reads and writes stop at once; the D1 rows and R2 blobs stay (nothing is deleted), so clearing the var resumes serving them. `REMOTE_CACHE_READ_ONLY: "1"` is the middle state: stored entries answer, no upstream is called. Sizes and breaker state: `POST /admin/remote-fetch` with an empty body.
- **Rollback** — `npx wrangler rollback list` / `npx wrangler rollback <version>`; a bad deploy is reverted without touching D1/R2.
- **Re-ingest a flavor** — `relaton-api ingest <flavor> --v2` (live producer; resumable with `--from-chunk N`, probeable with `--limit`). The wave's reconcile deletes rows it never re-stamped, so a partial run is safe; only a *completed* wave stamps `final`.
- **Rotate ADMIN_TOKEN** — `npx wrangler secret put ADMIN_TOKEN`, then mirror it in the consuming deployment's secret store (`gh secret set` there). The admin routes reject on mismatch; reads are unaffected.
- **D1 backup/export** — `npx wrangler d1 export api-relaton-org --remote --output dump.sql` (schedule with a cron workflow; Time Travel covers the last 30 days for point-in-time restores).
- **Blue-green drift** — run the `d1-diff` workflow (read-only). It lists the per-flavor `documents_v2`, `doc_keys`, `identifiers` and `document_realizations` counts that differ between the live and the dark database. It also runs the document route's table lookups for each key in its `keys` input (separated by `|`) on both sides. A key that only one side serves shows which lookup table lost the row. To converge, sweep the drifted flavors into the dark side with `bulk-ingest`, then promote. `scripts/d1_flip.ts arm` refuses a dark side below 95% of live for any flavor and any of the four tables, when the gap is more than 10 rows. To accept a known gap, for example a flavor that a newer dataset superseded, give `--waive flavor[:table],...`. Example: `arm --waive ids,rfcs:document_realizations`. A waiver without a table covers all four tables of the flavor. `arm` prints each waived row. It refuses a waiver that matches no gap, so an old waiver cannot hide a new gap. `arm` also refuses a dark side whose search indexes are not complete: `documents_search_fts` and `documents_search_trigram` must each hold every row of `documents_search`, and the 6 sync triggers must exist. No waiver skips this check.
- **Lane lock and deployed commit** — each writer of the Worker settings takes the lane lock first: `deploy.yml` (through `scripts/d1_flip.ts deploy`), a promote, and each `d1_flip` state change (`arming`, `arm`, `resume`, `degrade`, `off`). The lock is the row `lane_lock` in the `meta` table of `api-relaton-org` while that database exists, and of the surviving database of the pair once it is deleted. It ends after 15 minutes, so a crashed holder cannot block the lane. A writer waits up to 20 minutes for the lock, and it reads the lane only after it has the lock. So a deploy cannot overwrite a promote, and a promote cannot overwrite a deploy. Each deploy also writes its commit into the Worker var `DEPLOYED_SHA`, and `d1_flip.ts status` shows it as `deployed_sha`. A state change refuses a checkout at a different commit, because its deploy would put other code live. Before a `d1_flip` command on your computer, run `git pull` and `npm ci`. If `deploy.yml` has not finished yet, wait for it. `degrade` is the exception: it deploys from any checkout, because a lost `degrade` lets the next wave promote a stale database. In the `ingest` and `bulk-ingest` workflows, the promote and `degrade` run through `scripts/lane_run.sh`. It checks out the deployed commit when the run started at an older one. When a deploy puts a newer commit live during the wait for the lock, it checks out that commit and tries again. A lock query that finds the database busy (7429, or an import in progress) waits and tries again. `deploy.yml` runs one deploy at a time. `scripts/d1_migrate.sh` applies the migrations in `deploy.yml`, with 3 tries when the database is busy (7429 or 7009).
- **Search indexes** — a wave keeps the 6 FTS sync triggers on. The `documents_search` upsert writes a row only when one of its columns changed, so the triggers fire only for the changed rows. Give `--fts-bypass` to the dump (the `fts_bypass` input of `ingest`) for a wave that rewrites most rows, for example a `@pubid/pubid` bump that changes the lane keys. Then the dump drops the triggers before it imports. `bulk-ingest` always gives `--fts-bypass`. After the reconciler, the `ingest` workflow runs `scripts/search_index_rebuild.ts <database>` on the target, and again on the previous live database after a catch-up. The script compares the row counts of `documents_search` and of both FTS indexes, and counts the triggers. If they are complete, it does nothing. If not, it drops the triggers, empties both indexes, fills them in rowid ranges, and creates the triggers again. `documents_search_fts` holds `docid, title, abstract, other_titles` (migration 0027) and is filled in ranges of 1,000 rows — `other_titles` is 565 MB of text (eu alone 544 MB), so a larger range does not fit one D1 request; `documents_search_trigram` (`docid, title, norm`) takes `SEARCH_INDEX_STEP` rows (default 20000). A whole-table FTS5 `rebuild` is too slow for one D1 request on a million rows (code 7009). Give `--check` to only report. `bulk-ingest` runs the same repair, and it shares the `ingest-d1` concurrency group with `ingest`. While `bluegreen` is `off` or `degraded`, the target is the live database, so its search returns partial results for some minutes during a rebuild (an empty keyword index makes `/v3/search` fall back to LIKE and `/v3/documents?q=` keeps its trigram lane).
- **Facet cells** — `GET /v3/documents/facets` without `q` answers from `documents_facet_cells` (migration 0029): one row per distinct (flavor, year, doctype, publisher) combination with its count, kept current by three sync triggers on `documents_search` (insert, update of the facet columns, delete), so no refresh step exists to miss and a bulk import writes the cells with the rows. A database that predates 0029 has no cells table and the route falls back to the group-by queries over `documents_search`.
- **Document bodies in R2** — a document body lives in the `BUCKET` (`relaton-api-data`) at `docs/<digest hex[0:2]>/<digest hex>.json`, content-addressed by the record's store-protocol digest; `documents_v2` keeps the key row with `data = ''` and the digest. `lib/doc_bodies.ts` resolves both shapes for every reader. The ingest writes this shape from the start: the admin `ingest-v2` route and the store PUT through the bucket binding, and the CLI bulk dump (`ingest --v2 --dump-sql`) through the Cloudflare API — the dump puts each body and emits `documents_v2.data = ''` with the digest set, so an ingest wave adds no record bodies to D1. The dump needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (optional `CLOUDFLARE_R2_BUCKET`); the dump steps of `ingest` and `bulk-ingest` map them. `/admin/offload-bodies` (or `scripts/backfill_bodies.ts`) moves an existing inline row to the bucket, one key range per driver (`before`). A page's `next: null` means the page was empty or a follow-up probe found no inline row after the cursor — a short page alone never ends a range.
- **Doctype projection** — `documents_search.doctype` comes from `ext.doctype.content` (`deriveSearchRow` in `lib/storage2.ts`, relaton-api-js#368); a top-level `doctype` is the older dialect's place. Rows ingested before that fix have `doctype` NULL. The `fill-doctype` workflow runs `scripts/fill_doctype.ts` against the worker's `/admin/fill-doctype` route: it reads each record body from the bucket, derives the doctype, and writes only the rows that differ. Its UPDATE names `doctype` alone, so the full-text sync triggers (`UPDATE OF docid, title, abstract` / `norm`) do not fire and the entries are not rewritten. It shares the `ingest-d1` concurrency group with `ingest`. Give the last key as `after` to continue an interrupted run, `until` to bound a range, and `limit` to scan fewer rows.
- **Database size** — run the `d1-diff` workflow with `mode=sizes` (read-only). It measures each table, index and FTS shadow table of the dark and the live database, in that order. It uses `dbstat` when D1 allows it. Otherwise it estimates the UTF-8 bytes of each column in pages of `CHUNK_ROWS` rows (default 5000). The `backfill_188` field gives the space that a rewrite of the `documents_search` lane keys can need, against the 10 GB D1 limit. The step summary shows a table for each database and the objects that it could not measure. The script ends with a `size_gate` object for the live database and exits 1 when it is at or over the gate (`D1_SIZE_GATE_BYTES`, 9,000,000,000 bytes; override with the env var of the same name): 1 GB below D1's hard 10 GB wall, for the writes an ingest or a search-index rebuild has in flight.
- **Size gate at ingest** — the `ingest` workflow runs `scripts/d1_size_gate.ts <target>` before importing the data files of each flavor chunk (the matrix job and the published-dispatch job). A target at or over the gate fails the chunk before its import starts, instead of failing mid-import with code 7500. The `sizes` job of `ingest` warns from the same 9.0 GB.
- **Rows-read budget** — every D1 query a budgeted route runs reports `rows_read` in Analytics Engine (`double6`, see Observability). The hot read plans are pinned in `packages/relaton-api/test/query_plan_budget.test.ts`: it runs `EXPLAIN QUERY PLAN` over the document key lookup, the `(flavor, key)` listing, the collection text lane, the dense-query scan and the fuzzy lane, and fails on a full scan of `documents_search` or `documents_v2` or a missing index. A new hot query that scans a projection table fails there before it reaches production. Run it alone with `npx vitest run packages/relaton-api/test/query_plan_budget.test.ts`.
- **Titles in other languages** — `documents_search.title` holds the one title that the API shows. `documents_search.other_titles` holds the other titles of the document, one on each line (`otherTitlesOf` in `lib/storage2.ts`, relaton-api-js#362). It leaves out a title that is a part of a kept title. An empty text means that there are no other titles, and NULL means that the row is not filled yet. `documents_search_fts` carries `other_titles` as its fourth column (migration 0027, relaton-api-js#369): `/v3/search`'s keyword lane, GraphQL's `title` filter and `/v3/documents?q=`'s other-language lane search it by words (diacritics folded), and a match in it is shown as the item's `highlight`. `documents_search_trigram` does not hold it: a trigram index over 565 MB of text measured ~4.4x its text (~2.4 GB on a 5.1 GB database), where the unicode61 index measured ~0.8x (~465 MB), so substring matching stays on docid and the shown title. Migration 0027 recreates the FTS table empty: run `scripts/search_index_rebuild.ts <database>` after the deploy (it fills the 1,000-row ranges) — until it finishes, `/v3/search` answers through its LIKE fallback and `/v3/documents?q=` keeps its trigram lane; the other-language lane answers nothing.
- **Drop the `titles` and `dates` tables** — no code reads or writes these tables. The `titles-to-search` workflow removes them from a database that still has them. It shares the `ingest-d1` concurrency group with `ingest`. Give it the live database (`live_name` of `scripts/d1_flip.ts status`). Run it only after the deploy of migration 0025. Disable the `ingest` workflow before the merge, and enable it again after step 4. No ingest may be active or queued during that time: an ingest before `fill` writes the full-text entries of each document again:
  1. Run `drop-dates`.
  2. Run `count`. It writes nothing. It reports the documents and the bytes that `other_titles` needs, for each flavor.
  3. Run `fill`. It writes only the rows where `other_titles` is NULL. To continue an interrupted run, give the last key as `after_key`. Before this step ends, GraphQL does not find all titles in other languages.
  4. Run `drop-titles`. It stops if `other_titles` of a document is NULL, or if the deployed commit is not the checkout.

  Each mode except `count` records the Time Travel bookmark first. After `drop-titles`, a Worker rollback to an older version also needs a restore to that bookmark, because the older version reads `titles`. `deploy.yml` migrates only the live database. Before you promote the dark database, apply migration 0025 to it and run `fill` on it.
- **Database reclaim** — `VACUUM` is not available on D1, and free and fragmented pages do not return to `file_size` without a fresh database (relaton-api-js#356). To reclaim: (1) record the source size (the `d1-diff` `mode=sizes` report, the `size_after` of an `ingest` run, or `npx wrangler d1 list`) and keep the old database until the new one has served for N days; (2) create the fresh database `npx wrangler d1 create api-relaton-org-shadow --location apac`, enable its read replication (see **Read replication** below), apply the migrations to it (`node --experimental-strip-types scripts/d1_flip.ts config wrangler.jsonc wrangler.shadow.jsonc --shadow`, then `npx wrangler d1 migrations apply api-relaton-org-shadow --remote --config wrangler.shadow.jsonc`), and run `node --experimental-strip-types scripts/d1_flip.ts arming` — full sweeps now land dark and readers stay on live. Disable the `ingest` workflow until the promotion: its hourly stale sweep reads a missing `index_sha256:*` row as a stale flavor and would sweep every flavor into the dark side; (3) populate it for every flavor with stored rows — the 44 `ingest: true` members of the fleet census plus the `ingest: false` flavors the API still serves (`ids`, `rfcs`, `rfcsubseries`, `itu-r`; skip those with `arm --waive ids,rfcs,rfcsubseries,itu-r` to drop them) — one leg at a time, largest last: `bulk-ingest` per flavor, or the same CLI dump and `wrangler d1 execute` imports driven directly (the dump writes `flavors_v2` but not the `meta` rows the `ingest` workflow stamps, so copy `index_sha256:*`, `ingest:*`, `store_generation` and `relaton_version` from the old database into the fresh one first). The dump's `--fts-bypass` drops the 6 FTS triggers for the whole database and `bulk-ingest`'s per-leg `search_index_rebuild.ts` then rebuilds the entire index, so a driver that imports every flavor's SQL before one final `search_index_rebuild.ts <fresh-database>` is much faster; (4) verify: `d1-diff` (per-flavor `documents_v2`, `doc_keys`, `identifiers`, `document_realizations` counts dark vs live, and key probes), `node --experimental-strip-types scripts/d1_flip.ts probe <key>...`, the per-flavor `doc_count` / `index_sha256` of `flavors_v2` against `/v3/flavors`, and the `d1-diff` size report's `file_bytes` for the fresh database; (5) `node --experimental-strip-types scripts/d1_flip.ts arm` verifies coverage (95% per flavor/table, complete search indexes, 6 FTS triggers), then `promote --require-armed` deploys the Worker binding onto the fresh database (zero-downtime); the old database is dark; (6) run `node --experimental-strip-types scripts/d1_flip.ts off` — single-database mode on the fresh live database, so full sweeps land there and the size gate does not block them on the old database (an `armed` lane targets the old database as its dark side). Rollback within the window is `promote` again without `--require-armed` (the old database still holds the data) or `npx wrangler rollback <version>` for the code; re-enable the `ingest` workflow; (7) after N days without rollback, delete the old database (`npx wrangler d1 delete api-relaton-org`) and drop its entry from `wrangler.jsonc`. `deploy.yml` migrates the database the Worker binding names, so the surviving live database (even the shadow's name) keeps receiving migrations in single-database mode, and the lane lock falls back to the surviving database once `api-relaton-org` is gone.
- **Read replication** — each live database needs it. Without it, every read goes to the primary, which can be on another continent. On 2026-12-31 each D1 round trip from the US took about 250 ms after a reclaim, and 15-35 ms after replication was enabled. All routes were over the latency budget until then. Replicas have no extra cost.

  1. In the Cloudflare dashboard, open the database, then **Settings**.
  2. Select **Enable Read Replication**.
  3. Run `npx wrangler d1 info <database>`. Make sure that `read_replication.mode` is `auto`.
  4. After a promotion, read `Server-Timing` of `/v3/documents?flavor=iso&limit=5`. If `search` stays above 200 ms while `d1` is below 10 ms, the reads still go to a distant database. New replicas can need some minutes.
- **Database full** — D1 refuses writes with `Exceeded maximum DB size [code: 7500]` above 10,000,000,000 bytes per database, and Cloudflare does not raise this limit. The `sizes` job of the `ingest` workflow prints the size and gives a warning from 9.0 GB, the size gate above stops the next ingest chunk at the same point. The Cloudflare API can report an old size for some time. The `size_after` field of a D1 write result is the current size. The file imports of a wave can still pass above the limit. The generation stamp of a full `ingest` wave then fails, so the next sweep imports that flavor again. The lane lock is also a write, so a deploy fails too. To recover space without a deploy, run the `d1-drop-redundant-indexes` workflow. Start it when no ingest run is active, because the shared concurrency group keeps only one pending run. Without `apply` it only lists the redundant indexes that exist. With `apply` it records the Time Travel bookmark first, then drops them. Migration 0024 drops the same indexes at the next deploy.
- **Primary realization copies** — a primary row of `document_realizations` stores the empty marker as `data`, because `documents_v2` holds its data for the same key and flavor. The readers take the data from `documents_v2`. To clear the old copies, run the `realizations-slim` workflow for one database. Without `apply` it only counts the rows and bytes. With `apply` it records the Time Travel bookmark first. It clears a copy only when it is equal to the `documents_v2` data. To continue an interrupted run, give the last `last_rowid` as `after_rowid`. Deploy the reader change before you clear copies.
- **Secondary realization bodies in R2** — a secondary row of `document_realizations` (a flavor publishing another publisher's Work, e.g. IEC's realization of `ISO/IEC 27001:2013`) keeps its body in the `BUCKET` at `docs/<digest hex[0:2]>/<digest hex>.json` — the same content address as `documents_v2` (#320): `data = ''` marks the offloaded body and `digest` (migration 0026) names the object. The readers resolve either shape (`lib/realizations.ts`, `lib/batch_lookup.ts`), and the ingest writes the offloaded form from the start. The `offload-realizations` workflow runs `scripts/offload_realizations.ts` against `/admin/offload-realizations` to move the rows ingested before the change: it puts each inline body under its digest (store-protocol digest over the canonical JSON) and clears the inline copy, one rowid page per call (`after` resumes, `limit` caps the scan). Measured before the change on the live database (2026-12-31): 109,768 secondary rows held 174,940,792 bytes of inline bodies. Run the offload only after the deploy, and record the workflow's Time Travel bookmark: a Worker rollback to a version before the change would not read the offloaded secondary rows (the older readers do not know the `digest` column) until the bookmark is restored.
