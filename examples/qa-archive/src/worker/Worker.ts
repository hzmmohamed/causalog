/**
 * The archive's Worker: the read-only site's pages, and the Api's query endpoints, on one `fetch`, over the
 * Postgres store through Hyperdrive.
 *
 *   GET /, /q/:id, /tags, /tags/:tag, /users/:id, /built     the site (src/site/Router.ts)
 *   POST /queries/{name}, GET /openapi.json                   the Api: queries only, no commands
 *
 * The stage (`QA_STAGE`, 1 by default) and the source site (`QA_SITE`) are read when the stack deploys and bound to
 * the Worker. One fold cache per isolate keeps the pages' folds between requests.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"
import { Queries } from "causalog"
import { Config, Effect, Layer, Option, Scope } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { apiAt, registryAt } from "../model.ts"
import { TABLE } from "../run/Stores.ts"
import { route } from "../site/Router.ts"
import { QaDb } from "./Db.ts"

/** The development site's host: the one the README imports. */
export const DEFAULT_SITE = "coffee.stackexchange.com"

export default class Site extends Cloudflare.Worker<Site>()(
	"Site",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		const stage = yield* Config.Int("QA_STAGE").pipe(Config.withDefault(1))
		const site = yield* Config.String("QA_SITE").pipe(Config.withDefault(DEFAULT_SITE))
		const store = yield* CausalogCloudflare.layerPostgres(registryAt(stage), yield* QaDb, { tableName: TABLE })
		const api = yield* CausalogCloudflare.serve(apiAt(stage), { store, rpc: false, mcp: false })
		// Built on the first request and kept: workerd never closes an isolate's scope.
		const cache = yield* Effect.cached(Effect.flatMap(Scope.make(), (scope) => Layer.buildWithScope(Queries.FoldCache.layerMemory(), scope)))
		const fetch = Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const page = yield* route(request, { stage, site }).pipe(
				Effect.provideContext(yield* cache),
				Effect.provide(store),
				// The store couldn't be built for this request (unreachable, or its schema not applied yet).
				Effect.catchCause((cause) =>
					Effect.as(
						Effect.logError("the store could not be built", cause),
						Option.some(HttpServerResponse.text("The archive's store is unavailable.", { status: 503 }))
					)
				)
			)
			return Option.isSome(page) ? page.value : yield* api.fetch
		})
		return { fetch }
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
