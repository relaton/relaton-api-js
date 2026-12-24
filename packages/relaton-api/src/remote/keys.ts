// The remote cache's key canonicalization (relaton-api-js#308).
//
// One logical entry per remote identity, however the caller spelled it. The
// same function serves the read path (before any lookup) and the write path
// (the D1 primary key), so a miss on one spelling can never be cached for
// another: `doi:10.1002/9781118653128`, `https://doi.org/10.1002/…` and the
// bare `10.1002/…` are one key here, exactly as `Relaton::Doi.doi_of` folds
// them in the Ruby gem (lib/relaton/doi.rb) — the client and the server
// agree on the entry a request names.
//
// A DOI is case-insensitive (DOI Handbook, "DOI name syntax"), so the
// canonical form lower-cases it: a DOI printed `10.1002/9781118653128` and
// one printed `10.1002/9781118653128` differently only in case must not
// become two entries, one of them a miss.

export interface RemoteKey {
  /** The adapter namespace (`doi`); a future adapter adds its own. */
  namespace: string;
  /** The bare identifier the upstream API takes (`10.1002/9781118653128`). */
  identifier: string;
  /** The cache key: `<namespace>:<identifier>`. */
  key: string;
}

// 10.<registry directory 4-9 digits>/<suffix> — the DOI syntax, with the
// suffix non-empty and free of characters no DOI carries in practice.
const DOI_RE = /^10\.\d{4,9}\/\S+$/i;
// The spellings a caller, a bibliography or a cache key may carry.
const DOI_URL_PREFIX_RE = /^https?:\/\/(?:dx\.)?doi\.org\//i;
const DOI_SCHEME_PREFIX_RE = /^doi:/i;
// A DOI suffix may hold almost anything, but never whitespace or a
// reserved URL character: those come from a truncated paste, not a DOI.
const DOI_UNSAFE_RE = /[\s<>"{}|^`\\]/;

/** The longest identifier this cache will key. A real DOI is far shorter. */
export const REMOTE_IDENTIFIER_MAX = 512;

/**
 * The bare DOI of any form a caller writes, or null when the input is not a
 * DOI at all.
 */
export function doiOf(input: string): string | null {
  let text = input.trim();
  if (!text || text.length > REMOTE_IDENTIFIER_MAX) return null;

  if (DOI_URL_PREFIX_RE.test(text)) {
    // A URL form ends at its query or fragment: neither is part of the DOI.
    text = text.slice(text.indexOf("://") + 3).replace(/^[^/]*\//, "");
    text = text.split(/[?#]/, 1)[0] ?? "";
  } else {
    text = text.replace(DOI_SCHEME_PREFIX_RE, "");
  }
  // `doi: 10.…` and a URL pasted with a space are the same DOI.
  text = text.trim();
  // A directory-style trailing slash is the URL's, not the identifier's.
  text = text.replace(/\/+$/, "").trim();
  if (!text || DOI_UNSAFE_RE.test(text) || !DOI_RE.test(text)) return null;
  return text.toLowerCase();
}

/**
 * The canonical remote key of a document key, or null when no remote
 * namespace claims it (the ordinary dataset-key case — the caller answers
 * from the dataset alone).
 */
export function canonicalizeRemoteKey(input: string): RemoteKey | null {
  const doi = doiOf(input);
  if (doi !== null) return { namespace: "doi", identifier: doi, key: `doi:${doi}` };
  return null;
}

/** The request path of a canonical remote key: one percent-encoded segment. */
export function remoteKeyPath(key: RemoteKey): string {
  return `/v3/documents/${encodeURIComponent(key.key)}`;
}
