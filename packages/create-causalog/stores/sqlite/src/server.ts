// The Api on a Node HTTP server over the SQLite store (`--template sqlite`): one machine, one database file, no
// database server. The guide's step 7 (https://hzmmohamed.github.io/causalog/guide/deploying) serves the same Api on
// Postgres.
//
//   DATABASE_FILE=library.db PORT=3000 node src/server.ts
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Config, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Http } from "@causalog/api"
import { Sqlite } from "@causalog/sqlite"

import { LibraryApi } from "./api.ts"
import { Database, tableName } from "./database.ts"
import { library } from "./events.ts"

/**
 * The store: the server applies the schema to the file when it starts, and refuses a file whose layout a newer
 * build wrote. There is no separate migrate step: the only process that opens the file is this one.
 */
export const Store = Sqlite.layer(library, { tableName }).pipe(Layer.provide(Database))

/** The Api's HTTP endpoints over the store, on whatever `HttpServer` the layer is given. */
export const App = HttpRouter.serve(Http.layer(LibraryApi)).pipe(Layer.provide(Store))

/** A Node HTTP server on `PORT` (default 3000). */
export const NodeServer = Layer.unwrap(
	Effect.map(Config.Port("PORT").pipe(Config.withDefault(3000)), (port) =>
		NodeHttpServer.layer(() => createServer(), { port })
	)
)

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	NodeRuntime.runMain(Layer.launch(App.pipe(Layer.provide(NodeServer))))
}
