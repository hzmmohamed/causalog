// Step 6 of the guide (docs-site/guide/serve.md): the model's Api, served over the memory store.
import { Api, Http } from "graph-eventstore-api"
import { Memory } from "graph-eventstore/memory"

import { commands } from "./commands.ts"
import { library } from "./events.ts"
import { Library } from "./model.ts"
import { queries } from "./queries.ts"

/** What a client may reach, by value: nothing the model holds is exposed unless it is listed here. */
export const LibraryApi = Api.make(Library, { expose: { commands, queries } })

/**
 * One web `fetch` serving `POST /commands/{name}`, `POST /queries/{name}` and `GET /openapi.json`, over a
 * memory store. Any host that takes a fetch handler serves it.
 */
export const memoryHandler = () => Http.toWebHandler(LibraryApi, Memory.layer(library))
