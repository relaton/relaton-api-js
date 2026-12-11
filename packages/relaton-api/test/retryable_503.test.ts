import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";

// relaton-api-js#235: the retryable-read 503 must carry the RFC 9457 media
// type. The contract runner (and every consumer) classifies a 503 as
// "back off" by application/problem+json; sent as application/json, a
// documented overload reads as an outage and the contract suite fails
// through import windows (the 2026-12-11 flaky runs).
describe("the retryable-read 503", () => {
  it("answers problem+json with Retry-After when the database is overloaded", async () => {
    const app = createApp({});
    const env = {
      DB: {
        prepare: () => {
          throw new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window");
        },
      },
    } as never;
    const res = await app.request("https://api.relaton.org/v3/status", {}, env);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("retry-after")).toBe("60");
    const body = (await res.json()) as { type: string };
    expect(body.type).toBe("https://api.relaton.org/problems/overloaded");
  });
});
