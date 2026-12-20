---
"@causalog/api": minor
---

The `causalog` command-line tool (U03): a `bin` of `@causalog/api` that talks to a served `Api` over its plain HTTP surface. `causalog describe` lists the commands and queries (from `/openapi.json`); `causalog run <Command> --input '<json>'` runs a command; `causalog query <Query> --params '<json>'` runs a query; `causalog watch <Query> --params '<json>'` prints each answer as it changes, one JSON line each (Server-Sent Events). The URL comes from `--url`, else the `url` of a stack's outputs file (`--outputs <file>`), else `CAUSALOG_URL`; `--token` (or `CAUSALOG_TOKEN`) is sent as a bearer token. Exit codes: 0, 2 for a refusal (its tag and message on standard error), 1 otherwise. The new entry `@causalog/api/cli` exports `main`, `MainOptions`, `layerNode` and `urlFromOutputs`; `effect/cli` stays out of `@causalog/api`'s main entry.
