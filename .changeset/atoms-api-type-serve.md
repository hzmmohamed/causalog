---
"@causalog/atom": minor
"@causalog/api": minor
"@causalog/alchemy": minor
"create-causalog": minor
---

The atoms of one source, an `Api` that keeps its handlers to itself, a hook for hosts, and `serve` taking the `Api`'s
own request context (AT-1, AT-2, AT-4, AP-7, AL-7).

- **`@causalog/atom`: `Atoms.local` and `Atoms.client` (AT-1).** `Atoms.local(runtime)` holds the atoms of the
  in-process engine over the store a runtime provides, and `Atoms.client(api, client, { runtime? })` those of a client
  of an `Api` (the runtime is required when the client's calls need services, as `Api.clientInProcess`'s do). Each has
  `.query(query, params)` and `.command(command)`; there is no `source` option. A query or command the `Api` does not
  expose, or the client does not hold, is a type error. The commit token is kept per runtime and per client: two
  `Atoms` objects over one runtime, or over one client, share it, and a local command does not make a client's atoms
  read after it.
- **Query atoms are families (AT-2).** `.query` gives the same atom for the same query and equal parameters, from one
  `Atoms` object; there is no need to keep it or wrap it in `Atom.family`.
- **`lastSyncedAt` is gone (AT-4)** from a query atom's value, which is `{ value, position, pendingLocal, provisional }`:
  no store records a sync time yet. Sync's own `lastSyncedAt` wire field does not change.
- **`@causalog/api`: the `Api` keeps its handlers to itself (AP-7).** `handlers`, `procedures`, `planners`,
  `planRunners` and `watchers` are no longer fields of an `Api` (nor of `Api.Any`): `Object.keys` of an `Api` is
  `_tag`, `model`, `debug`, `exposed` and `group`, and a spread of an `Api` still carries its handlers. The RPC group's
  handlers as a layer are `Api.layerHandlers(api)` (new); `Api.clientInProcess(api)` calls them by name, as before.
- **`Api.tap(api, { command })` (new)** is an `Api` of the same type whose commands run `command(name, success)` after
  each success, with its commit token (`success.position`), on RPC, HTTP and MCP (a confirmed proposal included) and
  in process. A refusal, a failure, a proposal made and a query's answer run nothing. A tap is an observer: a hook
  that fails or dies is logged with the command's name, and the command still answers the success it committed. A
  tap of a tapped `Api` runs both hooks, the earlier first.
- **`@causalog/alchemy`: `serve(api, { store, http, rpc, mcp })` (AL-7).** The `context` option, the
  `WorkerRequestContext` type and the `WorkerRequest` type go: give `serve` an `Api` that carries its request context
  (`Api.withRequestContext(api, context)`, `Api.withAuthentication(api)`). A context that needs the Worker request
  reads `HttpServerRequest`, which every surface provides. `ServeOptions` has the type parameters `<S, SE, SR>` (the
  store's Layer) and `ServeServices<A>` takes the `Api` alone.
- **Fixed: a query's watch over `serve`'s RPC (#531).** `serve` rebuilt the RPC group's handlers from the commands and
  queries alone, so `<query>.watch` over `/rpc` died with `entry.handler is not a function`. It now records the commit
  token with `Api.tap`, and the watch streams.

The wire does not change: the same RPC tags, HTTP paths, MCP tools and fields.

**Migration:**

| Before | After |
|---|---|
| `QueryAtom.make(query, params, { source: "local", runtime })` | `Atoms.local(runtime).query(query, params)` |
| `CommandAtom.make(command, { source: "local", runtime })` | `Atoms.local(runtime).command(command)` |
| `QueryAtom.make(query, params, { source: client, runtime? })` | `Atoms.client(api, client, { runtime? }).query(query, params)` |
| `CommandAtom.make(command, { source: client, runtime? })` | `Atoms.client(api, client, { runtime? }).command(command)` |
| `QueryAtom.Value`, `QueryAtom.LocalError`, `QueryAtom.AnyQuery` | `Atoms.Value`, `Atoms.LocalError`, `Atoms.AnyQuery` |
| `QueryAtom.LocalOptions`, `CommandAtom.LocalOptions` (`{ source: "local", runtime }`) | gone: `Atoms.local(runtime)` takes the runtime; its type is `Atoms.Local<R, ER>` |
| `QueryAtom.ClientOptions`, `CommandAtom.ClientOptions` (`{ source: client, runtime? }`) | `Atoms.ClientOptions<C, ER>`: `Atoms.client`'s `{ runtime }`, required when the client needs services; the atoms' type is `Atoms.ClientAtoms` |
| `CommandAtom.ClientInput`, `CommandAtom.ClientSuccess` | `Atoms.ClientInput`, `Atoms.ClientSuccess` |
| `answer.lastSyncedAt` | gone (always none until now) |
| `Atom.family((params) => QueryAtom.make(query, params, …))` | `atoms.query(query, params)` |
| `api.handlers` | `Api.layerHandlers(api)` |
| `api.procedures`, `api.watchers` | `Api.clientInProcess(api)` (each procedure and `<name>.watch`) |
| `api.planners`, `api.planRunners` | `Api.layerMcp(api, { tools: { confirm } })` and `Api.confirm(api, id)` |
| `{ ...api, procedures: wrapped, handlers: rebuilt }` (a host's hook on commands) | `Api.tap(api, { command: (name, success) => … })` |
| a wrapper that read headers, refused or changed an answer, wrapped queries, or used services in its hook | no `Api.tap` form: a tap only observes a committed command. Read headers in `Api.withRequestContext`, and refuse in the command's requirements |
| headers passed per call to an in-process procedure | `Api.clientInProcess(api, { headers })` |
| `serve(api, { store, context })` | `serve(Api.withRequestContext(api, context), { store })` |
| `WorkerRequestContext<P, R>` (`({ headers, request }) => …`) | `Api.RequestContext<P, R \| HttpServerRequest>` (`({ headers }) => Effect.service(HttpServerRequest)…`) |
| `ServeOptions<P, R, S, SE, SR>`, `ServeServices<A, P, R>` | `ServeOptions<S, SE, SR>`, `ServeServices<A>` |

`create-causalog`: the template's offline test, copied from `examples/getting-started`, uses `Atoms.local`.
