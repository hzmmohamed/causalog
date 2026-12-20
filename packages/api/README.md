# @causalog/api

The exposed surface of a [causalog](../causalog#readme) model: an RPC group of its exposed
commands and queries, served as one HTTP app (with its OpenAPI document and MCP tools), and typed clients over
HTTP or in process.

```sh
npm install causalog @causalog/api effect
```

```ts example
import { Schema as S } from "effect"
import { Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { Api, Http } from "@causalog/api"

const library = Registry.define({
	Catalog: { BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] } },
})
const BookAdded = Model.kit(library).Command.record("BookAdded", { offline: true })
const Library = Model.make("Library", { events: library, commands: [BookAdded], queries: [], rules: [] })

/** What a client may reach, by value: nothing the model holds is exposed unless it is listed. */
export const LibraryApi = Api.make(Library, { expose: { commands: [BookAdded], queries: [] } })

/** One web `fetch`: `POST /commands/BookAdded` and `GET /openapi.json`, over a memory store. */
export const handler = Http.toWebHandler(LibraryApi, Memory.layer(library))
```

`Http.toWebHandler` serves HTTP with its OpenAPI document; `Api.toWebHandler` the RPC group, which
`Api.clientHttp(api, { baseUrl })` calls; `Ai.toMcp` the MCP tools. The guide's
[serve page](https://hzmmohamed.github.io/causalog/guide/serve) covers all three, and the `causalog` command
line ([`@causalog/api/cli`](https://hzmmohamed.github.io/causalog/guide/cli)).

Coding agents: read `node_modules/causalog/AGENTS.md` first (the rules of the API, a complete model, the
mistakes it prevents).

The entry's API is listed in `api/causalog-api.api.md`. Peers: `causalog` and `effect`
(`^4.2.1`).

MIT — see [LICENSE](./LICENSE).
