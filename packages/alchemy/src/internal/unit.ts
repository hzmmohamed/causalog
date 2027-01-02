/**
 * One causalog unit on one Durable Object: the class `CausalogCloudflare.unit` declares, and the Worker's side that
 * forwards each request to its one object. The `Api` runs in the object, beside the unit's store, so a command's
 * reads are local; the Worker only forwards.
 */
import { Cause, Context, Effect, Option, Predicate, Scope, Semaphore } from "effect"
import { HttpBody, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Layer } from "effect"
import { httpStatusOf } from "@causalog/api"
import { Subscriptions, UnitStore } from "@causalog/do"
import { Authentication } from "causalog"
import { declareHostClass, DurableObjectState, placeObjects } from "./alchemy.js"

import type { HttpServerError } from "effect/http"
import type { DurableObjectStorage } from "@causalog/do"
import type { SyncHub } from "@causalog/do/sync"
import type { FilterExpr, Store } from "causalog/store"
import type { Registry } from "causalog"

/**
 * The answer to a request whose store could not be built or reached, by its cause: a storage that cannot be
 * reached, or is busy, answers its tag (503, retryable) with no detail of the store's; anything else (a statement
 * the store rejected, a schema not applied yet, a newer layout, a defect) answers 500 with no body.
 */
export const storeBuildResponse = (cause: Cause.Cause<unknown>): HttpServerResponse.HttpServerResponse => {
	const failure = Cause.squash(cause)
	const tag = Predicate.hasProperty(failure, "_tag") ? failure._tag : undefined
	return tag === "StorageUnreachable" || tag === "StorageBusy" ? storageAnswer(tag) : HttpServerResponse.empty({ status: 500 })
}

const storageAnswer = (tag: "StorageUnreachable" | "StorageBusy") =>
	HttpServerResponse.jsonUnsafe(
		{ _tag: tag, message: tag === "StorageBusy" ? "The store is busy." : "The store is unreachable." },
		{ status: httpStatusOf({ _tag: tag }) }
	)

/** The Worker's fetch, as `serve` gives it. */
export type WorkerFetch<R = never> = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	HttpServerError.HttpServerError,
	HttpServerRequest.HttpServerRequest | Scope.Scope | R
>

/** What the declared class needs of the Worker that declares it. */
export type Worker = Effect.Services<ReturnType<typeof declareHostClass>>

/** Where Cloudflare keeps the unit's object, as `placeObjects` takes it. */
export type Placement = Parameters<typeof placeObjects>[1]

/** What {@link declare} takes. */
export interface UnitConfig {
	readonly registry: Registry.Any
	readonly model: string
	readonly epoch: number | undefined
	readonly placement: Placement
	/** The `Api`'s surfaces (`serve`'s fetch), run in the object on the unit's store. */
	readonly api: WorkerFetch<Store.Hub | Authentication.Service>
	/** The Authentication service the construction phase was given: the one service forwarded into the object. */
	readonly authentication: Option.Option<Authentication.Provider>
	readonly sync: { readonly path: string; readonly hub: SyncHub.SyncHub } | undefined
	readonly sockets:
		| { readonly path: string; readonly filter: (request: Request) => Effect.Effect<FilterExpr<any> | Response> }
		| undefined
}

/** The object's end of a hibernatable socket, as workerd hands it to the object. */
interface NativeSocket {
	send(message: string): void
	close(code?: number, reason?: string): void
	serializeAttachment(value: unknown): void
	deserializeAttachment(): unknown
}

/** A native socket as `Subscriptions` takes it. */
const objectSocket = (ws: NativeSocket): Subscriptions.ObjectSocket => ({
	send: (message) => Effect.sync(() => ws.send(message)),
	close: (code, reason) => Effect.sync(() => ws.close(code, reason)),
	serializeAttachment: (value) => ws.serializeAttachment(value),
	deserializeAttachment: <T>() => ws.deserializeAttachment() as T | null,
})

/** The object's sockets: an upgrade is workerd's `WebSocketPair`, accepted hibernatable on the object's state. */
const socketsOf = (raw: {
	acceptWebSocket(ws: unknown): void
	getWebSockets(): ReadonlyArray<unknown>
}): Subscriptions.Sockets => ({
	accept: () =>
		Effect.sync(() => {
			const Pair = (globalThis as unknown as { WebSocketPair: new () => Record<0 | 1, unknown> }).WebSocketPair
			const pair = new Pair()
			const client = pair[0]
			const server = pair[1] as NativeSocket
			raw.acceptWebSocket(server)
			const response = new Response(null, { status: 101, webSocket: client } as ResponseInit)
			return [response, objectSocket(server)] as const
		}),
	all: () => Effect.sync(() => raw.getWebSockets().map((ws) => objectSocket(ws as NativeSocket))),
})

/** Whether `path` is `mount` or below it. */
const under = (path: string, mount: string) => path === mount || path.startsWith(mount.endsWith("/") ? mount : `${mount}/`)

/** A web `Response` as the object's answer; a 101 keeps its socket as a raw body, as Alchemy's upgrade does. */
const answerOf = (response: Response): HttpServerResponse.HttpServerResponse =>
	response.status === 101
		? HttpServerResponse.setBody(HttpServerResponse.empty({ status: 101 }), HttpBody.raw(response))
		: HttpServerResponse.fromWeb(response)

/**
 * The object of the unit, per wake: its store, opened on the first request and kept while the object is awake (a
 * store that failed to open is opened again at the next request), and the sockets' bridge on it.
 */
const instance = (config: UnitConfig) =>
	Effect.gen(function* () {
		const state = yield* DurableObjectState
		const scope = yield* Scope.Scope
		// The native storage: Alchemy's `state.storage` is its Effect view.
		const storage = state.raw.storage as unknown as DurableObjectStorage
		const store = UnitStore.layer(config.registry, {
			storage,
			...(config.epoch === undefined ? {} : { epoch: config.epoch }),
		})
		const authentication = Option.match(config.authentication, {
			onNone: () => Context.empty(),
			onSome: (provider) => Context.make(Authentication.Service, provider),
		}) as Context.Context<Authentication.Service>

		interface Opened {
			readonly services: Context.Context<Store.Hub | Authentication.Service>
			readonly bridge: Subscriptions.Bridge | undefined
		}
		let opened: Opened | undefined
		const lock = yield* Semaphore.make(1)
		const open: Effect.Effect<Opened, unknown> = lock.withPermits(1)(
			Effect.suspend(() => {
				if (opened !== undefined) return Effect.succeed(opened)
				return Effect.gen(function* () {
					const child = yield* Scope.fork(scope)
					const built = yield* Effect.exit(Layer.buildWithScope(store, child))
					if (built._tag === "Failure") {
						yield* Scope.close(child, built)
						return yield* Effect.failCause(built.cause)
					}
					const services = Context.merge(built.value, authentication)
					const bridge =
						config.sockets === undefined
							? undefined
							: yield* Subscriptions.make(config.registry, {
									sockets: socketsOf(state.raw as never),
									filter: config.sockets.filter,
								}).pipe(Effect.provideContext(Context.add(built.value, Scope.Scope, child)))
					opened = { services, bridge }
					return opened
				})
			})
		)

		const fetch = Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const unit = yield* Effect.exit(open)
			if (unit._tag === "Failure") {
				yield* Effect.logError("@causalog/alchemy: the unit's store could not be opened", unit.cause)
				return storeBuildResponse(unit.cause)
			}
			const { services, bridge } = unit.value
			const path = Option.match(HttpServerRequest.toURL(request), {
				onNone: () => request.url,
				onSome: (url) => url.pathname,
			})
			if (config.sync !== undefined && under(path, config.sync.path)) {
				const web = yield* Effect.orDie(HttpServerRequest.toWeb(request))
				return answerOf(yield* config.sync.hub.fetch(web).pipe(Effect.provideContext(services)))
			}
			if (config.sockets !== undefined && bridge !== undefined && path === config.sockets.path) {
				const web = yield* Effect.orDie(HttpServerRequest.toWeb(request))
				return answerOf(yield* bridge.fetch(web))
			}
			return yield* config.api.pipe(Effect.provideContext(Context.merge(yield* Effect.context<never>(), services)))
		})

		/** A socket's event, handed to the bridge; a store that cannot be opened is logged. */
		const onSocket = (handle: (bridge: Subscriptions.Bridge) => Effect.Effect<void>) =>
			Effect.flatMap(open, ({ bridge }) => (bridge === undefined ? Effect.void : handle(bridge))).pipe(
				Effect.catchCause((cause) => Effect.logError("@causalog/alchemy: the unit's store could not be opened", cause))
			)

		return {
			fetch,
			webSocketMessage: (ws: Subscriptions.ObjectSocket, message: string | ArrayBuffer) =>
				onSocket((bridge) => bridge.message(ws, message)),
			webSocketClose: (ws: Subscriptions.ObjectSocket) => onSocket((bridge) => bridge.close(ws)),
			webSocketError: (ws: Subscriptions.ObjectSocket) => onSocket((bridge) => bridge.close(ws)),
		}
	})

/** Whether a stub's failure says the object is overloaded: any error on its chain marked so by workerd. */
const overloaded = (error: unknown, depth = 0): boolean => {
	if (depth > 8 || !Predicate.isObject(error)) return false
	if ((error as { readonly overloaded?: unknown }).overloaded === true) return true
	return (
		overloaded((error as { readonly cause?: unknown }).cause, depth + 1) ||
		overloaded((error as { readonly reason?: unknown }).reason, depth + 1)
	)
}

/**
 * Declares the unit's class on the Worker, `<Model>Unit`, and gives the Worker's `fetch`: each request forwarded,
 * once, to the one object named after the model, in the placement. An object that could not answer (overloaded,
 * unreachable, reset midway) answers 503, `StorageBusy` or `StorageUnreachable`, and the client decides whether to
 * send it again.
 */
export const declare = (config: UnitConfig): Effect.Effect<{ readonly fetch: WorkerFetch }, never, Worker> =>
	Effect.gen(function* () {
		const namespace = yield* declareHostClass(`${config.model}Unit`, {}, Effect.succeed(instance(config) as never))
		const objects = placeObjects(namespace, config.placement)
		const fetch = Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const answered = yield* Effect.exit(objects.getByName(config.model).fetch(request))
			if (answered._tag === "Success") return answered.value
			if (Cause.hasInterruptsOnly(answered.cause)) return yield* Effect.failCause(answered.cause as Cause.Cause<never>)
			yield* Effect.logError("@causalog/alchemy: the unit's object could not answer", answered.cause)
			return storageAnswer(overloaded(Cause.squash(answered.cause)) ? "StorageBusy" : "StorageUnreachable")
		})
		return { fetch }
	})
