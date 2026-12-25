# @causalog/projection

The pure half of [causalog](../causalog#readme)'s projector: what a handler returns and how a batch of it
combines, with no SQL client anywhere in it.

| Namespace | What it holds |
|---|---|
| `Intent` | a handler's intents: `upsert`, `del`, `delta`, `stamp`, `undo` |
| `Combine` | a batch of intents combined per table and key |
| `ModelTable` | the reference applier: the intents run over in-memory tables |
| `Freshness` | the freshness a projector is declared with, and its tier |
| `TieredSemaphore`, `BatchPermits` | the permits that share one pool between the tiers |
| `ReadRange` | the store range a step reads |
| `Ddl` | the DDL text a declaration is written in (`ddl`) |

`@causalog/projection-postgres` runs these over Postgres; `@causalog/projection-hosting` hosts it, and
`@causalog/projection-postgraphile` adds PostGraphile's smart tags.

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).
