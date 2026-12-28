/**
 * What an `Api` keeps to itself: each procedure's handler by name, each
 * command's planner and plan runner, each query's watch handler, and the RPC
 * group's handlers as a layer. They sit under a symbol the package does not
 * export, so `Object.keys` of an `Api` does not list them and a user reaches
 * them through `Api.layerHandlers`, `Api.clientInProcess` and the surfaces.
 *
 * @module
 */
import type { Layer } from "effect"
import type { RpcGroup } from "effect/rpc"

import type { Handler, Request, StreamHandler } from "./Middleware.js"

/** The key an `Api` keeps its handlers under. */
export const internal: unique symbol = Symbol.for("@causalog/api/Api/internal")

/**
 * An `Api`'s handlers: `handlers` serves `procedures` and `watchers` as the
 * RPC group's handlers (`H`), needing `R`.
 */
export interface Internal<H = any, R = any> {
	readonly handlers: Layer.Layer<H, never, R>
	readonly procedures: { readonly [name: string]: Handler }
	readonly planners: { readonly [name: string]: Handler }
	readonly planRunners: { readonly [name: string]: Handler }
	readonly watchers: { readonly [name: string]: StreamHandler }
}

/** What holds an `Api`'s handlers: an `Api`. */
export interface HasInternal {
	readonly [internal]: Internal
}

/** The handlers `api` keeps. */
export const internalOf = (api: HasInternal): Internal => api[internal]

/**
 * The handlers of `group` from `procedures` and `watchers`, with the
 * planners and plan runners kept beside them.
 */
export const makeInternal = (
	group: RpcGroup.RpcGroup<any>,
	handlers: Omit<Internal, "handlers">
): Internal => ({
	...handlers,
	handlers: group.toLayer(
		Object.fromEntries(
			Object.entries({ ...handlers.procedures, ...handlers.watchers }).map(([name, handler]) => [
				name,
				(payload: unknown, options: { readonly headers: Request["headers"] }) =>
					handler(payload, { procedure: name, headers: options.headers, payload }),
			])
		) as never
	),
})
