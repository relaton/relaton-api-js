# 04 — GraphQL mirroring the Relaton model

Status (2026-12-31): the GraphQL schema is **derived from the Relaton model
schema**, not declared. The schema is the lutaml-model JSON Schema export of
relaton/relaton shipped in the `relaton` npm package and served at
`/schema/relaton-bib-item.json` (`src/routes/graphql_model.ts` generates one
GraphQL type per `$defs` definition and one field per schema property;
`src/routes/graphql.ts` builds the GraphQL types from that metadata and
resolves every field generically by model attribute name from the stored
record JSON). Adding an attribute to the model schema adds the GraphQL field
with no code change here.

Goal: the GraphQL schema mirrors the Relaton model — BibliographicItem with
docidentifier/title (all languages)/date/contributor/relation/series/edition/
language/script/classification/status/type/ext and every other model
attribute — not a flattened convenience schema.

## Derivation

- **Types**: one GraphQL object type per `$defs` entry; `Relaton_Bib_` /
  `Relaton_Ietf_` stripped (`Relaton_Bib_Contributor_Role` → `ContributorRole`,
  `Relaton_Bib_ICS` → `ICS`); the root `Relaton_Bib_Item` →
  `BibliographicItem`.
- **Fields**: each property → field; `type: [T, "null"]` stays nullable,
  `type: "array"` → list (`[T]`), `$ref` → the referenced type, a scalar JSON
  Schema type → `String` / `Boolean` / `Int` / `Float`; an object or array the
  schema does not type further → the `JSON` scalar. A string property with an
  `enum` stays `String` (GraphQL enum values are Names — "electronic resource"
  is not one) and carries the allowed values in its description; a `pattern`
  goes to the description too.
- **Resolution**: a stored value whose shape matches the declared type is
  returned as-is; a single stored value at a list field is presented as its
  one-element list; anything else is null on the typed field.
- **Lossless**: undeclared properties and shape-mismatched values surface on
  the parent's `unmodeled` (JSON) — flavor `ext` fields the generic schema
  does not declare, dialect variants — and the root's `raw` is the stored
  record JSON exactly. Nothing stored is dropped.
- **API extensions** (the only hand-written fields): `BibliographicItem.key`,
  `flavor`, `indexedAt`, opt-in `xml` (R2 blob), `raw`, `unmodeled`;
  `Relation.target` and `Relation.item` (traverses the relation target to its
  own BibliographicItem through the per-request loader).
- **Service surface**: `Query.document(key)`, `documentsByKeys(keys)` (up to
  100, aligned with the input), `documents(key/title/flavor/year/doctype/
  status/contributor/relation, first/after)` (searches through
  `searchDocumentPages`, the same SQL as the v3 REST collection), `flavors`,
  `version` (`ApiVersion` — the generated `Version` type is the model's
  document version type).
- The schema is built programmatically from the model metadata
  (`GraphQLObjectType` / `GraphQLSchema`), a few milliseconds at module load;
  generating SDL and parsing it with `makeExecutableSchema` cost ~900 ms of
  isolate startup.

## Tasks

- [x] Resolvers read `documents.data` (storage v2); filters hit projection
      tables via the same SQL the REST search uses.
- [x] Relation traversal (`relation: { type, target }`, `relation { item }`).
- [x] Derive the schema from the model schema (one type per model definition,
      generic resolvers, `unmodeled`/`raw` lossless escape hatches).
- [x] `documentsByKeys` batch resolution + per-request document loader.
- [ ] Persisted queries for relaton.org's explorer (later; P5).

## Acceptance

- Round-trip: any `data` JSON field reachable via GraphQL without loss
  (model fields, `unmodeled`, `raw`).
- Cross-flavor queries (title search across all flavors) unchanged in power,
  richer in output.
