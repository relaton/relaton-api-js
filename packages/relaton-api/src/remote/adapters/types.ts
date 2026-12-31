// The shared contract of the remote-cache adapters: one adapter per upstream
// namespace (lib/remote/adapters/<namespace>.ts). The read path calls only
// these three methods, so a new upstream is a new adapter file and an entry
// in REMOTE_ADAPTERS — no route change.

import type { RelatonItem } from "relaton";
import type { RemoteKey } from "../keys";
import type { UpstreamBudget, UpstreamClient } from "../upstream";

export interface AdapterContext {
  client: UpstreamClient;
  budget: UpstreamBudget;
  /** The `fetched` date stamped on a stored item, as the gem's `parse_fetched`. */
  fetchedOn: string;
  /**
   * When set, the optional enrichments race this grace window instead of
   * holding the fetch: the adapter answers with the item as far as the
   * enrichments got and returns a `hydration` callback for the background
   * rewrite (relaton-api-js#393). Absent (the warm path), the fetch waits
   * for every enrichment.
   */
  enrichmentGraceMs?: number;
}

export type AdapterResult =
  | {
      kind: "item";
      item: RelatonItem;
      json: string;
      xml: string;
      flavor: string;
      sourceUrl: string;
      upstream: { etag: string | null; lastModified: string | null; maxAgeSeconds: number | null };
      calls: number;
      /**
       * The optional enrichments that did not answer inside the grace window:
       * resolves to the enriched representations when they finish, or null
       * when the enriched item fails validation. The caller rewrites the
       * stored entry with them in the background (relaton-api-js#393).
       */
      hydration?: () => Promise<{ json: string; xml: string } | null>;
    }
  | { kind: "not_found"; reason: string; detail: string; sourceUrl: string | null; calls: number }
  | { kind: "unsupported"; reason: string; detail: string; calls: number }
  | { kind: "rejected"; reason: string; detail: string; calls: number }
  | { kind: "transient"; detail: string; calls: number };

export interface RemoteAdapter {
  namespace: string;
  grammarVersion: string;
  /** The hosts this adapter may call, for the per-host limits and the metrics. */
  hosts: readonly string[];
  flavorOf(identifier: string): string;
  fetch(ctx: AdapterContext, key: RemoteKey): Promise<AdapterResult>;
}
