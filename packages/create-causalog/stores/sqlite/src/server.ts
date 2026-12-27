// The Api on a Node HTTP server over the SQLite store (`--template sqlite`): one machine, one database file, no
// database server. The guide's step 7 (https://hzmmohamed.github.io/causalog/guide/deploying) serves the same Api on
// Postgres.
//
//   DATABASE_FILE=library.db DEPLOYED_MANIFEST=deploy/manifest.json PORT=3000 node src/server.ts
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { NodeFileSystem, NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Config, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Api } from "@causalog/api"
import { Sqlite } from "@causalog/sqlite"

import { LibraryApi } from "./api.ts"
import { Database, tableName } from "./database.ts"
import { library } from "./events.ts"
import { gate, keep } from "./gate.ts"

/**
 * The store: when the server starts, `gate.ts` checks the deploy against the manifest kept at `DEPLOYED_MANIFEST`
 * before anything opens the file; then the store applies the schema to the file, refusing a file whose layout a
 * newer build wrote, and this build's manifest is kept. There is no separate migrate step: the only process that
 * opens the file is this one.
 */
export const Store = Layer.unwrap(
	Effect.map(gate, (manifest) =>
		Layer.effectDiscard(keep(manifest)).pipe(Layer.provideMerge(Sqlite.layer(library, { tableName })), Layer.provide(Database))
	)
).pipe(Layer.provide(NodeFileSystem.layer))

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
