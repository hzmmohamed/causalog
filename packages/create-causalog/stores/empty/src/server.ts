// The Api on a Node HTTP server over the memory store: nothing is kept when the process stops. A store that keeps
// the events is the guide's step 7: https://hzmmohamed.github.io/causalog/guide/deploying
//
//   PORT=3000 node src/server.ts
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Config, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Api } from "@causalog/api"
import { Memory } from "causalog/memory"

import { AppApi } from "./api.ts"
import { events } from "./events.ts"

/** The Api's three surfaces (HTTP with `/openapi.json`, RPC at `/rpc`, MCP at `/mcp`) over the memory store, on whatever `HttpServer` the layer is given. */
export const App = HttpRouter.serve(Api.layer(AppApi)).pipe(Layer.provide(Memory.layer(events)))

/** A Node HTTP server on `PORT` (default 3000). */
export const NodeServer = Layer.unwrap(
	Effect.map(Config.Port("PORT").pipe(Config.withDefault(3000)), (port) =>
		NodeHttpServer.layer(() => createServer(), { port })
	)
)

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	NodeRuntime.runMain(Layer.launch(App.pipe(Layer.provide(NodeServer))))
}
