---
"@causalog/postgres": patch
"@causalog/sqlite": patch
"@causalog/kv": patch
"@causalog/api": patch
"@causalog/atom": patch
"@causalog/auth-oidc": patch
"@causalog/alchemy": patch
"json-logic-effect": patch
---

An example on every function of the stores (Postgres, SQLite, key-value), the Api, atoms, OIDC, Alchemy and JSON
Logic, in each one's own comment (an `**Example**` line, then a TypeScript block that type-checks against the
guide's library model). Every exported name now says since when it exists (`@since 0.1.0`) and how settled it is:
`@public` for the roots of `@causalog/postgres`, `@causalog/sqlite` and `@causalog/api`, `@experimental` for the
rest. Comments only: no code or type changed.
