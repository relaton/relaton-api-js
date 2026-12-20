// The store protocol's serving side (relaton-api-js#160): the canonical
// serialization and digest of a document value, and the conditional-header
// parsing the object routes use. The wire contract is the one defined by
// lutaml-store's Protocol (lib/lutaml/store/protocol): a digest is
// "sha256:<hex>" over the canonical serialization, and a journal record is
// {seq, key, digest, op, generation} in that order.
//
// The canonical serialization is compact JSON with object keys sorted by
// code point — the Ruby Protocol.canonical_bytes form (JSON.generate over a
// key-sorted value), so a Ruby client and the API agree on a document's
// digest byte for byte.

export const STORE_GENERATION_KEY = "store_generation";
export const DEFAULT_GENERATION = 1;

/** Compare two strings by Unicode code point (Ruby's String ordering). */
export function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  const n = Math.min(left.length, right.length);
  for (let i = 0; i < n; i++) {
    const diff = left[i]!.codePointAt(0)! - right[i]!.codePointAt(0)!;
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

/**
 * The canonical JSON text of a parsed JSON value: compact, keys sorted at
 * every level, strings escaped exactly as JSON.stringify escapes them.
 * Undefined object properties are omitted (JSON semantics).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort(compareCodePoints);
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
    }
    default:
      return JSON.stringify(String(value));
  }
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The protocol digest of canonical JSON text: "sha256:<hex>". */
export async function digestOfCanonical(canonical: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return `sha256:${toHex(hash)}`;
}

/** The protocol digest of a value: "sha256:<hex>" over its canonical JSON. */
export function digestOf(value: unknown): Promise<string> {
  return digestOfCanonical(canonicalJson(value));
}

/** The HTTP ETag form of a digest: the digest in quotes. */
export function entityTagOf(digest: string): string {
  return `"${digest}"`;
}

/**
 * The entity-tag values of a conditional header, in the digest spelling:
 * weak prefixes and the surrounding quotes stripped.
 */
export function parseEntityTagList(header: string | undefined): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => part.replace(/^W\//i, "").trim())
    .map((part) => (part.startsWith('"') && part.endsWith('"') && part.length >= 2 ? part.slice(1, -1) : part));
}

/** GET semantics: If-None-Match is satisfied when a tag names the digest. */
export function ifNoneMatchSatisfied(header: string | undefined, digest: string): boolean {
  const tags = parseEntityTagList(header);
  return tags.includes("*") || tags.includes(digest);
}

/**
 * PUT/DELETE semantics: If-Match passes when `*` and the key exists, or when
 * one of its tags is the key's current digest. An absent header passes.
 */
export function ifMatchSatisfied(header: string | undefined, currentDigest: string | null): boolean {
  if (header === undefined) return true;
  const tags = parseEntityTagList(header);
  if (tags.includes("*")) return currentDigest !== null;
  return currentDigest !== null && tags.includes(currentDigest);
}

/**
 * PUT/DELETE semantics: If-None-Match: * requires the key not to exist
 * (the nil-digest expectation of put_if_unchanged); a digest tag requires
 * the stored digest to differ from every named tag. An absent header passes.
 */
export function ifNoneMatchAllows(header: string | undefined, currentDigest: string | null): boolean {
  if (header === undefined) return true;
  const tags = parseEntityTagList(header);
  if (tags.includes("*")) return currentDigest === null;
  return currentDigest === null || !tags.includes(currentDigest);
}
