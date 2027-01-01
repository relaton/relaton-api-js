// Representation transport: how the document GETs pick the gzip answer
// (relaton-api-js#385, #409). The worker compresses the non-JSON
// representations (XML, YAML, the citation exports) because the edge does
// not; the decision must follow the client's own Accept-Encoding, not the
// header the Worker sees.

/** Whether Accept-Encoding allows gzip (an explicit `q=0` for gzip declines it). */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const [name = "", ...params] = part.trim().toLowerCase().split(";");
    if (name.trim() !== "gzip") return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

/** The request fields the encoding decision reads. */
export interface EncodingRequest {
  raw: { cf?: { clientAcceptEncoding?: unknown } };
  header(name: string): string | undefined;
}

/**
 * The client's own Accept-Encoding. Cloudflare rewrites the Accept-Encoding
 * header a Worker sees to "br, gzip" and preserves what the client sent on
 * request.cf.clientAcceptEncoding ("" when the client sent no header) —
 * relaton-api-js#409. Reading the rewritten header made the worker gzip the
 * response for every client. The header is the fallback only when the runtime
 * carries no cf object (local workerd tests).
 */
export function clientAcceptEncoding(req: EncodingRequest): string | undefined {
  const cf = req.raw.cf;
  const client = cf && typeof cf.clientAcceptEncoding === "string" ? cf.clientAcceptEncoding : undefined;
  const seen = req.header("accept-encoding");
  // An empty cf value is either a client that sent no Accept-Encoding (its
  // header is then Cloudflare's normalized "br, gzip") or a runtime without
  // the normalization (local workerd tests), whose header carries the test's
  // own value. The normalized spelling disambiguates.
  if (client !== undefined && (client !== "" || seen === undefined || seen === "br, gzip")) return client;
  return seen;
}

/**
 * Whether the response is a gzip representation: the client's own encoding
 * when the runtime reports it, else the header (relaton-api-js#409).
 */
export function wantsGzip(clientEncoding: string | undefined, headerEncoding: string | undefined): boolean {
  return acceptsGzip(clientEncoding !== undefined ? clientEncoding : headerEncoding);
}
