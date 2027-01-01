import {
  GraphQLBoolean,
  GraphQLError,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  valueFromASTUntyped,
  type GraphQLFieldConfigMap,
  type GraphQLOutputType,
  type GraphQLScalarType as GraphQLScalarTypeType,
} from "graphql";
import { createYoga } from "graphql-yoga";
import type { Context, Handler } from "hono";
import type { AppEnv, Env } from "../env";
import { getDocumentsByKeys, lookupDocumentsBatch } from "../lib/batch_lookup";
import { searchDocumentPages, type StorageV2Doc } from "../lib/storage2";
import { isRetryableReadError, RETRY_AFTER_SECONDS } from "../lib/import_status";
import { lookupRemoteDocuments } from "../remote/lookup";
import {
  buildModelGraphql,
  modeledValue,
  unmodeledOf,
  type ModelField,
  type ModelType,
  type ScalarKind,
} from "./graphql_model";

// The GraphQL surface (TODO.api/04): the model types come from the Relaton
// model schema (graphql_model.ts — one GraphQL type per lutaml-model
// definition, field types from the schema, resolved by model attribute name
// from the stored record JSON). What is written here is only the service
// surface — the Query roots, the search connection, and the API's extension
// fields on the model types: the storage envelope (`key`, `flavor`,
// `indexedAt`), the opt-in R2 `xml`, `raw`/`unmodeled` lossless access, and
// Relation traversal (`target`, `item`).
//
// The schema is built programmatically from the model metadata rather than
// parsed from SDL: building the 53 model types is a few milliseconds, where
// makeExecutableSchema over generated SDL took ~900 ms of isolate startup.

const model = buildModelGraphql();
const ROOT = model.root.name;

interface GqlContext {
  env: Env;
  loader: DocumentLoader;
}

/** JSON scalar: arbitrary stored JSON passes through unchanged. */
const GraphQLJSON = new GraphQLScalarType({
  name: "JSON",
  description: "Arbitrary JSON exactly as stored — an object, array, or scalar.",
  serialize: (value) => value,
  parseValue: (value) => value,
  parseLiteral: (ast) => valueFromASTUntyped(ast),
});

const SCALARS: Record<ScalarKind, GraphQLScalarTypeType> = {
  String: GraphQLString,
  Boolean: GraphQLBoolean,
  Int: GraphQLInt,
  Float: GraphQLFloat,
};

const UNMODELED_DESCRIPTION =
  "Stored properties this type does not declare, or whose shape differs from the declared type — lossless.";

const typeByName = new Map<string, GraphQLObjectType>();

function outputTypeOf(field: ModelField): GraphQLOutputType {
  let base: GraphQLOutputType;
  if (field.kind === "scalar") base = SCALARS[field.scalar!];
  else if (field.kind === "object") {
    const referenced = typeByName.get(field.object!);
    if (!referenced) throw new Error(`graphql model: ${field.object} is referenced but not derived from the schema`);
    base = referenced;
  } else base = GraphQLJSON;
  return field.list ? new GraphQLList(base) : base;
}

function descriptionOf(field: ModelField): string | undefined {
  const parts: string[] = [];
  if (field.enumValues?.length) parts.push(`One of: ${field.enumValues.join(", ")}.`);
  if (field.pattern) parts.push(`Matches the model pattern: ${field.pattern.trim().replace(/\s+/g, " ")}`);
  return parts.length ? parts.join(" ") : undefined;
}

function propertyOf(parent: unknown, name: string): unknown {
  return typeof parent === "object" && parent !== null && !Array.isArray(parent)
    ? (parent as Record<string, unknown>)[name]
    : undefined;
}

/**
 * One GraphQL object type per model type: every field the schema declares,
 * resolved generically (the stored value when its shape matches the declared
 * type, a single value at a list field presented as its one-element list,
 * otherwise null — the raw value then shows in the parent's `unmodeled`).
 * The root type resolves from the storage record: its model fields read
 * `data`; its extra fields are the API's extensions.
 */
function modelObjectType(type: ModelType): GraphQLObjectType {
  const isRoot = type.name === ROOT;
  return new GraphQLObjectType({
    name: type.name,
    description: `Model type ${type.def} of the Relaton model schema, derived from the schema.`,
    fields: () => {
      const fields: GraphQLFieldConfigMap<unknown, GqlContext> = {};
      for (const field of type.fields) {
        const description = descriptionOf(field);
        fields[field.name] = {
          type: outputTypeOf(field),
          ...(description ? { description } : {}),
          resolve: isRoot
            ? (doc: unknown) => modeledValue(field, propertyOf((doc as StorageV2Doc).data, field.name))
            : (parent: unknown) => modeledValue(field, propertyOf(parent, field.name)),
        };
      }
      fields.unmodeled = {
        type: GraphQLJSON,
        description: UNMODELED_DESCRIPTION,
        resolve: isRoot
          ? (doc: unknown) => unmodeledOf(type, (doc as StorageV2Doc).data)
          : (parent: unknown) => unmodeledOf(type, parent),
      };
      if (isRoot) Object.assign(fields, rootFields());
      if (type.name === "Relation") Object.assign(fields, relationFields());
      return fields;
    },
  });
}

// First pass: every model type exists before any field thunk runs (a field
// may reference a type defined later — e.g. Relation.bibitem → ItemBase.relation).
for (const type of model.types) typeByName.set(type.name, modelObjectType(type));

function blobKeyOf(flavor: string, file: string): string {
  return `${flavor}/${file.replace(/\.ya?ml$/, "")}`;
}

/** The API's own fields on the root type: storage envelope, XML, raw record. */
function rootFields(): GraphQLFieldConfigMap<unknown, GqlContext> {
  return {
    key: {
      type: new GraphQLNonNull(GraphQLID),
      description: "The stored record key — the identity GET /v3/documents/{key} serves.",
      resolve: (doc: unknown) => (doc as StorageV2Doc).key,
    },
    flavor: {
      type: new GraphQLNonNull(GraphQLString),
      description: "The publishing flavor of the stored record.",
      resolve: (doc: unknown) => (doc as StorageV2Doc).flavor,
    },
    indexedAt: {
      type: GraphQLString,
      description: "The record generation (documents_v2.indexed_at).",
      resolve: (doc: unknown) => (doc as StorageV2Doc).indexedAt,
    },
    raw: {
      type: GraphQLJSON,
      description: "The stored model JSON exactly as stored — lossless, every field.",
      resolve: (doc: unknown) => (doc as StorageV2Doc).data,
    },
    xml: {
      type: GraphQLString,
      description: "The stored bibdata XML, from R2 — opt-in; null when none is stored.",
      resolve: async (doc: unknown, _args: unknown, ctx: GqlContext) => {
        const record = doc as StorageV2Doc;
        if (!record.file) return null; // a remote-cache item has no stored XML blob
        const obj = await ctx.env.BUCKET.get(blobKeyOf(record.flavor, record.file));
        return obj ? await obj.text() : null;
      },
    },
  };
}

function relationTarget(relation: unknown): string | null {
  const bibitem = propertyOf(relation, "bibitem");
  const docids = propertyOf(bibitem, "docidentifier");
  if (Array.isArray(docids)) {
    for (const docid of docids) {
      const content = propertyOf(docid, "content");
      if (typeof content === "string" && content.length > 0) return content;
    }
  }
  const target = propertyOf(relation, "target");
  return typeof target === "string" ? target : null;
}

/** Relation traversal: the target identifier and the related record. */
function relationFields(): GraphQLFieldConfigMap<unknown, GqlContext> {
  return {
    target: {
      type: GraphQLString,
      description: "The relation target's first document identifier (bibitem.docidentifier[0].content).",
      resolve: (relation: unknown) => relationTarget(relation),
    },
    item: {
      type: typeByName.get(ROOT)!,
      description: "The related record, resolved from its first document identifier — traverses across flavors.",
      resolve: (relation: unknown, _args: unknown, ctx: GqlContext) => {
        const target = relationTarget(relation);
        return target ? ctx.loader.load(target) : null;
      },
    },
  };
}

/** The status of one loader lookup: `deferred` is a cold remote key the per-operation fetch budget left for the next call, or one whose upstream could not answer the fetch. */
export type DocumentLookupStatus = "found" | "not_found" | "deferred";

/** Why a lookup is deferred: the fetch budget, or an upstream that could not answer the fetch (relaton-api-js#359). */
export type DocumentLookupDeferral = "remote_fetch_budget" | "remote_upstream_unavailable";

export interface DocumentLookup {
  doc: StorageV2Doc | null;
  status: DocumentLookupStatus;
  /** Set when status is deferred: which deferral it is. */
  reason?: DocumentLookupDeferral;
}

/**
 * Per-request document loader: every document a single GraphQL operation
 * touches is fetched in batches instead of one D1 round trip per field.
 * `load` resolves identifiers and keys through the PUBID-aware batch lookup
 * (same lanes as GET /v3/documents/{key}); calls made in the same tick share
 * one lookup batch. `loadExact` fetches stored keys in one D1 batch.
 * `lookup` additionally reports whether a remote-cache miss was deferred by
 * the per-operation remote fetch budget (relaton-api-js#407) or answered by
 * an upstream that could not answer the fetch (relaton-api-js#359) rather
 * than checked.
 */
export interface DocumentLoader {
  load(query: string): Promise<StorageV2Doc | null>;
  lookup(query: string): Promise<DocumentLookup>;
  loadExact(keys: string[]): Promise<(StorageV2Doc | null)[]>;
}

export function createDocumentLoader(env: Env): DocumentLoader {
  let queue: { query: string; resolve: (result: DocumentLookup) => void; reject: (reason: unknown) => void }[] = [];
  let scheduled = false;
  // One answer per identifier for the life of the request: a document named
  // by several fields (documentsByKeys, several relations) is fetched once.
  const cache = new Map<string, Promise<DocumentLookup>>();
  const exactCache = new Map<string, Promise<StorageV2Doc | null>>();

  const flush = async () => {
    const batch = queue;
    queue = [];
    scheduled = false;
    const queries = [...new Set(batch.map((item) => item.query.trim()))];
    try {
      const matches = await lookupDocumentsBatch(env.DB, env.BUCKET, queries);
      const byQuery = new Map<string, StorageV2Doc>();
      for (const match of matches) {
        if (match.status === "found") byQuery.set(match.query, match.doc);
      }
      // A query the dataset missed that names a remote identity (a DOI, an
      // ISBN) is answered from the remote cache (lib/remote/lookup): stored
      // entries freely, the first cold keys of the operation upstream; the
      // cold keys past the budget are deferred, not misses, and so is a key
      // whose upstream could not answer the fetch (relaton-api-js#359).
      const deferred = new Map<string, DocumentLookupDeferral>();
      const missed = queries.filter((query) => !byQuery.has(query));
      if (missed.length) {
        const remote = await lookupRemoteDocuments(env, missed);
        for (const query of missed) {
          const doc = remote.docs.get(query);
          const trimmed = query.trim();
          if (doc) byQuery.set(query, { key: doc.key, flavor: doc.flavor, file: "", data: doc.data, indexedAt: doc.indexedAt });
          else if (remote.deferred.has(trimmed)) deferred.set(trimmed, "remote_fetch_budget");
          else if (remote.unavailable.has(trimmed)) deferred.set(trimmed, "remote_upstream_unavailable");
        }
      }
      for (const item of batch) {
        const key = item.query.trim();
        const doc = byQuery.get(key) ?? null;
        const reason = deferred.get(key);
        item.resolve({
          doc,
          status: doc ? "found" : reason ? "deferred" : "not_found",
          ...(reason && !doc ? { reason } : {}),
        });
      }
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  };

  const request = (query: string): Promise<DocumentLookup> => {
    const key = query.trim();
    let cached = cache.get(key);
    if (!cached) {
      cached = new Promise<DocumentLookup>((resolve, reject) => {
        queue.push({ query: key, resolve, reject });
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(() => {
            void flush();
          });
        }
      });
      cache.set(key, cached);
    }
    return cached;
  };

  return {
    lookup: request,
    load: (query) => request(query).then((result) => result.doc),
    async loadExact(keys) {
      const missing = [...new Set(keys.filter((key) => key.length > 0 && !exactCache.has(key)))];
      if (missing.length) {
        const fetched = await getDocumentsByKeys(env.DB, env.BUCKET, missing);
        for (const key of missing) exactCache.set(key, Promise.resolve(fetched.get(key) ?? null));
      }
      return Promise.all(keys.map((key) => exactCache.get(key) ?? Promise.resolve(null)));
    },
  };
}

function encodeCursor(key: string): string {
  return btoa(key).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): string | null {
  try {
    return atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
}

interface RelationFilterInput {
  type?: string | null;
  target?: string | null;
}

interface DocumentsArgs {
  key?: string | null;
  title?: string | null;
  flavor?: string | null;
  year?: number | null;
  doctype?: string | null;
  status?: string | null;
  contributor?: string | null;
  relation?: RelationFilterInput | null;
  after?: string | null;
  first?: number | null;
}

const DOCUMENTS_BY_KEYS_MAX = 100;

const relationFilter = new GraphQLInputObjectType({
  name: "RelationFilter",
  fields: {
    type: { type: GraphQLString },
    target: { type: GraphQLString },
  },
});

const flavorType = new GraphQLObjectType({
  name: "Flavor",
  fields: {
    flavor: { type: new GraphQLNonNull(GraphQLString) },
    repo: { type: new GraphQLNonNull(GraphQLString) },
    docCount: { type: new GraphQLNonNull(GraphQLInt) },
    lastModified: { type: GraphQLString },
    indexedAt: { type: new GraphQLNonNull(GraphQLString) },
  },
});

const apiVersionType = new GraphQLObjectType({
  name: "ApiVersion",
  fields: {
    release: { type: new GraphQLNonNull(GraphQLString) },
    relaton: { type: new GraphQLNonNull(GraphQLString) },
  },
});

const pageInfoType = new GraphQLObjectType({
  name: "PageInfo",
  fields: {
    hasNextPage: { type: new GraphQLNonNull(GraphQLBoolean) },
    endCursor: { type: GraphQLString },
  },
});

const documentEdgeType = new GraphQLObjectType({
  name: "DocumentEdge",
  fields: () => ({
    node: { type: new GraphQLNonNull(typeByName.get(ROOT)!) },
    cursor: { type: new GraphQLNonNull(GraphQLString) },
  }),
});

const documentConnectionType = new GraphQLObjectType({
  name: "DocumentConnection",
  fields: {
    edges: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(documentEdgeType))) },
    pageInfo: { type: new GraphQLNonNull(pageInfoType) },
  },
});

const documentLookupStatusType = new GraphQLObjectType({
  name: "DocumentLookupStatus",
  description:
    "One key of documentsByKeysStatus: its status, whether it is deferred, and the record when found.",
  fields: {
    key: { type: new GraphQLNonNull(GraphQLID), description: "The key as sent" },
    status: {
      type: new GraphQLNonNull(GraphQLString),
      description:
        "found (a dataset document or a remote-cache entry), not_found (the lookup was checked: no record), or " +
        "deferred (a cold remote-cache key a DOI or ISBN the per-operation remote fetch budget of 8 left for the " +
        "next call, or whose upstream could not answer the fetch — see reason)",
    },
    deferred: { type: new GraphQLNonNull(GraphQLBoolean), description: "True when status is deferred: retrying can answer the key" },
    retryable: { type: new GraphQLNonNull(GraphQLBoolean), description: "True when retrying the same operation can answer the key (status deferred)" },
    reason: { type: GraphQLString, description: "remote_fetch_budget or remote_upstream_unavailable when deferred" },
    item: { type: typeByName.get(ROOT)!, description: "The record when found; null otherwise" },
  },
});

const queryType = new GraphQLObjectType({
  name: "Query",
  fields: {
    document: {
      type: typeByName.get(ROOT)!,
      description:
        "Resolve one identifier or key — the same lanes as GET /v3/documents/{key}, the remote cache included (a DOI or ISBN key answers the fetched item).",
      args: { key: { type: new GraphQLNonNull(GraphQLID) } },
      resolve: (_p: unknown, args: { key: string }, ctx: GqlContext) => ctx.loader.load(args.key),
    },
    documentsByKeys: {
      type: new GraphQLNonNull(new GraphQLList(typeByName.get(ROOT)!)),
      description:
        "Resolve many identifiers or keys at once; results align with keys and are null where unknown. A DOI or ISBN key answers through the remote cache: stored entries freely, the first 8 cold remote keys of the operation from the upstream; a cold remote key past that budget is null here as well (documentsByKeysStatus marks it deferred, retryable), as is a cold key whose upstream could not answer the fetch.",
      args: { keys: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLID))) } },
      resolve: async (_p: unknown, args: { keys: string[] }, ctx: GqlContext) => {
        if (args.keys.length > DOCUMENTS_BY_KEYS_MAX) {
          throw new GraphQLError(`documentsByKeys accepts at most ${DOCUMENTS_BY_KEYS_MAX} keys`);
        }
        return Promise.all(args.keys.map((key) => ctx.loader.load(key)));
      },
    },
    documentsByKeysStatus: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(documentLookupStatusType))),
      description:
        "The same lookup as documentsByKeys with each key's status: found (the record is in `item`), not_found (the lookup was checked: no record), or deferred — a cold remote-cache key (DOI or ISBN) the per-operation remote fetch budget of 8 left for the next call (`reason: \"remote_fetch_budget\"`), or one fetched within the budget whose upstream could not answer (`reason: \"remote_upstream_unavailable\"`); both carry `deferred: true`, `retryable: true`. Retrying the same operation after the fetched keys are stored answers the remaining ones. documentsByKeys keeps the list-of-items shape, null for both a miss and a deferred key.",
      args: { keys: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLID))) } },
      resolve: async (_p: unknown, args: { keys: string[] }, ctx: GqlContext) => {
        if (args.keys.length > DOCUMENTS_BY_KEYS_MAX) {
          throw new GraphQLError(`documentsByKeysStatus accepts at most ${DOCUMENTS_BY_KEYS_MAX} keys`);
        }
        const lookups = await Promise.all(args.keys.map((key) => ctx.loader.lookup(key)));
        return lookups.map((lookup, i) => ({
          key: args.keys[i]!,
          status: lookup.status,
          deferred: lookup.status === "deferred",
          retryable: lookup.status === "deferred",
          ...(lookup.status === "deferred" ? { reason: lookup.reason ?? "remote_fetch_budget" } : {}),
          item: lookup.doc,
        }));
      },
    },
    documents: {
      type: new GraphQLNonNull(documentConnectionType),
      description: "Search across all flavors.",
      args: {
        key: { type: GraphQLString },
        title: { type: GraphQLString },
        flavor: { type: GraphQLString },
        year: { type: GraphQLInt },
        doctype: { type: GraphQLString },
        status: { type: GraphQLString },
        contributor: { type: GraphQLString },
        relation: { type: relationFilter },
        after: { type: GraphQLString },
        first: { type: GraphQLInt, defaultValue: 20 },
      },
      resolve: async (_p: unknown, args: DocumentsArgs, ctx: GqlContext) => {
        const first = Math.min(Math.max(args.first ?? 20, 1), 100);
        const after = args.after ? decodeCursor(args.after) : null;
        const rows = await searchDocumentPages(ctx.env.DB, {
          cursor: after,
          limit: first,
          flavor: args.flavor,
          year: args.year,
          doctype: args.doctype,
          status: args.status,
          title: args.title ?? args.key,
          contributor: args.contributor,
          relationType: args.relation?.type ?? null,
          relationTarget: args.relation?.target ?? null,
        });
        const hasNextPage = rows.length > first;
        const page = rows.slice(0, first);
        const docs = await ctx.loader.loadExact(page.map((r) => r.key));
        const edges = docs
          .filter((d): d is StorageV2Doc => d !== null)
          .map((doc) => ({
            node: doc,
            cursor: encodeCursor(doc.key),
          }));
        return {
          edges,
          pageInfo: {
            hasNextPage,
            endCursor: edges.length ? edges[edges.length - 1]?.cursor : null,
          },
        };
      },
    },
    flavors: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(flavorType))),
      resolve: async (_p: unknown, _a: unknown, ctx: GqlContext) => {
        const { results } = await ctx.env.DB.prepare(
          "SELECT flavor, repo, last_modified, indexed_at, doc_count FROM flavors_v2 ORDER BY flavor",
        ).all<{ flavor: string; repo: string; last_modified: string | null; indexed_at: string; doc_count: number }>();
        return (results ?? []).map((f) => ({
          flavor: f.flavor,
          repo: f.repo,
          docCount: f.doc_count,
          lastModified: f.last_modified,
          indexedAt: f.indexed_at,
        }));
      },
    },
    version: {
      type: new GraphQLNonNull(apiVersionType),
      resolve: async (_p: unknown, _a: unknown, ctx: GqlContext) => {
        const row = await ctx.env.DB.prepare(
          "SELECT value FROM meta WHERE key = 'relaton_version'",
        ).first<{ value: string }>();
        return { release: ctx.env.API_VERSION ?? "dev", relaton: row?.value ?? "data-repos" };
      },
    },
  },
});

const schema = new GraphQLSchema({ query: queryType });

export function graphqlRoute(): Handler<AppEnv> {
  const yoga = createYoga<{ env: Env; loader: DocumentLoader }>({
    schema,
    graphqlEndpoint: "/graphql",
    // The error message is the classification the HTTP layer uses: a D1
    // overload or an import window must read as a 503 (below), not as an
    // opaque "Unexpected error." the wrapper cannot tell apart.
    maskedErrors: false,
  });
  return async (c: Context<AppEnv>) => {
    const res = await yoga(c.req.raw, { env: c.env, loader: createDocumentLoader(c.env) });
    // GraphQL answers resolver failures inside a 200 JSON body. A retryable
    // D1 read failure (overload, import window — lib/import_status) is the
    // same transient condition the REST routes answer 503 + Retry-After for:
    // give it that status and header so a client backs off instead of
    // reading the overload as a permanent error (relaton-api-js#382).
    const contentType = res.headers.get("content-type") ?? "";
    if (res.status !== 200 || !contentType.includes("application/json")) return res;
    const body = await res.text();
    let retryable = false;
    try {
      const parsed = JSON.parse(body) as { errors?: { message?: unknown }[] };
      retryable = Array.isArray(parsed.errors)
        && parsed.errors.some((e) => typeof e.message === "string" && isRetryableReadError(e.message));
    } catch { /* not JSON: pass it through */ }
    if (!retryable) return new Response(body, { status: res.status, headers: res.headers });
    const headers = new Headers(res.headers);
    headers.set("Retry-After", String(RETRY_AFTER_SECONDS));
    headers.set("Cache-Control", "no-store");
    return new Response(body, { status: 503, headers });
  };
}
