# @causalog/projection-hosting

Hosting [`@causalog/projection-postgres`](../projection-postgres#readme)'s projectors: `Backfill` sets up their
units and fills them to the store's head at deploy, with progress per unit, `Drain` catches them up within a time
budget, a step at a time, and `ReadFreshness` says how fresh a read is and which units serve it.

`Backfill.run(projectors, { budget, onProgress })` takes declared projectors and the warm queries' units
(`Warm.projectors(model, { schema })`) alike. An interrupted fill leaves what it committed, and the next run goes on
from each unit's checkpoint; the first unit it cannot fill fails the run with `Drain.UnitIncomplete`, naming the
unit, its checkpoint and the head.

ESM only: the package ships no CommonJS build (effect-qb, which `@causalog/projection-postgres/qb` builds on, ships
none). Import it from an ES module.

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).
