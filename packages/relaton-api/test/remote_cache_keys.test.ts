import { describe, expect, it } from "vitest";
import { canonicalizeRemoteKey, doiOf, isbnOf, remoteKeyPath } from "../src/remote/keys";
import {
  DOI_TTL_POLICY,
  ISBN_TTL_POLICY,
  positiveTtlMs,
  remoteCacheControl,
  remoteCachePolicy,
  ttlPolicyOf,
  upstreamMaxAgeSeconds,
} from "../src/remote/config";
import type { Env } from "../src/env";

// The remote cache's key contract (relaton-api-js#308): every spelling of one
// remote identity is one entry, so a miss on one form is never cached for
// another — the client and the server agree on the key a request names.

const DOI = "10.1002/9781118653128";

function env(vars: Partial<Env>): Env {
  return vars as Env;
}

describe("canonicalizeRemoteKey", () => {
  it("folds every DOI spelling into one canonical key", () => {
    const forms = [
      `doi:${DOI}`,
      `DOI:${DOI}`,
      `doi: ${DOI}`,
      `https://doi.org/${DOI}`,
      `http://dx.doi.org/${DOI}`,
      `https://DX.DOI.ORG/${DOI}`,
      DOI,
      `${DOI}/`,
      `  ${DOI}  `,
    ];
    for (const form of forms) {
      expect(canonicalizeRemoteKey(form), form).toEqual({
        namespace: "doi",
        identifier: DOI,
        key: `doi:${DOI}`,
      });
    }
  });

  it("drops a URL's query and fragment: neither is part of the DOI", () => {
    expect(canonicalizeRemoteKey(`https://doi.org/${DOI}?download=true`)).toEqual({
      namespace: "doi",
      identifier: DOI,
      key: `doi:${DOI}`,
    });
    expect(doiOf(`https://doi.org/${DOI}#section-2`)).toBe(DOI);
  });

  it("lower-cases a DOI: it is case-insensitive, so two casings are one entry", () => {
    expect(canonicalizeRemoteKey("doi:10.1002/9781118653128")).toEqual(
      canonicalizeRemoteKey("doi:10.1002/9781118653128".toUpperCase()),
    );
    expect(canonicalizeRemoteKey("10.1109/IEEESTD.2014.6835311")?.identifier)
      .toBe("10.1109/ieeestd.2014.6835311");
  });

  it("answers null for anything that is not a DOI", () => {
    for (const input of [
      "ISO 9001:2015",
      "RFC 8446",
      "doi:",
      "doi:10.1002/",
      "10.123/short-registry",
      "10.1002/has a space",
      "doi:10.1002/scratch<this>",
      "10.1002",
      `doi:${"10.1002/" + "x".repeat(600)}`,
    ]) {
      expect(canonicalizeRemoteKey(input), input).toBeNull();
    }
  });

  it("percent-encodes the canonical key as one path segment", () => {
    expect(remoteKeyPath(canonicalizeRemoteKey(`doi:${DOI}`)!))
      .toBe(`/v3/documents/${encodeURIComponent(`doi:${DOI}`)}`);
  });
});

// ISBN-10 0-306-40615-2 is the canonical ISBN-13 978-0-306-40615-7.
const ISBN13 = "9780306406157";
const ISBN10 = "0306406152";

describe("ISBN canonicalization (relaton-api-js#308)", () => {
  it("folds every ISBN spelling into one canonical ISBN-13 key", () => {
    const forms = [
      `isbn:${ISBN13}`,
      `ISBN:${ISBN13}`,
      `ISBN ${ISBN13}`,
      `ISBN-13: 978-0-306-40615-7`,
      `urn:isbn:${ISBN13}`,
      `978-0-306-40615-7`,
      ISBN13,
      // ISBN-10 becomes the 978 ISBN-13 with a recomputed check digit.
      `isbn:${ISBN10}`,
      `ISBN 0-306-40615-2`,
      `0-306-40615-2`,
      `0306406152`,
    ];
    for (const form of forms) {
      expect(canonicalizeRemoteKey(form), form).toEqual({
        namespace: "isbn",
        identifier: "9780306406157",
        key: `isbn:${ISBN13}`,
      });
    }
    expect(isbnOf("ISBN-10: 0306406152")).toBe(ISBN13);
    expect(isbnOf("0-8044-2957-X")).not.toBeNull(); // ISBN-10 with an X check digit
  });

  it("answers null for anything that is not an ISBN or fails its check digit", () => {
    for (const input of [
      "ISO 9001:2015",
      "RFC 8446",
      "isbn:",
      "isbn:9780306406158", // wrong check digit
      "0306406153", // wrong ISBN-10 check digit
      "978030640615", // 12 digits
      "9770306406157", // not a 978/979 Bookland prefix
      "isbn:9780306406157X",
      "9780306406157000000",
    ]) {
      expect(canonicalizeRemoteKey(input), input).toBeNull();
    }
  });

  it("keeps DOI a DOI: a DOI never canonicalizes as an ISBN", () => {
    expect(canonicalizeRemoteKey(`doi:${DOI}`)).toEqual({ namespace: "doi", identifier: DOI, key: `doi:${DOI}` });
  });
});

describe("remoteCachePolicy", () => {
  it("is off by default: an unconfigured deployment never touches an upstream", () => {
    expect(remoteCachePolicy(env({})).namespaces.size).toBe(0);
    expect(remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "" })).namespaces.size).toBe(0);
    expect(remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "  " })).namespaces.size).toBe(0);
  });

  it("allowlists a namespace this build has an adapter for", () => {
    expect([...remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "doi" })).namespaces]).toEqual(["doi"]);
    expect([...remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: " DOI , doi " })).namespaces]).toEqual(["doi"]);
  });

  it("ignores a namespace it has no adapter for, rather than failing the read path", () => {
    const policy = remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "datacite" }));
    expect(policy.namespaces.size).toBe(0);
    expect([...remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "datacite,doi,isbn" })).namespaces].sort())
      .toEqual(["doi", "isbn"]);
  });

  it("kill switch: off whatever the allowlist says", () => {
    for (const value of ["1", "true", "on", "YES"]) {
      expect(remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "doi", REMOTE_CACHE_DISABLED: value })).namespaces.size, value).toBe(0);
    }
    expect(remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "doi", REMOTE_CACHE_DISABLED: "0" })).namespaces.size).toBe(1);
    expect(remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "doi", REMOTE_CACHE_DISABLED: "off" })).namespaces.size).toBe(1);
  });

  it("read-only mode keeps the namespace but writes nothing", () => {
    expect(remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "doi", REMOTE_CACHE_READ_ONLY: "1" })))
      .toEqual({ namespaces: new Set(["doi"]), readOnly: true });
    expect(remoteCachePolicy(env({ REMOTE_CACHE_NAMESPACES: "doi" })).readOnly).toBe(false);
  });

  it("every namespace of the allowlist has a TTL policy", () => {
    expect(ttlPolicyOf("doi")).toBe(DOI_TTL_POLICY);
    expect(ttlPolicyOf("isbn")).toBe(ISBN_TTL_POLICY);
    expect(ttlPolicyOf("datacite")).toBeNull();
  });
});

describe("the TTL policy", () => {
  it("uses the namespace default when the upstream sends no Cache-Control", () => {
    expect(positiveTtlMs(DOI_TTL_POLICY, null)).toBe(DOI_TTL_POLICY.positiveMs);
    expect(upstreamMaxAgeSeconds(null)).toBeNull();
    expect(upstreamMaxAgeSeconds("no-store")).toBeNull();
  });

  it("honors an upstream max-age within its ceiling", () => {
    expect(positiveTtlMs(DOI_TTL_POLICY, upstreamMaxAgeSeconds("max-age=3600"))).toBe(3_600_000);
    // A floor keeps a `max-age=1` from turning the cache into a pass-through.
    expect(positiveTtlMs(DOI_TTL_POLICY, upstreamMaxAgeSeconds("max-age=1"))).toBe(60_000);
    // A ceiling keeps a `max-age=31536000` from freezing mutable metadata.
    expect(positiveTtlMs(DOI_TTL_POLICY, upstreamMaxAgeSeconds("max-age=31536000")))
      .toBe(DOI_TTL_POLICY.maxUpstreamMaxAgeMs);
  });

  it("reads a quoted, spaced or lowercase max-age", () => {
    expect(upstreamMaxAgeSeconds('public, max-age="300", s-maxage=600')).toBe(300);
    expect(upstreamMaxAgeSeconds("MAX-AGE=900")).toBe(900);
  });

  it("states the fresh window and the stale window in Cache-Control", () => {
    expect(remoteCacheControl(3600, 86400)).toBe("public, max-age=3600, stale-while-revalidate=86400");
    expect(remoteCacheControl(0, 0)).toBe("public, max-age=0");
    expect(remoteCacheControl(-5, 30)).toBe("public, max-age=0, stale-while-revalidate=30");
  });
});
