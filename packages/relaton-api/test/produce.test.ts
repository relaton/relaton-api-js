import { describe, expect, it } from "vitest";
import { produceV2Chunks, type ProduceOptions } from "../src/ingest/produce";

const MANIFEST = JSON.stringify({ version: 2, shards: 1, count: 2 });

const YAML_DOC = (id: string) =>
  `---
schema_version: v1.5.6
title:
  content: Document ${id}
  type: main
docidentifier:
  content: ${id}
  type: RFC
  primary: true
`;

function stubFetch(
  shards: Record<string, unknown>,
  docs: Record<string, string>,
  manifest: Record<string, unknown> = { version: 2, shards: 1, count: 2 },
): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith("manifest.json")) return new Response(JSON.stringify(manifest));
    const shard = url.match(/(shard-\d{5}\.json)$/)?.[1];
    if (shard) {
      if (!(shard in shards)) return new Response("no", { status: 404 });
      return new Response(JSON.stringify(shards[shard]));
    }
    const file = url.split("/").slice(-2).join("/");
    if (file in docs) return new Response(docs[file]);
    return new Response("no", { status: 404 });
  }) as typeof fetch;
}

function options(over: Partial<ProduceOptions>): ProduceOptions {
  return {
    flavor: "rfcs",
    pagesBase: "https://pages.example/rfcs",
    onProgress: () => {},
    fetchImpl: stubFetch(
      { "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }, { r: "RFC 3986", file: "data/rfc3986.yaml" }] },
      {
        "data/rfc8446.yaml": YAML_DOC("RFC 8446"),
        "data/rfc3986.yaml": YAML_DOC("RFC 3986"),
      },
    ),
    ...over,
  };
}

async function collect(opts: ProduceOptions) {
  const chunks = [];
  for await (const chunk of produceV2Chunks(opts)) chunks.push(chunk);
  return chunks;
}

describe("produceV2Chunks", { timeout: 60_000 }, () => {
  it("turns machine-index rows into v2 rows: model JSON in, normalized key out", async () => {
    const chunks = await collect(options({ chunkSize: 10 }));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.final).toBe(true);
    expect(chunks[0]!.repo).toBe("relaton/relaton-data-rfcs");
    expect(chunks[0]!.rows).toEqual([
      {
        key: "RFC 8446",
        file: "data/rfc8446.yaml",
        data: { schema_version: "v1.5.6", title: { content: "Document RFC 8446", type: "main" }, docidentifier: { content: "RFC 8446", type: "RFC", primary: true } },
        keys: ["RFC8446"],
      },
      {
        key: "RFC 3986",
        file: "data/rfc3986.yaml",
        data: { schema_version: "v1.5.6", title: { content: "Document RFC 3986", type: "main" }, docidentifier: { content: "RFC 3986", type: "RFC", primary: true } },
        keys: ["RFC3986"],
      },
    ]);
  });

  it("respects the chunk size", async () => {
    const chunks = await collect(options({ chunkSize: 1 }));
    expect(chunks.map((c) => c.rows.length)).toEqual([1, 1]);
    expect(chunks.at(-1)!.final).toBe(true);
  });

  it("stamps the final chunk with the manifest's generated date", async () => {
    const opts = options({
      chunkSize: 10,
      fetchImpl: stubFetch(
        { "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }, { r: "RFC 3986", file: "data/rfc3986.yaml" }] },
        {
          "data/rfc8446.yaml": YAML_DOC("RFC 8446"),
          "data/rfc3986.yaml": YAML_DOC("RFC 3986"),
        },
        { version: 2, shards: 1, count: 2, generated: "2026-12-23" },
      ),
    });
    const chunks = await collect(opts);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.final).toBe(true);
    expect(chunks[0]!.lastModified).toBe("2026-12-23");
  });

  it("carries last_modified only on the final chunk, and null without a generated date", async () => {
    const withoutGenerated = await collect(options({ chunkSize: 10 }));
    expect(withoutGenerated).toHaveLength(1);
    expect(withoutGenerated[0]!.lastModified).toBeNull();

    const chunks = await collect(options({
      chunkSize: 1,
      fetchImpl: stubFetch(
        { "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }, { r: "RFC 3986", file: "data/rfc3986.yaml" }] },
        {
          "data/rfc8446.yaml": YAML_DOC("RFC 8446"),
          "data/rfc3986.yaml": YAML_DOC("RFC 3986"),
        },
        { version: 2, shards: 1, count: 2, generated: "2026-12-23" },
      ),
    }));
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.lastModified).toBeUndefined();
    expect(chunks[1]!.final).toBe(true);
    expect(chunks[1]!.lastModified).toBe("2026-12-23");
  });

  it("skips missing dataset documents without failing the wave", async () => {
    const opts = options({ chunkSize: 10 });
    opts.fetchImpl = stubFetch(
      { "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }, { r: "RFC GONE", file: "data/gone.yaml" }] },
      { "data/rfc8446.yaml": YAML_DOC("RFC 8446") },
    );
    const chunks = await collect(opts);
    expect(chunks[0]!.rows.map((r) => r.key)).toEqual(["RFC 8446"]);
    expect(chunks[0]!.final).toBe(true);
  });

  it("reads the monolith the manifest names when the corpus is below the sharding threshold", async () => {
    const opts = options({ chunkSize: 10 });
    const indexYaml = [
      "- :id:",
      "    _type: pubid:calconnect:standard",
      "  :file: data/cc-1.yaml",
      "- :id:",
      "    _type: pubid:calconnect:standard",
      "  :file: data/cc-2.yaml",
    ].join("\n");
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) return new Response(JSON.stringify({ version: 2, shards: 0, index: "index-v2", count: 2 }));
      if (url.endsWith("index-v2.yaml")) return new Response(indexYaml);
      const file = url.split("/").pop()!;
      if (file === "cc-1.yaml") return new Response(YAML_DOC("CC 1"));
      if (file === "cc-2.yaml") return new Response(YAML_DOC("CC 2"));
      return new Response("no", { status: 404 });
    }) as typeof fetch;

    const chunks = await collect(opts);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.rows.map((r) => r.key)).toEqual(["CC 1", "CC 2"]);
    expect(chunks[0]!.rows[0]!.keys).toEqual(["CC1"]);
    expect(chunks[0]!.final).toBe(true);
  });

  it("prefers the monolith over shards when the manifest names both", async () => {
    // Above the sharding threshold the publisher ships shards AND the
    // monolith; the 2026-11-12 iso walk proved a 16k-shard enumeration
    // loses shards to rate limits that the single monolith fetch survives.
    const opts = options({ chunkSize: 10 });
    const indexYaml = [
      "- :id:",
      "    _type: pubid:rfc:rfc",
      "  :file: data/rfc8446.yaml",
      "- :id:",
      "    _type: pubid:rfc:rfc",
      "  :file: data/rfc3986.yaml",
    ].join("\n");
    const fetched: string[] = [];
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith("manifest.json")) {
        return new Response(JSON.stringify({ version: 2, shards: 2, index: "index-v2", count: 2 }));
      }
      if (url.endsWith("index-v2.yaml")) return new Response(indexYaml);
      if (/shard-\d{5}\.json$/.test(url)) return new Response("no", { status: 404 });
      const file = url.split("/").slice(-2).join("/");
      if (file === "data/rfc8446.yaml") return new Response(YAML_DOC("RFC 8446"));
      if (file === "data/rfc3986.yaml") return new Response(YAML_DOC("RFC 3986"));
      return new Response("no", { status: 404 });
    }) as typeof fetch;

    const chunks = await collect(opts);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.rows.map((r) => r.key)).toEqual(["RFC 8446", "RFC 3986"]);
    expect(chunks[0]!.final).toBe(true);
    expect(fetched.some((u) => /shard-\d{5}\.json$/.test(u))).toBe(false);
  });

  it("resume fetches nothing before the checkpoint (relaton-api-js#137)", async () => {
    // from_chunk 1 = skip the first chunkSize rows: a resume of a
    // corpus-class walk must not re-fetch tens of thousands of documents
    // that are already in storage - the pointless prefix burst was what
    // re-tripped the rate limit and killed every resume.
    const fetched: string[] = [];
    const opts = options({ chunkSize: 1, fromChunk: 1 });
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) return new Response(MANIFEST);
      const shard = url.match(/(shard-\d{5}\.json)$/)?.[1];
      if (shard) {
        if (!(shard in shards)) return new Response("no", { status: 404 });
        return new Response(JSON.stringify(shards[shard]));
      }
      const file = url.split("/").slice(-2).join("/");
      fetched.push(file);
      if (file in docs) return new Response(docs[file]);
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const shards: Record<string, unknown> = {
      "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }, { r: "RFC 3986", file: "data/rfc3986.yaml" }],
    };
    const docs: Record<string, string> = {
      "data/rfc8446.yaml": YAML_DOC("RFC 8446"),
      "data/rfc3986.yaml": YAML_DOC("RFC 3986"),
    };
    const chunks = await collect(opts);
    // Chunk 1's document was never fetched (only the default-branch API
    // probe ran); chunk 2's dataset was, and it is the only emitted chunk.
    expect(fetched.filter((f) => f.startsWith("data/"))).toEqual(["data/rfc3986.yaml"]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.rows.map((r) => r.key)).toEqual(["RFC 3986"]);
    expect(chunks[0]!.final).toBe(true);
  });

  it("skips a second index row that shares a file, keeping the first key", async () => {
    const opts = options({ chunkSize: 10 });
    opts.fetchImpl = stubFetch(
      {
        "shard-00000.json": [
          { r: "IANA foo", file: "data/foo.yaml" },
          { r: "IANA foo/foo-1", file: "data/foo.yaml" },
        ],
      },
      { "data/foo.yaml": YAML_DOC("IANA foo") },
    );
    const chunks = await collect(opts);
    expect(chunks[0]!.rows).toHaveLength(1);
    expect(chunks[0]!.rows[0]!.key).toBe("IANA foo");
    expect(chunks[0]!.final).toBe(true);
  });

  it("re-keys colliding editions from their structured ids (relaton-api-js#129)", async () => {
    // Two IHO editions print the same docid; their printed keys collide.
    // The first keeps the printed key (deterministic index order), the
    // later rows re-key edition-bearing from their structured ids via the
    // pubid engine - no doc_keys collision, no silently collapsed edition.
    const engine = {
      parse: (ref: string) => ({
        render: () => ref,
        constructor: {
          fromHash: (h: Record<string, unknown>) => ({
            render: () => `IHO S-129 ${h.edition as string}`,
          }),
        },
      }),
    };
    const opts = options({
      flavor: "iho",
      chunkSize: 10,
      engine,
    });
    opts.fetchImpl = stubFetch(
      {
        "shard-00000.json": [
          {
            r: "IHO S-129",
            file: "data/s-129_1-0-0.yaml",
            id: { _type: "pubid:iho:standard", number: "129", edition: "1.0.0" },
          },
          {
            r: "IHO S-129",
            file: "data/s-129_1-1-0.yaml",
            id: { _type: "pubid:iho:standard", number: "129", edition: "1.1.0" },
          },
        ],
      },
      {
        "data/s-129_1-0-0.yaml": YAML_DOC("IHO S-129"),
        "data/s-129_1-1-0.yaml": YAML_DOC("IHO S-129"),
      },
    );
    const logs: string[] = [];
    const chunks = await collect({ ...opts, onProgress: (m) => logs.push(m) });
    const keys = chunks.flatMap((c) => c.rows.map((r) => r.key));
    // The first row keeps the printed key; the colliding row re-keys
    // edition-bearing from its id.
    expect(keys).toContain("IHO S-129");
    expect(keys.filter((k) => k === "IHO S-129")).toHaveLength(1);
    expect(keys).toContain("IHO S-129 1.1.0");
    // Both editions survive: no silent collapse, no PK crash.
    expect(chunks.flatMap((c) => c.rows)).toHaveLength(2);
    // The normalized lookup tokens are distinct.
    const tokens = chunks.flatMap((c) => c.rows.flatMap((r) => r.keys));
    expect(new Set(tokens).size).toBe(2);
    // The collision was surfaced in the run log, not silently dropped.
    expect(logs.some((m) => m.includes("deferred"))).toBe(true);
    expect(logs.some((m) => m.startsWith("re-keyed: data/s-129_1-1-0.yaml"))).toBe(true);
  });

  it("skips a colliding row whose structured id yields no key", async () => {
    const opts = options({
      chunkSize: 10,
      engine: {
        parse: () => null,
      },
    });
    opts.fetchImpl = stubFetch(
      {
        "shard-00000.json": [
          { r: "RFC 8446", file: "data/rfc8446.yaml" },
          { r: "RFC 8446", file: "data/rfc8446-bis.yaml", id: { _type: "x" } },
        ],
      },
      {
        "data/rfc8446.yaml": YAML_DOC("RFC 8446"),
        "data/rfc8446-bis.yaml": YAML_DOC("RFC 8446"),
      },
    );
    const logs: string[] = [];
    const chunks = await collect({ ...opts, onProgress: (m) => logs.push(m) });
    expect(chunks[0]!.rows.map((r) => r.key)).toEqual(["RFC 8446"]);
    expect(logs.some((m) => m.includes("carries no structured id"))).toBe(true);
  });

  it("keeps an alias spelling of a shared file as a doc_keys mapping (IANA registries)", async () => {
    // The IANA machine index maps TWO keys to one file: the structured
    // spelling and the contract's alias spelling ("IANA rpki-signed-objects").
    // The duplicate-file skip used to drop the alias key entirely, so
    // /v3/documents/IANA rpki-signed-objects 404'd while the dataset was
    // healthy (relaton-api-js#235). The alias renders from the row's
    // structured id after the walk.
    const engine = {
      parse: (ref: string) => ({
        render: () => ref,
        constructor: {
          fromHash: (h: Record<string, unknown>) => ({
            render: () => (h.sub_registry ? `IANA rpki ${h.sub_registry as string}` : "IANA rpki-signed-objects"),
          }),
        },
      }),
    };
    const opts = options({ chunkSize: 10, engine });
    opts.fetchImpl = stubFetch(
      {
        "shard-00000.json": [
          { r: "IANA rpki signed-objects", file: "data/rpki-signed-objects.yaml", id: { _type: "x", sub_registry: "signed-objects" } },
          { r: "IANA rpki-signed-objects", file: "data/rpki-signed-objects.yaml", id: { _type: "x" } },
        ],
      },
      { "data/rpki-signed-objects.yaml": YAML_DOC("IANA rpki signed-objects") },
    );
    const logs: string[] = [];
    const chunks = await collect({ ...opts, onProgress: (m) => logs.push(m) });
    const rows = chunks.flatMap((c) => c.rows);
    // One document row; the alias spelling rides the final chunk's
    // aliasKeys as a doc_keys-only mapping onto it.
    expect(rows).toHaveLength(1);
    expect(rows[0]!.key).toBe("IANA rpki signed-objects");
    const aliases = chunks.flatMap((c) => c.aliasKeys ?? []);
    expect(aliases).toEqual([{ key: "IANARPKI-SIGNED-OBJECTS", document: "IANA rpki signed-objects" }]);
    expect(logs.some((m) => m.startsWith("alias key:"))).toBe(true);
  });

  it("drops a shared-file row whose rendering is the document's own key", async () => {
    // Many IANA files carry two rows whose structured ids render ONE
    // document; a second mapping with the same token would trip doc_keys'
    // (key, document) primary key mid-import.
    const engine = {
      parse: (ref: string) => ({
        render: () => ref,
        constructor: { fromHash: (_h: Record<string, unknown>) => ({ render: () => "IANA rpki signed-objects" }) },
      }),
    };
    const opts = options({ chunkSize: 10, engine });
    opts.fetchImpl = stubFetch(
      {
        "shard-00000.json": [
          { r: "IANA rpki signed-objects", file: "data/rpki-signed-objects.yaml", id: { _type: "x" } },
          { r: "IANA rpki signed-objects", file: "data/rpki-signed-objects.yaml", id: { _type: "x" } },
        ],
      },
      { "data/rpki-signed-objects.yaml": YAML_DOC("IANA rpki signed-objects") },
    );
    const logs: string[] = [];
    const chunks = await collect({ ...opts, onProgress: (m) => logs.push(m) });
    expect(chunks.flatMap((c) => c.rows)).toHaveLength(1);
    expect(chunks.flatMap((c) => c.aliasKeys ?? [])).toEqual([]);
    expect(logs.some((m) => m.startsWith("skipped alias key:"))).toBe(true);
  });

  it("skips a second re-key that lands on an already-taken structured id", async () => {
    // A catalogue can list one document under several rows (BSI sells
    // digital and hardcopy rows of a standard); both printed keys collide
    // AND both structured ids render identically. A second row would push
    // the same (key, document) pair twice and trip doc_keys' primary key
    // mid-import (the bsi-10 leg, 2026-12-10). The first re-key wins the
    // id; the duplicate row skips until folded upstream.
    const engine = {
      parse: (ref: string) => ({
        render: () => ref,
        constructor: {
          fromHash: (_h: Record<string, unknown>) => ({
            render: () => "BS EN 50054 1.1.0",
          }),
        },
      }),
    };
    const opts = options({
      flavor: "bsi",
      chunkSize: 10,
      engine,
    });
    opts.fetchImpl = stubFetch(
      {
        "shard-00000.json": [
          {
            r: "BS EN 50054",
            file: "data/digital.yaml",
            id: { _type: "pubid:bsi:standard", number: "50054", edition: "1" },
          },
          {
            r: "BS EN 50054",
            file: "data/hardcopy.yaml",
            id: { _type: "pubid:bsi:standard", number: "50054", edition: "1" },
          },
          {
            r: "BS EN 50054",
            file: "data/audio.yaml",
            id: { _type: "pubid:bsi:standard", number: "50054", edition: "1" },
          },
        ],
      },
      {
        "data/digital.yaml": YAML_DOC("BS EN 50054"),
        "data/hardcopy.yaml": YAML_DOC("BS EN 50054"),
        "data/audio.yaml": YAML_DOC("BS EN 50054"),
      },
    );
    const logs: string[] = [];
    const chunks = await collect({ ...opts, onProgress: (m) => logs.push(m) });
    const rows = chunks.flatMap((c) => c.rows);
    // The printed key survives once and the id is taken once: emitting the
    // pair twice is the PK crash this guards.
    const keys = rows.map((r) => r.key);
    expect(keys).toContain("BS EN 50054");
    expect(keys.filter((k) => k === "BS EN 50054 1.1.0")).toHaveLength(1);
    expect(rows).toHaveLength(2);
    // The duplicate was surfaced, not silent.
    expect(logs.some((m) => m.startsWith("skipped duplicate re-key: data/audio.yaml"))).toBe(true);
  });

  it("fails loudly when a shard cannot be fetched after backoff", async () => {
    const opts = options({ chunkSize: 10, retryDelaysMs: [1, 1, 1] });
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) return new Response(JSON.stringify({ version: 2, shards: 2, count: 2 }));
      const shard = url.match(/(shard-\d{5}\.json)$/)?.[1];
      // shard-00001 never loads: the manifest promises it, so the walk
      // must abort instead of ingesting a fraction of the flavor.
      if (shard === "shard-00001.json") return new Response("no", { status: 404 });
      if (shard) return new Response(JSON.stringify(shards[shard]));
      const file = url.split("/").slice(-2).join("/");
      if (file in docs) return new Response(docs[file]);
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const shards: Record<string, unknown> = {
      "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }],
      "shard-00001.json": [{ r: "RFC 3986", file: "data/rfc3986.yaml" }],
    };
    const docs: Record<string, string> = { "data/rfc8446.yaml": YAML_DOC("RFC 8446") };
    await expect(collect(opts)).rejects.toThrow(/enumeration incomplete.*1 of 2 shards/);
  });

  it("fails loudly when enumeration is materially below the manifest count", async () => {
    // A shard file that loads but was truncated at the publisher: fewer
    // rows than the manifest's own tally. The per-shard fatal above cannot
    // see this; the completeness gate must.
    const opts = options({ chunkSize: 10 });
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) {
        return new Response(JSON.stringify({ version: 2, shards: 1, count: 400 }));
      }
      const shard = url.match(/(shard-\d{5}\.json)$/)?.[1];
      if (shard) {
        const rows = shards[shard] as unknown[];
        return new Response(JSON.stringify(rows.slice(0, 2))); // 2 of 400
      }
      const file = url.split("/").slice(-2).join("/");
      if (file in docs) return new Response(docs[file]);
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const shards: Record<string, unknown> = {
      "shard-00000.json": Array.from({ length: 400 }, (_, i) => ({ r: `RFC ${i}`, file: `data/rfc${i}.yaml` })),
    };
    const docs: Record<string, string> = { "data/rfc0.yaml": YAML_DOC("RFC 0") };
    await expect(collect(opts)).rejects.toThrow(/enumeration incomplete.*of 400 rows/);
  });

  it("retries a throttled shard fetch instead of dropping the shard", async () => {
    const opts = options({ chunkSize: 10, retryDelaysMs: [1, 1, 1] });
    let shardFetches = 0;
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) return new Response(MANIFEST);
      const shard = url.match(/(shard-\d{5}\.json)$/)?.[1];
      if (shard) {
        shardFetches += 1;
        if (shardFetches === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        if (!(shard in shards)) return new Response("no", { status: 404 });
        return new Response(JSON.stringify(shards[shard]));
      }
      const file = url.split("/").slice(-2).join("/");
      if (file in docs) return new Response(docs[file]);
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const shards: Record<string, unknown> = {
      "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }, { r: "RFC 3986", file: "data/rfc3986.yaml" }],
    };
    const docs: Record<string, string> = {
      "data/rfc8446.yaml": YAML_DOC("RFC 8446"),
      "data/rfc3986.yaml": YAML_DOC("RFC 3986"),
    };
    const chunks = await collect(opts);
    expect(shardFetches).toBe(2);
    expect(chunks[0]!.rows).toHaveLength(2);
    expect(chunks[0]!.final).toBe(true);
  });

  it("does not stamp final when maxRows truncates the wave", async () => {
    const chunks = await collect(options({ chunkSize: 1, maxRows: 1 }));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.final).toBe(false);
  });

  it("backs off and retries a 429 dataset fetch instead of skipping the row", async () => {
    const shards: Record<string, unknown> = {
      "shard-00000.json": [{ r: "RFC 8446", file: "data/rfc8446.yaml" }, { r: "RFC 3986", file: "data/rfc3986.yaml" }],
    };
    const docs: Record<string, string> = {
      "data/rfc8446.yaml": YAML_DOC("RFC 8446"),
      "data/rfc3986.yaml": YAML_DOC("RFC 3986"),
    };
    const opts = options({ chunkSize: 10, retryDelaysMs: [1, 1, 1] });
    let rfc8446Fetches = 0;
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) return new Response(MANIFEST);
      const shard = url.match(/(shard-\d{5}\.json)$/)?.[1];
      if (shard) {
        if (!(shard in shards)) return new Response("no", { status: 404 });
        return new Response(JSON.stringify(shards[shard]));
      }
      if (url.endsWith("data/rfc8446.yaml")) {
        rfc8446Fetches += 1;
        if (rfc8446Fetches === 1) {
          return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        }
      }
      const file = url.split("/").slice(-2).join("/");
      if (file in docs) return new Response(docs[file]);
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const logs: string[] = [];
    const chunks = await collect({ ...opts, onProgress: (m) => logs.push(m) });
    expect(rfc8446Fetches).toBe(2); // the 429 was retried, not skipped
    expect(chunks[0]!.rows.map((r) => r.key)).toEqual(["RFC 8446", "RFC 3986"]);
    expect(chunks[0]!.final).toBe(true);
    expect(logs.some((m) => m.includes("HTTP 429"))).toBe(true);
  });

  it("throttles the fetch concurrency when the host pushes back", async () => {
    const shards: Record<string, unknown> = { "shard-00000.json": [{ r: "RFC 1", file: "data/rfc1.yaml" }] };
    const docs: Record<string, string> = { "data/rfc1.yaml": YAML_DOC("RFC 1") };
    const opts = options({ chunkSize: 10, retryDelaysMs: [1, 1, 1], concurrency: 16 });
    let rfc1Fetches = 0;
    opts.fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) return new Response(JSON.stringify({ version: 2, shards: 1, count: 1 }));
      const shard = url.match(/(shard-\d{5}\.json)$/)?.[1];
      if (shard) {
        if (!(shard in shards)) return new Response("no", { status: 404 });
        return new Response(JSON.stringify(shards[shard]));
      }
      if (url.endsWith("data/rfc1.yaml")) {
        rfc1Fetches += 1;
        if (rfc1Fetches <= 3) {
          // Repeated 429s: the gate halves its overlap each time it sees
          // one (16 -> 8 -> 4, the floor). The retry budget is three.
          return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
        }
      }
      const file = url.split("/").slice(-2).join("/");
      if (file in docs) return new Response(docs[file]);
      return new Response("no", { status: 404 });
    }) as typeof fetch;
    const logs: string[] = [];
    const chunks = await collect({ ...opts, onProgress: (m) => logs.push(m) });
    expect(chunks[0]!.rows.map((r) => r.key)).toEqual(["RFC 1"]);
    expect(chunks[0]!.final).toBe(true);
    expect(logs.some((m) => m.includes("throttling: dataset fetch concurrency -> 8"))).toBe(true);
    expect(logs.some((m) => m.includes("-> 4"))).toBe(true);
  });

  it("fails loudly when the Pages site has no machine index", async () => {
    const opts = options({});
    opts.fetchImpl = (async () => new Response("no", { status: 404 })) as typeof fetch;
    await expect(collect(opts)).rejects.toThrow(/no machine index|HTTP 404/);
  });
});
