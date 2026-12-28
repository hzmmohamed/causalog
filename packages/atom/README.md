# @causalog/atom

Query and command atoms of [causalog](../causalog#readme), built on `effect/reactivity` (`Atom`,
`AtomRegistry`, `AsyncResult`). A UI binds to a query's live answer and runs commands through atoms; framework
bindings (React, Vue) are the application's.

```sh
npm install causalog @causalog/atom effect
```

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

```ts
import { Atom } from "effect/reactivity"
import { Memory } from "causalog/memory"
import { Atoms } from "@causalog/atom"

// In process, over the store a runtime provides (a device or browser store)
const atoms = Atoms.local(Atom.runtime(storeAndActorLayer))
const loans = atoms.query(OpenLoans, { book })   // the same atom for equal parameters
const loan = atoms.command(LoanBook)

// Or through a client of an Api (`Api.clientHttp`, or `Api.clientInProcess` with a runtime)
const remoteLoans = Atoms.client(LibraryApi, client).query(OpenLoans, { book })

registry.set(loan, { book, member })   // runs the command; its value is an AsyncResult of its success
registry.get(loans)                    // AsyncResult of { value, position, pendingLocal, provisional }
```

- **`Atoms.local(runtime)`** holds the atoms of the in-process engine over the store `runtime` provides;
  **`Atoms.client(api, client, { runtime? })`** those of a client of `api` (the runtime is required when the
  client's calls need services, as `Api.clientInProcess`'s do). A query or command the `Api` does not expose, or
  the client does not hold, is a type error. `Atoms.local`'s methods check the runtime's services through their
  `this` type, so call them on the object (`atoms.query(…)`, `atoms.command(…)`): a method taken off it
  (`const { query } = atoms`) is a type error.
- **`.query(query, params)`** watches the query: locally with the in-process engine (`Queries.watch`), through a
  client by its `<name>.watch`. It is the same atom for the same query and equal parameters. Its value is an
  `AsyncResult` of the answer, its `position`, `pendingLocal` (events authored on this store that the hub has
  not acknowledged, from the store's `SyncStatus`; 0 without sync ports and through a client) and
  `provisional` (`pendingLocal > 0`).
- **`.command(command)`** is a function atom: writing the input runs the command (`Commands.run` in the
  runtime, which provides the store, the `Actor` and the command's services; or the client's procedure). Its
  success carries the commit token (`position`). After it succeeds, every query atom of the same source (the
  runtime, or the client) in the same registry watches again with `{ after: token }`, so its next answer
  includes the command's events.

The entry point is the package's `Atoms`, not `Query.atom` as `docs/architecture/queries.md` §9 sketches it:
that would put a UI dependency on the core's `Query`.

**Stability:** `effect/reactivity` is marked unstable in Effect 4. This package is pinned to the workspace's
`effect` (4.2.1) and its peer range follows it; an `effect` minor may change these atoms. Peers: `causalog`
and `effect` at `^4.2.1`. The entry's API is in `api/causalog-atom.api.md`.

MIT — see [LICENSE](./LICENSE).
