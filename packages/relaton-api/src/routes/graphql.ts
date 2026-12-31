import { GraphQLError } from "graphql";
import { createSchema, createYoga } from "graphql-yoga";
import type { Context, Handler } from "hono";
import type { AppEnv, Env } from "../env";
import { getDocumentsByKeys, lookupDocumentsBatch } from "../lib/batch_lookup";
import {
  scalarText,
  searchDocumentPages,
  type StorageV2Doc,
} from "../lib/storage2";

// The model-faithful GraphQL schema (TODO.api/04): it mirrors the Relaton
// bibliographic model, reading the lossless `data` JSON from storage v2 —
// all titles/languages, dates, contributors, relations, classifications —
// not a flattened convenience shape.
const typeDefs = /* GraphQL */ `
  type Query {
    document(key: ID!): BibliographicItem
    "Resolve many identifiers or keys at once; results align with keys and are null where unknown."
    documentsByKeys(keys: [ID!]!): [BibliographicItem]!
    documents(
      key: String
      title: String
      flavor: String
      year: Int
      doctype: String
      status: String
      contributor: String
      relation: RelationFilter
      after: String
      first: Int = 20
    ): DocumentConnection!
    flavors: [Flavor!]!
    version: Version!
  }

  type BibliographicItem {
    key: ID!
    flavor: String!
    docids: [DocID!]!
    titles: [LocalizedString!]!
    dates: [BibliographicDate!]!
    contributors: [Contributor!]!
    relations: [Relation!]!
    series: [Series!]!
    editions: [String!]
    languages: [String!]!
    scripts: [String!]!
    classifications: [Classification!]!
    status: DocumentStatus
    doctype: String
    xml: String
  }

  type DocID {
    content: String
    type: String
    primary: Boolean
  }

  type LocalizedString {
    content: String
    language: String
    script: String
    type: String
  }

  type BibliographicDate {
    type: String
    on: String
    from: String
    to: String
  }

  type Contributor {
    role: String
    organization: Organization
    person: Person
  }

  type Organization {
    name: String
    abbreviation: String
    url: String
  }

  type Person {
    name: String
    affiliation: [String!]!
  }

  type Relation {
    type: String
    target: String
    item: BibliographicItem
  }

  type Series {
    title: String
    abbreviation: String
  }

  type Classification {
    type: String
    value: String
  }

  type DocumentStatus {
    stage: String
    substage: String
  }

  input RelationFilter {
    type: String
    target: String
  }

  type Flavor {
    flavor: String!
    repo: String!
    docCount: Int!
    lastModified: String
    indexedAt: String!
  }

  type Version {
    release: String!
    relaton: String!
  }

  type DocumentConnection {
    edges: [DocumentEdge!]!
    pageInfo: PageInfo!
  }

  type DocumentEdge {
    node: BibliographicItem!
    cursor: String!
  }

  type PageInfo {
    hasNextPage: Boolean!
    endCursor: String
  }
`;

interface ModelListField {
  content?: unknown;
  type?: string;
  language?: string[] | string;
  script?: string[] | string;
  primary?: boolean;
}

const asArray = <T>(value: T | T[] | undefined | null): T[] =>
  value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];

const asStringArray = (value: unknown): string[] =>
  asArray(value as string | string[]).map(String);

function listEntries(raw: unknown): ModelListField[] {
  if (typeof raw === "string") return [{ content: raw }];
  return asArray(raw as ModelListField | ModelListField[]);
}

function listField(data: Record<string, unknown>, name: string): ModelListField[] {
  return listEntries(data[name]);
}

function scalarContent(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") {
    const content = (entry as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (content && typeof content === "object" && typeof (content as { content?: unknown }).content === "string") {
      return (content as { content: string }).content;
    }
  }
  return null;
}

function blobKeyOf(flavor: string, file: string): string {
  return `${flavor}/${file.replace(/\.ya?ml$/, "")}`;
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

// The model projection of one stored document: every GraphQL field reads
// `data` (or the projections via SQL), never a flattened column.
const bibliographicItemFields = {
  key: (doc: StorageV2Doc) => doc.key,
  flavor: (doc: StorageV2Doc) => doc.flavor,
  docids: (doc: StorageV2Doc) => {
    // v1.5 names the field `docidentifier` with `content`; v1.2-era
    // datasets name it `docid` with `id`.
    const raw = (doc.data.docidentifier ?? doc.data.docid) as unknown;
    return listEntries(raw).map((d) => ({
      content: scalarContent((d as { content?: unknown }).content ?? (d as { id?: unknown }).id),
      type: d.type ?? null,
      primary: d.primary === true,
    }));
  },
  titles: (doc: StorageV2Doc) =>
    listField(doc.data, "title").map((t) => ({
      content: scalarContent(t),
      language: asStringArray(t.language)[0] ?? null,
      script: asStringArray(t.script)[0] ?? null,
      type: t.type ?? "main",
    })),
  dates: (doc: StorageV2Doc) => asArray(doc.data.date),
  contributors: (doc: StorageV2Doc) =>
    asArray(doc.data.contributor).map((c) => ({
      role: asArray((c as { role?: unknown }).role as never[])[0] ?? null,
      organization: (c as { organization?: unknown }).organization ?? null,
      person: (c as { person?: unknown }).person ?? null,
    })),
  relations: (doc: StorageV2Doc) => asArray(doc.data.relation),
  series: (doc: StorageV2Doc) =>
    asArray(doc.data.series).map((s) => ({
      title: scalarContent((s as { title?: unknown }).title) ?? null,
      abbreviation: (s as { abbreviation?: unknown }).abbreviation ?? null,
    })),
  editions: (doc: StorageV2Doc) => asStringArray(doc.data.edition),
  languages: (doc: StorageV2Doc) => asStringArray(doc.data.language),
  scripts: (doc: StorageV2Doc) => asStringArray(doc.data.script),
  classifications: (doc: StorageV2Doc) => asArray(doc.data.classification),
  status: (doc: StorageV2Doc) => {
    const status = doc.data.status;
    if (!status || typeof status !== "object") return null;
    const stage = (status as { stage?: unknown }).stage;
    const substage = (status as { substage?: unknown }).substage;
    const scalar = (v: unknown): string | null => {
      if (typeof v === "string") return v;
      if (v && typeof v === "object") {
        const s = v as { value?: unknown; content?: unknown };
        return typeof s.value === "string" ? s.value : typeof s.content === "string" ? s.content : null;
      }
      return null;
    };
    return { stage: scalar(stage), substage: scalar(substage) };
  },
  doctype: (doc: StorageV2Doc) => (typeof doc.data.doctype === "string" ? doc.data.doctype : null),
  xml: async (doc: StorageV2Doc, _a: unknown, ctx: GqlContext) => {
    const obj = await ctx.env.BUCKET.get(blobKeyOf(doc.flavor, doc.file));
    return obj ? await obj.text() : null;
  },
};

/**
 * Per-request document loader: every document a single GraphQL operation
 * touches is fetched in batches instead of one D1 round trip per field.
 * `load` resolves identifiers and keys through the PUBID-aware batch lookup
 * (same lanes as GET /v3/documents/{key}); calls made in the same tick share
 * one lookup batch. `loadExact` fetches stored keys in one D1 batch.
 */
export interface DocumentLoader {
  load(query: string): Promise<StorageV2Doc | null>;
  loadExact(keys: string[]): Promise<(StorageV2Doc | null)[]>;
}

export function createDocumentLoader(env: Env): DocumentLoader {
  let queue: { query: string; resolve: (doc: StorageV2Doc | null) => void; reject: (reason: unknown) => void }[] = [];
  let scheduled = false;
  // One answer per identifier for the life of the request: a document named
  // by several fields (documentsByKeys, several relations) is fetched once.
  const cache = new Map<string, Promise<StorageV2Doc | null>>();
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
      for (const item of batch) item.resolve(byQuery.get(item.query.trim()) ?? null);
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  };

  return {
    load(query) {
      const key = query.trim();
      let cached = cache.get(key);
      if (!cached) {
        cached = new Promise<StorageV2Doc | null>((resolve, reject) => {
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
    },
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

interface GqlContext {
  env: Env;
  loader: DocumentLoader;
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

const resolvers = {
  Query: {
    document: (_p: unknown, args: { key: string }, ctx: GqlContext) => ctx.loader.load(args.key),

    documentsByKeys: async (_p: unknown, args: { keys: string[] }, ctx: GqlContext) => {
      if (args.keys.length > DOCUMENTS_BY_KEYS_MAX) {
        throw new GraphQLError(`documentsByKeys accepts at most ${DOCUMENTS_BY_KEYS_MAX} keys`);
      }
      return Promise.all(args.keys.map((key) => ctx.loader.load(key)));
    },

    documents: async (_p: unknown, args: DocumentsArgs, ctx: GqlContext) => {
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

    flavors: async (_p: unknown, _a: unknown, ctx: GqlContext) => {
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

    version: async (_p: unknown, _a: unknown, ctx: GqlContext) => {
      const row = await ctx.env.DB.prepare(
        "SELECT value FROM meta WHERE key = 'relaton_version'",
      ).first<{ value: string }>();
      return { release: ctx.env.API_VERSION ?? "dev", relaton: row?.value ?? "data-repos" };
    },
  },

  BibliographicItem: bibliographicItemFields,

  Relation: {
    target: (relation: { bibitem?: { docidentifier?: { content?: string }[] }; target?: string }) =>
      relation.bibitem?.docidentifier?.[0]?.content ?? relation.target ?? null,
    item: async (relation: { bibitem?: { docidentifier?: { content?: string }[] }; target?: string }, _a: unknown, ctx: GqlContext) => {
      const target = relation.bibitem?.docidentifier?.[0]?.content ?? relation.target;
      return target ? ctx.loader.load(target) : null;
    },
  },

  Organization: {
    name: (org: { name?: unknown }) => scalarText(org.name),
    abbreviation: (org: { abbreviation?: unknown }) => scalarText(org.abbreviation),
    url: (org: { url?: unknown }) => scalarText(org.url),
  },

  Contributor: {
    role: (contributor: { role: unknown }) =>
      scalarText(asArray(contributor.role as never[])[0]),
    person: (contributor: { person?: { name?: { completename?: unknown } } }) => {
      const person = contributor.person;
      if (!person) return null;
      return {
        name: scalarContent(person.name?.completename),
        affiliation: asArray(person.name && (person.name as { affiliation?: unknown }).affiliation).map(String),
      };
    },
  },
};

export function graphqlRoute(): Handler<AppEnv> {
  const yoga = createYoga<{ env: Env; loader: DocumentLoader }>({
    schema: createSchema({ typeDefs, resolvers }),
    graphqlEndpoint: "/graphql",
  });
  return (c: Context<AppEnv>) => yoga(c.req.raw, { env: c.env, loader: createDocumentLoader(c.env) });
}
