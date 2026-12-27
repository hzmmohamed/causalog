// Step 7, without Alchemy: the Api on a Node HTTP server over the Postgres store.
//
//   DATABASE_URL=postgres://… PORT=3000 node src/server.ts
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Config, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Api } from "@causalog/api"
import { Postgres } from "@causalog/postgres"

import { LibraryApi } from "./api.ts"
import { Database, tableName } from "./database.ts"
import { library } from "./events.ts"

/** The store: the layout is `migrate.ts`'s, so the server only checks it (`layout: "check"`). */
export const Store = Postgres.layer(library, { tableName, layout: "check" }).pipe(Layer.provide(Database))

/** The Api's three surfaces (HTTP with `/openapi.json`, RPC at `/rpc`, MCP at `/mcp`) over the store, on whatever `HttpServer` the layer is given. */
export const App = HttpRouter.serve(Api.layer(LibraryApi)).pipe(Layer.provide(Store))

/** A Node HTTP server on `PORT` (default 3000). */
export const NodeServer = Layer.unwrap(
	Effect.map(Config.Port("PORT").pipe(Config.withDefault(3000)), (port) =>
		NodeHttpServer.layer(() => createServer(), { port })
	)
)

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	NodeRuntime.runMain(Layer.launch(App.pipe(Layer.provide(NodeServer))))
}
