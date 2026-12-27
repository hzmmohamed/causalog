// Step 6 of the guide (docs-site/guide/serve.md): the model's Api, served over the memory store.
import { Api } from "@causalog/api"
import { Memory } from "causalog/memory"

import { commands } from "./commands.ts"
import { library } from "./events.ts"
import { Library } from "./model.ts"
import { queries } from "./queries.ts"

/** What a client may reach, by value: nothing the model holds is exposed unless it is listed here. */
export const LibraryApi = Api.make(Library, { expose: { commands, queries } })

/**
 * One web `fetch` serving the Api's three surfaces over a memory store: HTTP (`POST /commands/{name}`,
 * `POST /queries/{name}`, `GET /openapi.json`), RPC at `/rpc` and MCP at `/mcp`. Any host that takes a fetch
 * handler serves it.
 */
export const memoryHandler = () => Api.toWebHandler(LibraryApi, Memory.layer(library))
