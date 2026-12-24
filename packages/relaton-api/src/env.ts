// ADMIN_TOKEN and GITHUB_TOKEN are secrets, invisible to `wrangler types`
// regeneration. ADMIN_TOKEN gates the admin routes and moderation;
// GITHUB_TOKEN (optional) opens the data-repo PRs an approved contribution
// lands as (relaton-api-js#181).
//
// The REMOTE_CACHE_* vars are the remote cache's flags (relaton-api-js#308,
// src/remote/config.ts): the namespace allowlist, the kill switch and the
// serve-only mode. All three are unset in a default deployment, which keeps
// the cache off; they are plain `vars`, so an operator flips them without a
// code change.
export type Env = Cloudflare.Env & {
  ADMIN_TOKEN: string;
  GITHUB_TOKEN?: string;
  REMOTE_CACHE_NAMESPACES?: string;
  REMOTE_CACHE_DISABLED?: string;
  REMOTE_CACHE_READ_ONLY?: string;
};
export type AppEnv = { Bindings: Env };
