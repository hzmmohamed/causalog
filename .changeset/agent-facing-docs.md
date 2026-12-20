---
"causalog": patch
"create-causalog": patch
"@causalog/alchemy": patch
"@causalog/api": patch
"@causalog/atom": patch
"@causalog/auth-oidc": patch
"@causalog/kv": patch
"@causalog/postgres": patch
"@causalog/sqlite": patch
"@causalog/sync": patch
"@causalog/testing": patch
---

Agent-facing files and docs (API G2, #365); no API change.

- `causalog` ships `AGENTS.md` (`node_modules/causalog/AGENTS.md`): what the library is, the entry points, a
  complete model, how to run a command and a query, and the API's rules with the mistakes they prevent. Every
  package's README points to it.
- A project made by `npm create causalog` has the same `AGENTS.md` (copied from the package's at build time) and a
  `CLAUDE.md` that points to it. It also keeps `src/first.ts` (step 1 of the guide), and its README says in which
  order to replace the files and that the creator has no other flags yet.
- The JSDoc that ships in the `.d.ts` files no longer cites plan or todo ids, and its examples use public names
  (`Model.kit`, the library's tags). `EventDefinition`'s properties each have their own documentation, which an
  editor shows on hover; `description` is documented as a lower-case noun phrase without a full stop.
- The READMEs of `@causalog/api`, `@causalog/postgres`, `@causalog/sqlite`, `@causalog/sync`,
  `@causalog/alchemy` and `@causalog/testing` have an install line and an example that `pnpm docs:examples`
  type-checks.
