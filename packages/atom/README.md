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
import { CommandAtom, QueryAtom } from "@causalog/atom"

// In process, over the store a runtime provides (a device or browser store)
const runtime = Atom.runtime(storeAndActorLayer)
const loans = QueryAtom.make(OpenLoans, { book }, { source: "local", runtime })
const loan = CommandAtom.make(LoanBook, { source: "local", runtime })

// Or through an Api client (`Api.clientHttp`, or `Api.clientInProcess` with a runtime)
const remoteLoans = QueryAtom.make(OpenLoans, { book }, { source: client })

registry.set(loan, { book, member })   // runs the command; its value is an AsyncResult of its success
registry.get(loans)                    // AsyncResult of { value, frontier, pendingLocal, lastSyncedAt, provisional }
```

- **`QueryAtom.make(query, params, { source, runtime? })`** watches the query: with `source: "local"`, with the
  in-process engine (`Queries.watch`) over the store `runtime` provides; with a client, through its
  `<name>.watch`. Its value is an `AsyncResult` of the answer, its `frontier`, `pendingLocal` (events authored
  on this store that the hub has not acknowledged, from the store's `SyncStatus`; 0 without sync ports and
  through a client), `lastSyncedAt` (none until the sync device records it) and `provisional`
  (`pendingLocal > 0`). Each call builds a new atom: keep it, or build it with `Atom.family`.
- **`CommandAtom.make(command, { source, runtime? })`** is a function atom: writing the input runs the command
  (`Commands.run` in the runtime, which provides the store, the `Actor` and the command's services; or the
  client's procedure). Its success carries the commit token (`position`). After it succeeds, every query atom
  of the same source in the same registry watches again with `{ after: token }`, so its next answer includes
  the command's events.

The entry point is the package's `QueryAtom.make`, not `Query.atom` as `docs/architecture/queries.md` §9
sketches it: that would put a UI dependency on the core's `Query`.

**Stability:** `effect/reactivity` is marked unstable in Effect 4. This package is pinned to the workspace's
`effect` (4.2.1) and its peer range follows it; an `effect` minor may change these atoms. Peers: `causalog`
and `effect` at `^4.2.1`. The entry's API is in `api/causalog-atom.api.md`.

MIT — see [LICENSE](./LICENSE).
