---
"causalog": minor
"@causalog/testing": minor
---

Workers hygiene (C15). Breaking: `DomainLint.expectDomainMap` and `DomainLint.UPDATE_BASELINE_ENV` leave the core (no alias, DR-15); the helper is `expectDomainMap(registry, { baselinePath, rules? })` from `@causalog/testing`, with the same behaviour (it rewrites the baseline when `GES_UPDATE_DOMAIN_BASELINE` is set), and `ExpectDomainMapOptions` moves with it. `DomainLint.checkDomainMap`, `baselineOf`, `parseBaseline` and `formatFindings` stay in the core. The core's root entry no longer imports `node:fs` (it did, lazily, for the helper), so every entry of `causalog`, `@causalog/sync`, `@causalog/kv`, `@causalog/api`, `@causalog/atom`, `@causalog/auth-oidc` and `json-logic-effect` bundles for Cloudflare Workers with no Node built-in, and imports there with no Node global: `pnpm workers-check` (run by `pnpm dist-smoke`) bundles each published entry with the `workerd` conditions and checks it.
