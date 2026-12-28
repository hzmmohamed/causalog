/**
 * The company's Worker: `CompanyApi` served by `CausalogCloudflare.serve` on one `fetch` (L13), over the Postgres
 * store's Layer through Hyperdrive (L05a).
 *
 *   POST /commands/{name}, POST /queries/{name}   the HTTP endpoints; GET /openapi.json their document
 *   POST /rpc                                     the RPC group (what `Api.clientHttp` calls)
 *   POST /mcp                                     the MCP tools
 *
 * The courier who runs `ScanPackage` comes from the request's `x-courier` header (the `Api`'s request context);
 * a command's response carries its commit token in the `causalog-commit-token` header.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Context, Effect } from "effect"
import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"
import { Api as CausalogApi } from "@causalog/api"
import { CompanyApi, company, Courier, courier, tableName } from "./Company.ts"
import { CompanyDb } from "./Db.ts"

import type { Actor } from "causalog"

/** The request context: the courier, by the header a client sends (the `Authentication` port is PR136). */
const courierFromHeader: CausalogApi.RequestContext<Actor.Actor> = ({ headers }) =>
	Effect.succeed(Context.make(Courier, courier(headers["x-courier"])))

/** `CompanyApi` with its request context: what the Worker serves. */
const ServedApi = CausalogApi.withRequestContext(CompanyApi, courierFromHeader)

export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		// Construction: bind the database and build the router; the store itself is built per request.
		const store = yield* CausalogCloudflare.layerPostgres(company, yield* CompanyDb, { tableName })
		const api = yield* CausalogCloudflare.serve(ServedApi, { store })
		return { fetch: api.fetch }
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
