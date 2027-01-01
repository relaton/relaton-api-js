# @relaton/api

The Relaton bibliographic API: a deployable Cloudflare Worker application and a
Node CLI serving every [`relaton-data-*`](https://github.com/relaton) collection —
300,000+ bibliographic records for standards (ISO, IEC, IETF, ITU, NIST, IEEE,
W3C, 3GPP, …).

`api.relaton.org` itself runs this package.

## Surfaces

- **REST v3** — `/v3/documents/{key}` (content negotiation: JSON, Relaton XML,
  YAML; strong ETags, version-stamped edge caching; a dataset document first,
  then a **remote-cache** entry — a DOI this API fetched, validated and stored
  itself, behind the `REMOTE_CACHE_*` vars, see the repository README),
  `/v3/documents`
  (key-ordered cursor paging with filters), `POST /v3/documents/batch` (up to
  100 identifiers or keys resolved in one request, one result per query in
  order, per-query `flavor` / `publication_date_before` / `publication_date_after` /
  `all_parts` options matching `GET /v3/documents/{key}`, optional `format`,
  JSON `select` projection and `access: true` for GET's `access` links; a cold
  remote-cache key past the per-request fetch budget — or one whose upstream could
  not answer the fetch (`reason: "remote_upstream_unavailable"`) — answers
  `status: "deferred"`, not `not_found`),
  `/v3/documents/keys` (every key
  of a flavor in large pages, with its `doc_count`), `/v3/resolve` (identifier string
  → pubid parse + ranked candidate keys; types `ResolveResponse` /
  `ResolveResponseSchema`), `/v3/flavors`, `/v3/updates` (per-flavor
  last-update dates, `?since=` filter), `/v3/version`,
  RFC 9457 problem+json errors, OpenAPI 3.1 at `/openapi.json`.
- **GraphQL** — at `/graphql`, with a schema derived from the Relaton model
  schema served at `/schema/relaton-bib-item.json`: every model type
  (`BibliographicItem`, `Title`, `Docidentifier`, `Contributor`, `Relation`,
  `Ext`, …) and attribute is a field resolved by attribute name from the stored
  record; API extensions `key`, `flavor`, `indexedAt`, `raw` (stored JSON),
  `unmodeled` (undeclared or shape-mismatched stored properties — lossless),
  opt-in `xml`, and `relation { target item }` traversal.
  `documentsByKeys(keys: [ID!]!)` resolves up to 100 identifiers or keys in
  one operation (results aligned with the input), `documentsByKeysStatus(keys)`
  reports each key's `found` / `not_found` / `deferred` status (a cold remote
  key past the fetch budget, or one whose upstream could not answer, is
  `deferred`, retryable), and per-request batching
  fetches the documents of one operation in a single D1 batch.
- **MCP** — read-only server at `/mcp` (relaton_search / relaton_fetch /
  relaton_cite / relaton_create_record / relaton_verify).
- **lutaml cloud store** — `/collections`, `/collections/{c}/manifest`,
  `/collections/{c}/entries/{key}` (+ BibTeX / RIS / CSL-JSON / JSON-LD exports).
- **Search UI** — `/search` with facets, pubid component filters, FTS and
  optional semantic search.
- **Ranked search API** — `GET /v3/search`: hybrid retrieval under a
  versioned rank contract (`docs/search-rank-contract.md` at the repo root).
- **Citation validation** — `POST /v3/validate`: a draft's references (a
  list or one-per-line text) → per-reference verdicts (parsed, resolved,
  current edition, superseded, correctly cited), JSON or a markdown report.

## Library

```ts
import { createRelatonApi } from "@relaton/api";

const { app } = createRelatonApi({ name: "my-sdo-api" /*, ... */ });
```

The pubid key derivation ships with the package and is corpus-pinned against
the pubid ruby gem:

```ts
import { normKey, undatedKey, allPartsKey, deriveKeys, canonicalize } from "@relaton/api";
// The remote cache's key contract: the one key a DOI is stored under, from any
// of its spellings (`doi:…`, a doi.org URL, a bare DOI).
import { canonicalizeRemoteKey } from "@relaton/api";
```

Identifier grammar extensions come from [`@pubid/pubid`](https://www.npmjs.com/package/@pubid/pubid).

## CLI

```sh
npx relaton-api init     # scaffold relaton-api.yaml + worker entry + migrations
npx relaton-api check    # validate config and index URLs
npx relaton-api deploy   # generate wrangler.jsonc, apply D1 migrations, deploy
npx relaton-api ingest <flavor> --v2   # ingest a flavor's dataset (--dump-sql DIR writes the SQL)
```

`--dump-sql` puts each document body in the worker's R2 bucket (`relaton-api-data`, content-addressed by the record digest) and writes `documents_v2.data = ''` with the digest set; it needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (optional `CLOUDFLARE_R2_BUCKET`).

## Contract fixtures

The executable API contract (`contract/run.mjs` + `contract/fixtures.json`)
ships in the package. Consumers replay a released version against a base URL:

```sh
npm pack @relaton/api@<version>
tar -xzf relaton-api-<version>.tgz package/contract
RELATON_API_BASE_URL=https://api.relaton.org node package/contract/run.mjs
```

`contract/README.md` records the versioning protocol.

## License

BSD-2-Clause. Part of the Relaton ecosystem (relaton.org).
