# @causalog/projection-hosting

Hosting [`@causalog/projection-postgres`](../projection-postgres#readme)'s projectors: `Drain` catches their units
up within a time budget, a step at a time, and `ReadFreshness` says how fresh a read is and which units serve it.

ESM only: the package ships no CommonJS build (effect-qb, which `@causalog/projection-postgres/qb` builds on, ships
none). Import it from an ES module.

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).
