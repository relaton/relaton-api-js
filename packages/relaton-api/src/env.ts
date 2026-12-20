// ADMIN_TOKEN and GITHUB_TOKEN are secrets, invisible to `wrangler types`
// regeneration. ADMIN_TOKEN gates the admin routes and moderation;
// GITHUB_TOKEN (optional) opens the data-repo PRs an approved contribution
// lands as (relaton-api-js#181).
export type Env = Cloudflare.Env & { ADMIN_TOKEN: string; GITHUB_TOKEN?: string };
export type AppEnv = { Bindings: Env };
