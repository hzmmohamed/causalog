# @causalog/projection-postgraphile

PostGraphile smart tags for [`@causalog/projection-postgres`](../projection-postgres#readme): `SmartTags` declares
a projector's tables and views with the tags PostGraphile reads, renders them into the schema's comments, and lints
them against the declaration.

ESM only: the package ships no CommonJS build (effect-qb, which `@causalog/projection-postgres/qb` builds on, ships
none). Import it from an ES module.

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).
