# @causalog/api

The exposed surface of a [causalog](../causalog#readme) model, in one `Api` namespace: its exposed commands and
queries served as plain HTTP with an OpenAPI document, as an Effect RPC group and as MCP tools, on one HTTP app, and
typed clients over HTTP or in process.

```sh
npm install causalog @causalog/api effect
```

```ts example
import { Schema as S } from "effect"
import { Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"

const library = Registry.define({
	Catalog: { BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] } },
})
const BookAdded = Model.kit(library).Command.record("BookAdded", { offline: true })
const Library = Model.make("Library", { events: library, commands: [BookAdded], queries: [], rules: [] })

/** What a client may reach, by value: nothing the model holds is exposed unless it is listed. */
export const LibraryApi = Api.make(Library, { expose: { commands: [BookAdded], queries: [] } })

/** One web `fetch`: `POST /commands/BookAdded`, `GET /openapi.json`, RPC at `/rpc` and MCP at `/mcp`, over a memory store. */
export const handler = Api.toWebHandler(LibraryApi, Memory.layer(library))
```

`Api.toWebHandler` serves all three surfaces; on an Effect `HttpRouter`, `Api.layerHttp` mounts HTTP with its
OpenAPI document, `Api.layerRpc` the RPC group that `Api.clientHttp(api, { baseUrl })` calls, `Api.layerMcp` the MCP
tools, and `Api.layer` all three. `Api.withRequestContext(api, context)` builds the services the commands read (the
`Actor`) per request, `Api.tap(api, { command })` runs a host's hook after each command's success on every surface,
and `Api.layerHandlers(api)` is the RPC group's handlers as a layer, for a host that serves the group itself.
`Api.InputOf<typeof Command>`, `Api.SuccessOf<…>` and `Api.FailureOf<…>` name what a client sends a command and what
it answers, by the command's definition. The guide's
[serve page](https://hzmmohamed.github.io/causalog/guide/serve) covers all three, and the `causalog` command
line ([`@causalog/api/cli`](https://hzmmohamed.github.io/causalog/guide/cli)), which also deploys a model to
Postgres without Alchemy: `causalog migrate`, `causalog backfill` and `causalog manifest`.

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

The entry's API is listed in `api/causalog-api.api.md`. Peers: `causalog` and `effect`
(`^4.2.1`). Optional peers, each imported only by the commands that use it: `@causalog/testing` (`inspect
--verify`), and `@causalog/postgres`, `@effect/sql-pg`, `@causalog/projection-postgres` and
`@causalog/projection-hosting` (the deploy commands).

MIT — see [LICENSE](./LICENSE).
