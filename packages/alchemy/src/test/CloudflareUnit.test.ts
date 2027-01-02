/**
 * #233 (L09a): one unit on a Durable Object. `CausalogCloudflare.unit(api, options)` runs in a Worker's construction
 * phase: it declares the model's Durable Object class, with SQLite storage, and gives the Worker a `fetch` that
 * forwards every request to the one object named after the model, where the `Api` runs beside the unit's store. What
 * these tests ask of it:
 *
 * ```text
 * CausalogCloudflare.unit(api, options?): Effect<{ fetch }, never, Worker | what the Api needs from the host>
 *   options.epoch          the unit's epoch (UnitStore.layer's), 1 unless given
 *   options.jurisdiction   every object is reached inside it (namespace.jurisdiction)
 *   options.locationHint   every object is created with it (getByName's options)
 *   options.sync           SyncHub.make's options (@causalog/do/sync) and an optional `path` (/sync unless given):
 *                          devices sync there (Sync.http posts below it, at /sync/), with the Authentication the
 *                          construction phase was given
 *   options.sockets        Subscriptions.make's `filter` (@causalog/do) and an optional `path` (/events unless given):
 *                          live clients listen there with Subscriptions.connect
 *   fetch                  the Worker's fetch: the Api's HTTP, RPC and MCP surfaces, as serve's, run in the object
 * ```
 *
 * The declared class is `<Model>Unit` (`LibraryUnit`), declared with `declareHostClass`, which `internal/alchemy.ts`
 * pins; its objects are reached through `placeObjects`. The host here is a stand-in, as `WorkerPostgres.test.ts` stands
 * in Hyperdrive: `declareHostClass` records the class and runs it as Alchemy's Durable Object bridge does, over the
 * storage of `@causalog/do/testing` (the shim, `node:sqlite`). Each object has its own shim and its own instance: the
 * outer Effect of the class runs once, the inner once each time the object wakes, with the object's
 * `DurableObjectState`, in Alchemy's shape: `storage` is the Effect view (its `sql.exec` returns an Effect), and the
 * native state is `raw` (`raw.storage`, the storage `UnitStore.layer` takes; `acceptWebSocket`, `getWebSockets`). A request reaches
 * the object as a Durable Object stub's `fetch` does: the request crosses as a web `Request`, the answer as a web
 * `Response` (a 101 with its `webSocket` as a raw body), and a stub whose object could not answer fails with
 * `HttpServerError` (`InternalError`, the native error as its cause). A socket's messages reach the object's
 * `webSocketMessage` and `webSocketClose`, as Alchemy's bridge calls them. In C3 the runtime's `WebSocketPair` and its
 * 101 `Response` are stood in too, since Node has neither.
 *
 * Until `@causalog/alchemy` depends on `@causalog/do`, the shim, the unit store and sync are imported from their source.
 */
import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import { Cause, Context, Effect, Exit, Layer, Logger, Schema as S, Scope, Stream } from "effect"
import { FetchHttpClient, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http"
import * as HttpEffect from "effect/http/HttpEffect"
import { McpClient, McpProtocol } from "effect/ai"
import { Authentication, EventStore, Model, Registry, StorageUnreachable } from "causalog"
import { Memory } from "causalog/memory"
import { DraftEventChain } from "causalog/store"
import { Api } from "@causalog/api"

import * as CausalogCloudflare from "../Cloudflare.js"
import { RuntimeContext } from "../internal/alchemy.js"
import * as Do from "../../../do/src/index.js"
import { DurableObjectStorage } from "../../../do/src/testing.js"
import * as Device from "../../../sync/src/device.js"
import { Admission, BackupSafe, Quarantine, Receive } from "../../../sync/src/hub.js"

import type { HttpServerError as HttpServerErrorType } from "effect/http"
import type { McpSchema } from "effect/ai"
import type { FilterExpr } from "causalog/store"
import type { SyncHub } from "../../../do/src/sync.js"

// ---------------------------------------------------------------------------
// The stand-in host
// ---------------------------------------------------------------------------

/** A class `declareHostClass` was asked to declare: its name, its props and its two-stage implementation. */
interface Declared {
	readonly name: string
	readonly props: Record<string, unknown>
	readonly impl: Effect.Effect<Effect.Effect<Record<string, unknown>, unknown, any>, unknown, any>
	readonly hosting: unknown
}

/** A request the Worker sent to an object: the class, the object's name, its jurisdiction and `getByName`'s options. */
interface Reached {
	readonly className: string
	readonly name: string
	readonly jurisdiction: string | undefined
	readonly options: Record<string, unknown> | undefined
	readonly method: string
	readonly path: string | undefined
}

/** The host the mocked `declareHostClass` declares on; set by each test. */
const standIn = vi.hoisted(() => ({
	host: undefined as { declare: (...args: ReadonlyArray<unknown>) => unknown } | undefined,
	/** The real `internal/alchemy.js`, as the last import of the mock saw it. */
	alchemy: undefined as Record<string, unknown> | undefined,
}))

vi.mock("../internal/alchemy.js", async (importOriginal) => {
	const original = await importOriginal<Record<string, unknown>>()
	standIn.alchemy = original
	return {
		...original,
		declareHostClass: (...args: ReadonlyArray<unknown>) => {
			if (standIn.host === undefined) throw new Error("no stand-in host: the test declares none")
			return standIn.host.declare(...args)
		},
	}
})

/** The `DurableObjectState` service of the pinned list: the tag the declared class reads. */
const durableObjectStateTag = (): Context.Key<any, any> => {
	const tag = standIn.alchemy?.["DurableObjectState"]
	if (tag === undefined) throw new Error("internal/alchemy.js pins no DurableObjectState")
	return tag as Context.Key<any, any>
}

/** The object's end of a socket, as workerd hands it to a Durable Object (hibernatable). */
interface ServerEnd {
	send(data: string | ArrayBuffer): void
	close(code?: number, reason?: string): void
	serializeAttachment(value: unknown): void
	deserializeAttachment(): unknown
	readonly pair: SocketPair
}

/** The client's end, as a Worker holds a WebSocket. */
class ClientEnd extends EventTarget {
	readyState = 0
	constructor(private readonly pair: SocketPair) {
		super()
	}
	accept() {
		this.readyState = 1
	}
	send(data: string) {
		this.pair.fromClient(String(data))
	}
	close(code = 1000, reason = "") {
		this.pair.closeFromClient(code, reason)
	}
}

/** One socket, both ends; the object it was accepted by is set by `acceptWebSocket`. */
class SocketPair {
	open = true
	object: LiveObject | undefined
	private attachment: unknown = null
	private toObject: Promise<void> = Promise.resolve()
	readonly client = new ClientEnd(this)
	readonly server: ServerEnd = {
		send: (data) => {
			if (!this.open) return
			queueMicrotask(() => {
				if (this.open) this.client.dispatchEvent(new MessageEvent("message", { data }))
			})
		},
		close: (code = 1000, reason = "") => this.shut(code, reason),
		serializeAttachment: (value) => {
			this.attachment = structuredClone(value)
		},
		deserializeAttachment: () => (this.attachment === null ? null : structuredClone(this.attachment)),
		pair: this,
	}
	private shut(code: number, reason: string) {
		if (!this.open) return
		this.open = false
		this.client.readyState = 3
		queueMicrotask(() =>
			this.client.dispatchEvent(Object.assign(new Event("close"), { code, reason, wasClean: code !== 1006 }))
		)
	}
	fromClient(data: string) {
		if (!this.open) return
		this.toObject = this.toObject.then(() => this.object?.socketMessage(this.server, data))
	}
	closeFromClient(code: number, reason: string) {
		if (!this.open) return
		this.shut(code, reason)
		this.toObject = this.toObject.then(() => this.object?.socketClose(this.server, code, reason))
	}
}

/** Alchemy's `WebSocket` over an object's end: what `getWebSockets` answers and the socket handlers are given. */
const wrapSocket = (ws: ServerEnd) => ({
	ws,
	send: (data: string | ArrayBuffer) => Effect.sync(() => ws.send(data)),
	close: (code?: number, reason?: string) => Effect.sync(() => ws.close(code, reason)),
	serializeAttachment: (value: unknown) => ws.serializeAttachment(value),
	deserializeAttachment: () => ws.deserializeAttachment(),
	// Alchemy's schema-checked forms, over the same attachment.
	setAttachment: (schema: S.Top, value: unknown) =>
		Effect.flatMap(S.encodeUnknownEffect(schema as never)(value), (encoded) => Effect.sync(() => ws.serializeAttachment(encoded))),
	getAttachment: (schema: S.Top) =>
		Effect.flatMap(
			Effect.sync(() => ws.deserializeAttachment()),
			(encoded) =>
				encoded === null || encoded === undefined
					? Effect.fail(new Error("WebSocket attachment is missing"))
					: S.decodeUnknownEffect(schema as never)(encoded)
		),
})

/**
 * The object's storage as Alchemy's `DurableObjectState.storage` is: its Effect view, whose `sql.exec` returns an
 * Effect and which has no `transactionSync`. The native storage, the one `UnitStore.layer` takes, is `raw.storage`.
 */
const effectStorage = (native: Do.DurableObjectStorage) => {
	const notHere = (name: string) => () => Effect.die(new Error(`the stand-in's Effect storage has no ${name}`))
	return {
		get sql() {
			const sql = native.sql
			return {
				raw: sql,
				exec: (query: string, ...bindings: Array<unknown>) =>
					Effect.sync(() => (sql.exec as (q: string, ...b: Array<unknown>) => unknown)(query, ...bindings)),
				get databaseSize() {
					return sql.databaseSize
				},
			}
		},
		get: notHere("get"),
		list: notHere("list"),
		put: notHere("put"),
		delete: notHere("delete"),
		deleteAll: notHere("deleteAll"),
		transaction: notHere("transaction"),
		getAlarm: notHere("getAlarm"),
		setAlarm: notHere("setAlarm"),
		deleteAlarm: notHere("deleteAlarm"),
		sync: notHere("sync"),
	}
}

/** A Durable Object of a declared class: its storage (kept across restarts), and its instance while it is awake. */
class LiveObject {
	/** The requests that reached the object. */
	fetches = 0
	/** The times the object woke (its inner Effect ran). */
	wakes = 0
	/** The statements its storage ran, in order. */
	readonly statements: Array<string> = []
	/** Fails the storage's next statements with this error, while it is set. */
	failStatements: Error | undefined
	readonly sockets: Array<ServerEnd> = []
	private instance: { readonly record: Record<string, unknown>; readonly scope: Scope.Closeable } | undefined
	readonly storage: Do.DurableObjectStorage

	constructor(
		readonly host: StandInHost,
		readonly declared: Declared,
		readonly name: string,
		readonly shim: DurableObjectStorage.Shim
	) {
		const sql = shim.sql
		const recordingSql = new Proxy(sql, {
			get: (target, prop, receiver) => {
				if (prop === "exec")
					return (query: string, ...bindings: Array<unknown>) => {
						this.statements.push(query.replace(/\s+/g, " ").trim())
						if (this.failStatements !== undefined) throw this.failStatements
						return (target.exec as (q: string, ...b: Array<unknown>) => unknown)(query, ...bindings)
					}
				const value = Reflect.get(target, prop, receiver)
				return typeof value === "function" ? value.bind(target) : value
			},
		})
		this.storage = new Proxy(shim, {
			get(target, prop, receiver) {
				if (prop === "sql") return recordingSql
				const value = Reflect.get(target, prop, receiver)
				return typeof value === "function" ? value.bind(target) : value
			},
		}) as Do.DurableObjectStorage
	}

	/** The object's `DurableObjectState`, as Alchemy's `fromDurableObjectState` gives it. */
	private state() {
		const raw = {
			id: { name: this.name, toString: () => `${this.declared.name}:${this.name}` },
			storage: this.storage,
			waitUntil: () => {},
			blockConcurrencyWhile: <T>(run: () => Promise<T>) => run(),
			acceptWebSocket: (ws: ServerEnd) => {
				ws.pair.object = this
				this.sockets.push(ws)
			},
			getWebSockets: () => this.sockets.filter((ws) => ws.pair.open),
		}
		return {
			id: raw.id,
			storage: effectStorage(this.storage),
			raw,
			waitUntil: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.asVoid(Effect.forkDetach(effect)),
			blockConcurrencyWhile: <T, R>(callback: () => Effect.Effect<T, never, R>) => Effect.suspend(callback),
			acceptWebSocket: (ws: { readonly ws: ServerEnd } | ServerEnd) =>
				Effect.sync(() => raw.acceptWebSocket("ws" in ws && "pair" in ws.ws ? ws.ws : (ws as ServerEnd))),
			getWebSockets: () => Effect.sync(() => raw.getWebSockets().map(wrapSocket)),
		}
	}

	/** The instance, woken (the class's inner Effect run) if it is not awake. */
	private awake = Effect.gen({ self: this }, function* () {
		if (this.instance !== undefined) return this.instance.record
		const tag = durableObjectStateTag()
		const state = this.state()
		const inner = yield* this.host.outerOf(this.declared, state)
		const scope = yield* Scope.make()
		const record = yield* inner.pipe(
			Effect.provideService(tag, state),
			Effect.provide(RuntimeContext.phantom),
			Scope.provide(scope)
		) as Effect.Effect<Record<string, unknown>, unknown>
		this.wakes++
		this.instance = { record, scope }
		return record
	})

	/** The object is evicted: its instance is dropped; its storage and its sockets stay. */
	restart = Effect.gen({ self: this }, function* () {
		const instance = this.instance
		this.instance = undefined
		if (instance !== undefined) yield* Scope.close(instance.scope, Exit.void)
	})

	/**
	 * A request, as it reaches the object's `fetch`: a web Request in, a web Response out. The instance's `fetch` runs
	 * as Alchemy's bridge runs it (as `HttpEffect.toWebHandler` does: a failure is answered by its status), and a 101
	 * whose body is a raw `Response` is that response.
	 */
	fetch(request: Request): Effect.Effect<Response, unknown> {
		return Effect.gen({ self: this }, function* () {
			this.fetches++
			const record = yield* this.awake
			const handler = record["fetch"] as Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, any> | undefined
			if (handler === undefined) return new Response("the object has no fetch", { status: 500 })
			let upgraded: Response | undefined
			const handled = handler.pipe(
				Effect.map((response) => {
					const body = response.body
					if (response.status === 101 && body._tag === "Raw") {
						upgraded = body.body as Response
						return HttpServerResponse.empty({ status: 200 })
					}
					return response
				}),
				Effect.provide(this.host.logger)
			)
			const web = yield* Effect.promise(() => HttpEffect.toWebHandler(handled as never)(request))
			if (upgraded !== undefined) return upgraded
			// The answer crosses whole: what the object sent is read before the stub returns.
			const bytes = yield* Effect.promise(() => web.arrayBuffer())
			return new Response(web.status === 204 || web.status === 304 ? null : bytes, {
				status: web.status,
				statusText: web.statusText,
				headers: web.headers,
			})
		}).pipe(Effect.provide(this.host.logger))
	}

	/** A method of the instance called over RPC: the stub's other members. */
	call(method: string, args: ReadonlyArray<unknown>): Effect.Effect<unknown, unknown> {
		return Effect.gen({ self: this }, function* () {
			this.fetches++
			const record = yield* this.awake
			const member = record[method]
			if (typeof member !== "function") return yield* Effect.die(new Error(`the object has no method ${method}`))
			const result = (member as (...a: ReadonlyArray<unknown>) => unknown)(...args)
			return Effect.isEffect(result) ? yield* (result as Effect.Effect<unknown, unknown>) : result
		}).pipe(Effect.provide(this.host.logger))
	}

	socketMessage(ws: ServerEnd, message: string): Promise<void> {
		return Effect.runPromise(
			Effect.gen({ self: this }, function* () {
				const record = yield* this.awake
				const handler = record["webSocketMessage"] as ((ws: unknown, message: string) => Effect.Effect<void>) | undefined
				if (handler !== undefined) yield* handler(wrapSocket(ws), message)
			}).pipe(Effect.provide(this.host.logger), Effect.ignore)
		)
	}

	socketClose(ws: ServerEnd, code: number, reason: string): Promise<void> {
		return Effect.runPromise(
			Effect.gen({ self: this }, function* () {
				const record = yield* this.awake
				const handler = record["webSocketClose"] as
					| ((ws: unknown, code: number, reason: string, wasClean: boolean) => Effect.Effect<void>)
					| undefined
				if (handler !== undefined) yield* handler(wrapSocket(ws), code, reason, code !== 1006)
			}).pipe(Effect.provide(this.host.logger), Effect.ignore)
		)
	}
}

/** How the next request to an object fails before it reaches the object, as workerd's stub rejects. */
type Refusal = Error | ((object: LiveObject, request: Request) => Effect.Effect<Error>)

/** The stand-in host: every class declared, every request sent, and the objects, keyed by class, jurisdiction and name. */
class StandInHost {
	readonly declared: Array<Declared> = []
	readonly reached: Array<Reached> = []
	readonly logs: Array<string> = []
	readonly objects = new Map<string, LiveObject>()
	/** The next requests' refusal, while it is set. */
	refuse: Refusal | undefined
	private readonly outers = new Map<Declared, Effect.Effect<Record<string, unknown>, unknown, any>>()
	private readonly shims: Array<DurableObjectStorage.Shim> = []

	/** Every log line of the Worker and its objects: the message's parts, then the cause's pretty print. */
	readonly logger = Logger.layer([
		Logger.make(({ message, cause }) => {
			const parts = (Array.isArray(message) ? message : [message]).map((part) =>
				typeof part === "string" ? part : part instanceof Error ? part.message : JSON.stringify(part)
			)
			this.logs.push([...parts, ...(cause.reasons.length > 0 ? [Cause.pretty(cause)] : [])].join(" "))
		}),
	])

	declare = (name: unknown, props: unknown, impl: unknown, hosting: unknown) =>
		Effect.sync(() => {
			const declared: Declared = {
				name: name as string,
				props: (props ?? {}) as Record<string, unknown>,
				impl: impl as Declared["impl"],
				hosting,
			}
			this.declared.push(declared)
			return this.namespace(declared, undefined)
		})

	/** The outer Effect of a class, run once, on the first object's state. */
	outerOf(declared: Declared, state: unknown) {
		const built = this.outers.get(declared)
		if (built !== undefined) return Effect.succeed(built)
		return Effect.map(
			Effect.provideService(declared.impl, durableObjectStateTag(), state) as Effect.Effect<
				Effect.Effect<Record<string, unknown>, unknown, any>,
				unknown
			>,
			(inner) => {
				this.outers.set(declared, inner)
				return inner
			}
		)
	}

	/** The object `name` of the class `className` (inside `jurisdiction`), created with its storage on first use. */
	object(className: string, name: string, jurisdiction?: string): LiveObject {
		const key = `${className}/${jurisdiction ?? ""}/${name}`
		const found = this.objects.get(key)
		if (found !== undefined) return found
		const declared = this.declared.find((d) => (d.props["className"] ?? d.name) === className)
		if (declared === undefined) throw new Error(`no class ${className} was declared`)
		const shim = DurableObjectStorage.make()
		this.shims.push(shim)
		const object = new LiveObject(this, declared, name, shim)
		this.objects.set(key, object)
		return object
	}

	/** The one object of the test, reached at least once. */
	get only(): LiveObject {
		expect(this.objects.size).toBe(1)
		return [...this.objects.values()][0]!
	}

	private namespace(declared: Declared, jurisdiction: string | undefined): unknown {
		const className = (declared.props["className"] as string | undefined) ?? declared.name
		return {
			getByName: (name: string, options?: Record<string, unknown>) => this.stub(className, name, jurisdiction, options),
			jurisdiction: (inside: string) => this.namespace(declared, inside),
		}
	}

	private stub(className: string, name: string, jurisdiction: string | undefined, options: Record<string, unknown> | undefined) {
		const reach = (method: string, path?: string) => {
			this.reached.push({ className, name, jurisdiction, options, method, path })
			return this.object(className, name, jurisdiction)
		}
		const refusal = (object: LiveObject, request: Request) => {
			const refuse = this.refuse
			if (refuse === undefined) return Effect.succeed(undefined)
			return refuse instanceof Error ? Effect.succeed(refuse) : refuse(object, request)
		}
		const fetch = (request: HttpServerRequest.HttpServerRequest) =>
			Effect.gen(function* () {
				const web = yield* HttpServerRequest.toWeb(request)
				const crossing = new Request(web, { headers: request.headers as Record<string, string> })
				const object = reach("fetch", new URL(crossing.url).pathname)
				const refused = yield* refusal(object, crossing)
				const response = refused === undefined ? yield* Effect.exit(object.fetch(crossing)) : Exit.die(refused)
				if (Exit.isFailure(response)) {
					return yield* Effect.fail(
						new HttpServerError.HttpServerError({
							reason: new HttpServerError.InternalError({
								request,
								cause: Cause.squash(response.cause),
								description: "Cloudflare Fetcher request failed",
							}),
						})
					)
				}
				const answer = response.value
				if (answer.status === 101) return HttpServerResponse.setBody(HttpServerResponse.empty({ status: 101 }), { _tag: "Raw", body: answer } as never)
				return HttpServerResponse.fromWeb(answer)
			})
		return new Proxy(
			{ fetch },
			{
				get: (target, prop) => {
					if (prop === "fetch") return target.fetch
					if (typeof prop !== "string" || prop === "then") return undefined
					return (...args: ReadonlyArray<unknown>) =>
						Effect.gen(function* () {
							const object = reach(prop)
							const refused = yield* refusal(object, new Request(`http://${name}.object/${prop}`))
							if (refused !== undefined) return yield* Effect.die(refused)
							return yield* object.call(prop, args)
						})
				},
			}
		)
	}

	close() {
		for (const shim of this.shims) shim.close()
	}
}

/** A stand-in host for the test's scope: `declareHostClass` declares on it until the scope closes. */
const standInHost = Effect.acquireRelease(
	Effect.sync(() => {
		const host = new StandInHost()
		standIn.host = host
		return host
	}),
	(host) =>
		Effect.sync(() => {
			if (standIn.host === host) standIn.host = undefined
			host.close()
		})
)

// ---------------------------------------------------------------------------
// The library
// ---------------------------------------------------------------------------

const library = Registry.define({
	Library: {
		BookAdded: { payload: { isbn: S.String }, oneFactPer: ["isbn"] },
		// A device records a loan at the desk; the hub admits only device-authored events from a device.
		LoanRecorded: { payload: { isbn: S.String, member: S.String }, oneFactPer: ["isbn", "member"], authoring: "device" },
	},
	Quarantine: Quarantine.events,
})
const kit = Model.kit(library)

const AddBook = kit.Command.make("AddBook", {
	description: "Adds a book to the catalogue.",
	offline: true,
	input: { isbn: S.String },
	emits: ["BookAdded"],
	handle: (input, chain) => Effect.succeed(chain.add("book", { tag: "BookAdded", payload: { isbn: input.isbn }, backlinks: {} })),
})

const Catalogue = kit.Query.make("Catalogue", {
	description: "Every book's isbn.",
	params: {},
	sources: () => kit.Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.isbn),
})

const Loans = kit.Query.make("Loans", {
	description: "Every loan recorded at the desk.",
	params: {},
	sources: () => kit.Filter.tag("LoanRecorded"),
	fold: (f) => f.list((event) => `${event.payload.isbn} to ${event.payload.member}`),
})

const Library = Model.make("Library", { events: library, commands: [AddBook], queries: [Catalogue, Loans] })
const LibraryApi = Api.make(Library, { expose: { commands: [AddBook], queries: [Catalogue, Loans] } })

/** The librarians' tokens. */
const tokens = Authentication.test({
	"token-ada": { subject: "ada" },
	"token-grace": { subject: "grace" },
	"token-linus": { subject: "linus" },
	"token-desk": { subject: "desk" },
})

/** The Library's Api, each request authenticated by the tokens. */
const AuthenticatedApi = Api.withAuthentication(LibraryApi, { provider: tokens })

/** A second model on the same Worker: the archive, its own registry. */
const archive = Registry.define({
	Archive: { BoxStored: { payload: { box: S.String }, oneFactPer: ["box"] } },
})
const archiveKit = Model.kit(archive)
const StoreBox = archiveKit.Command.make("StoreBox", {
	description: "Stores a box.",
	offline: true,
	input: { box: S.String },
	emits: ["BoxStored"],
	handle: (input, chain) => Effect.succeed(chain.add("box", { tag: "BoxStored", payload: { box: input.box }, backlinks: {} })),
})
const Boxes = archiveKit.Query.make("Boxes", {
	description: "Every box stored.",
	params: {},
	sources: () => archiveKit.Filter.tag("BoxStored"),
	fold: (f) => f.list((event) => event.payload.box),
})
const Archive = Model.make("Archive", { events: archive, commands: [StoreBox], queries: [Boxes] })
const ArchiveApi = Api.make(Archive, { expose: { commands: [StoreBox], queries: [Boxes] } })

// ---------------------------------------------------------------------------
// What the tests ask of `unit`
// ---------------------------------------------------------------------------

/** The Worker's `fetch` `unit` gives, as `serve`'s. */
type WorkerFetch = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	HttpServerErrorType.HttpServerError,
	HttpServerRequest.HttpServerRequest | Scope.Scope
>

/** The options these tests give `unit`. */
interface UnitOptions {
	readonly epoch?: number
	readonly jurisdiction?: string
	readonly locationHint?: string
	readonly sync?: SyncHub.Options & { readonly path?: string }
	readonly sockets?: {
		readonly filter: (request: Request) => Effect.Effect<FilterExpr<any> | Response>
		readonly path?: string
	}
}

/** `CausalogCloudflare.unit` as these tests call it. */
type Unit = (api: any, options?: UnitOptions) => Effect.Effect<{ readonly fetch: WorkerFetch }, never, any>

/** The Worker's construction phase: `unit` run with what the test gives it. */
const construct = (unit: Unit, api: unknown, options?: UnitOptions, provide?: Layer.Layer<any>) =>
	(provide === undefined ? unit(api, options) : Effect.provide(unit(api, options), provide)) as Effect.Effect<{
		readonly fetch: WorkerFetch
	}>

/**
 * The Worker's `fetch` as a web `fetch`, as workerd runs it: a 101 the Worker answers with a raw `Response` is that
 * response (its `webSocket` the client's end); every other answer is converted as `HttpEffect.toWebHandler` does.
 */
const webFetchOf = (served: { readonly fetch: WorkerFetch }, host: StandInHost): typeof globalThis.fetch => {
	return ((input: RequestInfo | URL, init?: RequestInit) => {
		let upgraded: Response | undefined
		const handled = served.fetch.pipe(
			Effect.map((response) => {
				const body = response.body
				if (response.status === 101 && body._tag === "Raw") {
					upgraded = body.body as Response
					return HttpServerResponse.empty({ status: 200 })
				}
				return response
			}),
			Effect.provide(host.logger)
		)
		return HttpEffect.toWebHandler(handled as never)(new Request(input, init)).then((response) => upgraded ?? response)
	}) as typeof globalThis.fetch
}

const origin = "http://library.test"

/** A POST of JSON to the Worker. */
const post = (fetch: typeof globalThis.fetch, path: string, body: unknown, token?: string) =>
	Effect.promise(() =>
		fetch(`${origin}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
			},
			body: JSON.stringify(body),
		})
	)

/** A response's status and body text. */
const answerOf = (response: Response) =>
	Effect.map(
		Effect.promise(() => response.text()),
		(text) => ({ status: response.status, body: text })
	)

const mcpClient = (fetch: typeof globalThis.fetch, token: string) =>
	Effect.gen(function* () {
		const transport = yield* McpClient.http({
			url: `${origin}/mcp`,
			protocol: McpProtocol.v2025_11_25,
			headers: { authorization: `Bearer ${token}` },
		})
		const client = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
			Effect.provideService(McpClient.Transport, transport)
		)
		const tools = yield* client.listTools()
		const call = (name: string, args: Record<string, unknown>) =>
			client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args })
		return { call }
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))

const jsonOf = (result: McpSchema.CallToolResult): unknown => {
	const [first] = result.content
	return first?.type === "text" ? JSON.parse(first.text) : undefined
}

/** The Catalogue, as the authenticated HTTP endpoint answers it. */
const catalogueOver = (fetch: typeof globalThis.fetch) =>
	Effect.gen(function* () {
		const response = yield* post(fetch, "/queries/Catalogue", {}, "token-ada")
		expect(response.status).toBe(200)
		return ((yield* Effect.promise(() => response.json())) as { value: ReadonlyArray<string> }).value
	})

/** The statements that open a store's layout: its DDL, and the reads of the layout's own keys. */
const isLayoutStatement = (statement: string) =>
	/^(CREATE|ALTER|DROP)\b/i.test(statement) || /'(layout_version|instance_id|ddl_hash)'/.test(statement)

/** The statement a store runs once each time it is built (it reads its instance id). */
const isBuild = (statement: string) => /SELECT value FROM "[a-z_]*schema_meta" WHERE key = 'instance_id'/.test(statement)

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------

describe("#233: one unit on a Durable Object", () => {
	it.effect.fails("#233: commands and queries sent to the Worker run in the one unit", () =>
		Effect.gen(function* () {
			// @ts-expect-error #233: not built yet
			const unit: Unit = CausalogCloudflare.unit
			const host = yield* standInHost
			const fetch = webFetchOf(yield* construct(unit, AuthenticatedApi), host)

			// A command over HTTP: its response carries its commit token.
			const overHttp = yield* post(fetch, "/commands/AddBook", { isbn: "978-0" }, "token-ada")
			expect(overHttp.status).toBe(200)
			const { position } = (yield* Effect.promise(() => overHttp.json())) as { position: string }
			expect(overHttp.headers.get(CausalogCloudflare.commitTokenHeader)).toBe(position)

			// One over RPC, with the generated client.
			const rpc = yield* Api.clientHttp(LibraryApi, {
				baseUrl: origin,
				headers: { authorization: "Bearer token-grace" },
				fetch,
			})
			const overRpc = yield* rpc.AddBook({ isbn: "978-1" })
			expect(Object.keys(overRpc.ids)).toEqual(["book"])

			// One over MCP.
			const mcp = yield* mcpClient(fetch, "token-linus")
			const overMcp = yield* mcp.call("AddBook", { isbn: "978-2" })
			expect(overMcp.isError).not.toBe(true)

			// A query over each sees all three: they are in the one store.
			const all = ["978-0", "978-1", "978-2"]
			expect(yield* catalogueOver(fetch)).toEqual(all)
			expect((yield* rpc.Catalogue({})).value).toEqual(all)
			expect((jsonOf(yield* mcp.call("Catalogue", {})) as { value: unknown }).value).toEqual(all)

			// The Api's authentication runs: no token is 401, and nothing is stored.
			const anonymous = yield* post(fetch, "/commands/AddBook", { isbn: "978-3" })
			expect(anonymous.status).toBe(401)
			const refused = yield* post(fetch, "/commands/AddBook", { isbn: "978-4" }, "token-nobody")
			expect(refused.status).toBe(401)
			expect(yield* catalogueOver(fetch)).toEqual(all)

			// Every request reached the one object, named after the model, of the one class.
			expect(host.declared.map((d) => d.name)).toEqual(["LibraryUnit"])
			expect(host.reached.length).toBeGreaterThanOrEqual(9)
			expect(new Set(host.reached.map((r) => `${r.className}/${r.name}`))).toEqual(new Set(["LibraryUnit/Library"]))
			expect(host.only.fetches).toBe(host.reached.length)
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#233: the unit is declared as one SQLite class, where the application asked for it", () =>
		Effect.gen(function* () {
			// @ts-expect-error #233: not built yet
			const unit: Unit = CausalogCloudflare.unit

			const placements = [
				{ options: {}, jurisdiction: undefined, locationHint: undefined },
				{ options: { jurisdiction: "eu" }, jurisdiction: "eu", locationHint: undefined },
				{ options: { locationHint: "weur" }, jurisdiction: undefined, locationHint: "weur" },
				{ options: { jurisdiction: "fedramp", locationHint: "enam" }, jurisdiction: "fedramp", locationHint: "enam" },
			] as const
			for (const placement of placements) {
				yield* Effect.scoped(
					Effect.gen(function* () {
						const host = yield* standInHost
						const fetch = webFetchOf(yield* construct(unit, AuthenticatedApi, placement.options), host)
						expect((yield* post(fetch, "/commands/AddBook", { isbn: "978-0" }, "token-ada")).status).toBe(200)
						expect(yield* catalogueOver(fetch)).toEqual(["978-0"])

						// One class, <Model>Unit, with SQLite storage (Alchemy's default, never the key-value one).
						expect(host.declared).toHaveLength(1)
						expect(host.declared[0]!.name).toBe("LibraryUnit")
						// SQLite is Alchemy's default, and declareHostClass's props cannot ask for the key-value storage:
						// the props say nothing else, and the unit's store is in the object's SQL storage.
						expect(host.declared[0]!.props["storage"] ?? "sqlite").toBe("sqlite")
						const stored = host.only.shim.sql.exec("SELECT tag FROM events").toArray()
						expect(stored.map((row) => row["tag"])).toEqual(["BookAdded"])
						expect(host.only.statements.some((statement) => /^CREATE TABLE IF NOT EXISTS events\b/.test(statement))).toBe(true)
						// Every object reached inside the jurisdiction and created with the hint; neither passed unasked.
						expect(host.reached.length).toBeGreaterThanOrEqual(2)
						for (const reached of host.reached) {
							expect(reached.jurisdiction).toBe(placement.jurisdiction)
							expect(reached.options?.["locationHint"]).toBe(placement.locationHint)
							if (placement.locationHint === undefined) expect(Object.keys(reached.options ?? {})).not.toContain("locationHint")
						}
					})
				)
			}

			// Two models on one Worker: two classes, and a command to one is not in the other.
			const host = yield* standInHost
			const library = webFetchOf(yield* construct(unit, AuthenticatedApi), host)
			const archive = webFetchOf(yield* construct(unit, Api.withAuthentication(ArchiveApi, { provider: tokens })), host)
			expect(host.declared.map((d) => d.name)).toEqual(["LibraryUnit", "ArchiveUnit"])
			expect((yield* post(library, "/commands/AddBook", { isbn: "978-0" }, "token-ada")).status).toBe(200)
			expect((yield* post(archive, "/commands/StoreBox", { box: "B-1" }, "token-ada")).status).toBe(200)
			expect(yield* catalogueOver(library)).toEqual(["978-0"])
			const boxes = yield* post(archive, "/queries/Boxes", {}, "token-ada")
			expect(((yield* Effect.promise(() => boxes.json())) as { value: unknown }).value).toEqual(["B-1"])
			expect(new Set(host.reached.map((r) => `${r.className}/${r.name}`))).toEqual(
				new Set(["LibraryUnit/Library", "ArchiveUnit/Archive"])
			)
			// Each store has only its own: the archive's object holds no book, the library's no box.
			const libraryRows = host.object("LibraryUnit", "Library").shim.sql.exec("SELECT tag FROM events").toArray()
			const archiveRows = host.object("ArchiveUnit", "Archive").shim.sql.exec("SELECT tag FROM events").toArray()
			expect(libraryRows.map((row) => row["tag"])).toEqual(["BookAdded"])
			expect(archiveRows.map((row) => row["tag"])).toEqual(["BoxStored"])
		}).pipe(Effect.scoped)
	)

	it.fails(
		"#233: devices and live clients use the same unit as the Api",
		async () => {
			// @ts-expect-error #233: not built yet
			const unit: Unit = CausalogCloudflare.unit
			await Effect.runPromise(devicesAndSockets(unit))

			// Without the options, both paths answer 404, and @causalog/sync is not loaded: a fresh load of this
			// package, a unit without sync built and asked for both paths, loads no module of @causalog/sync.
			let syncLoaded = false
			const loaded = async (importOriginal: () => Promise<unknown>) => {
				syncLoaded = true
				return importOriginal()
			}
			vi.doMock("../../../sync/src/index.ts", loaded as never)
			vi.doMock("../../../sync/src/hub.ts", loaded as never)
			vi.resetModules()
			try {
				const fresh = await import("../Cloudflare.js")
				// @ts-expect-error #233: not built yet
				const freshUnit: Unit = fresh.unit
				await Effect.runPromise(
					Effect.gen(function* () {
						const host = yield* standInHost
						const fetch = webFetchOf(yield* construct(freshUnit, AuthenticatedApi), host)
						expect((yield* post(fetch, "/commands/AddBook", { isbn: "978-9" }, "token-ada")).status).toBe(200)
						const sync = yield* post(fetch, "/sync", {}, "token-desk")
						expect(sync.status).toBe(404)
						const events = yield* Effect.promise(() =>
							fetch(`${origin}/events`, { headers: { upgrade: "websocket", authorization: "Bearer token-desk" } })
						)
						expect(events.status).toBe(404)
					}).pipe(Effect.scoped)
				)
				expect(syncLoaded).toBe(false)
			} finally {
				vi.doUnmock("../../../sync/src/index.ts")
				vi.doUnmock("../../../sync/src/hub.ts")
				vi.resetModules()
			}
		},
		60_000
	)

	it.effect.fails("#233: a unit that cannot answer gives the errors a Worker over Postgres gives", () =>
		Effect.gen(function* () {
			// @ts-expect-error #233: not built yet
			const unit: Unit = CausalogCloudflare.unit
			const host = yield* standInHost
			const fetch = webFetchOf(yield* construct(unit, AuthenticatedApi), host)
			expect((yield* post(fetch, "/commands/AddBook", { isbn: "978-0" }, "token-ada")).status).toBe(200)

			// An object that is overloaded, or that cannot be reached, answers 503 with the tag serve gives a store that
			// is busy or unreachable: retryable, and nothing of the platform's message.
			const refusals = [
				{
					error: Object.assign(new Error("Durable Object is overloaded. Too many requests queued."), { overloaded: true, retryable: true }),
					body: { _tag: "StorageBusy", message: "The store is busy." },
				},
				{
					error: Object.assign(new Error("Network connection lost."), { retryable: true }),
					body: { _tag: "StorageUnreachable", message: "The store is unreachable." },
				},
			]
			for (const refusal of refusals) {
				host.refuse = refusal.error
				const fetchesBefore = host.only.fetches
				for (const [path, body] of [["/commands/AddBook", { isbn: "978-5" }], ["/queries/Catalogue", {}]] as const) {
					const response = yield* post(fetch, path, body, "token-ada")
					expect(response.status).toBe(503)
					expect(yield* Effect.promise(() => response.json())).toEqual(refusal.body)
				}
				expect(host.only.fetches).toBe(fetchesBefore)
				host.refuse = undefined
			}

			// A command whose object restarts midway (after it reached the object, before it answered) is sent once:
			// the Worker answers 503 and the client decides.
			let sent = 0
			host.refuse = (object, request) =>
				Effect.gen(function* () {
					sent++
					yield* Effect.ignore(object.fetch(request))
					yield* object.restart
					return Object.assign(new Error("Durable Object reset because its code was updated."), { durableObjectReset: true })
				})
			const restarted = yield* post(fetch, "/commands/AddBook", { isbn: "978-6" }, "token-ada")
			host.refuse = undefined
			expect(restarted.status).toBe(503)
			expect(sent).toBe(1)
			expect((yield* catalogueOver(fetch)).filter((isbn) => isbn === "978-6")).toEqual(["978-6"])

			// The same HTTP error cases as serve.test.ts give the same status and body through a unit as through serve.
			const memory = yield* Effect.map(Layer.build(Memory.layer(library)), (services) => Layer.succeedContext(services))
			const served = yield* CausalogCloudflare.serve(AuthenticatedApi, { store: memory })
			const viaServe = ((input: RequestInfo | URL, init?: RequestInit) =>
				HttpEffect.toWebHandler(served.fetch as never)(new Request(input, init))) as typeof globalThis.fetch
			const cases: ReadonlyArray<readonly [string, RequestInit]> = [
				["/commands/AddBook", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token-ada" }, body: JSON.stringify({ isbn: 42 }) }],
				["/commands/AddBook", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token-ada" }, body: "{" }],
				["/commands/Unknown", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token-ada" }, body: "{}" }],
				["/queries/Catalogue", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }],
				["/nowhere", { method: "GET" }],
			]
			for (const [path, init] of cases) {
				const throughServe = yield* answerOf(yield* Effect.promise(() => viaServe(`${origin}${path}`, init)))
				const throughUnit = yield* answerOf(yield* Effect.promise(() => fetch(`${origin}${path}`, init)))
				expect({ path, ...throughUnit }).toEqual({ path, ...throughServe })
			}

			// A unit whose object records a newer layout answers 500 with no detail; the log names both layouts.
			const known = Do.UnitStore.describe().layout
			const newer = yield* standInHost
			const newerFetch = webFetchOf(yield* construct(unit, AuthenticatedApi), newer)
			const object = newer.object("LibraryUnit", "Library")
			yield* Effect.scoped(Layer.build(Do.UnitStore.layer(library, { storage: object.shim })))
			object.shim.sql.exec(`UPDATE events_schema_meta SET value = '${known + 7}' WHERE key = 'layout_version'`)
			for (const [path, body] of [["/commands/AddBook", { isbn: "978-7" }], ["/queries/Catalogue", {}]] as const) {
				const response = yield* post(newerFetch, path, body, "token-ada")
				expect(response.status).toBe(500)
				const text = yield* Effect.promise(() => response.text())
				expect(text).not.toMatch(/layout|events_schema_meta|StoreLayoutTooNew/)
			}
			const logged = newer.logs.join("\n")
			expect(logged).toMatch(new RegExp(`layout ${known + 7}\\b[^\\n]*\\bthe ${known}\\b`))
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#233: a unit opens its store once and keeps it between requests", () =>
		Effect.gen(function* () {
			// @ts-expect-error #233: not built yet
			const unit: Unit = CausalogCloudflare.unit

			// 50 requests to one live object build its store once; the 50th runs no layout statement.
			const host = yield* standInHost
			const fetch = webFetchOf(yield* construct(unit, AuthenticatedApi), host)
			let before = 0
			for (let i = 0; i < 50; i++) {
				if (i === 49) before = host.only.statements.length
				const response =
					i % 2 === 0
						? yield* post(fetch, "/commands/AddBook", { isbn: `978-${i}` }, "token-ada")
						: yield* post(fetch, "/queries/Catalogue", {}, "token-ada")
				expect(response.status).toBe(200)
			}
			const object = host.only
			expect(object.wakes).toBe(1)
			expect(object.statements.filter(isBuild)).toHaveLength(1)
			const fiftieth = object.statements.slice(before)
			expect(fiftieth.length).toBeGreaterThan(0)
			expect(fiftieth.filter(isLayoutStatement)).toEqual([])

			// Once the object woke again, its store is built again, once.
			yield* object.restart
			expect((yield* post(fetch, "/queries/Catalogue", {}, "token-ada")).status).toBe(200)
			expect((yield* post(fetch, "/queries/Catalogue", {}, "token-ada")).status).toBe(200)
			expect(object.statements.filter(isBuild)).toHaveLength(2)

			// A store that failed to build is built again at the next request.
			const failing = yield* standInHost
			const failingFetch = webFetchOf(yield* construct(unit, AuthenticatedApi), failing)
			const target = failing.object("LibraryUnit", "Library")
			target.failStatements = new Error("SQLITE_BUSY: database is locked")
			const first = yield* post(failingFetch, "/commands/AddBook", { isbn: "978-0" }, "token-ada")
			expect(first.status).toBeGreaterThanOrEqual(500)
			target.failStatements = undefined
			const second = yield* post(failingFetch, "/commands/AddBook", { isbn: "978-0" }, "token-ada")
			expect(second.status).toBe(200)
			expect((yield* post(failingFetch, "/queries/Catalogue", {}, "token-ada")).status).toBe(200)
			expect(target.statements.filter(isBuild).length).toBeGreaterThanOrEqual(1)
			expect(target.statements.slice(target.statements.findIndex(isBuild) + 1).filter(isBuild)).toEqual([])

			// The epoch given to unit() reaches the store: every position it issues names it.
			for (const [options, epoch] of [[{}, 1], [{ epoch: 7 }, 7], [{ epoch: 12 }, 12]] as const) {
				yield* Effect.scoped(
					Effect.gen(function* () {
						const epochHost = yield* standInHost
						const epochFetch = webFetchOf(yield* construct(unit, AuthenticatedApi, options), epochHost)
						const response = yield* post(epochFetch, "/commands/AddBook", { isbn: "978-0" }, "token-ada")
						expect(response.status).toBe(200)
						const token = response.headers.get(CausalogCloudflare.commitTokenHeader)
						const { instance } = JSON.parse(token ?? "{}") as { instance?: string }
						expect(instance).toMatch(new RegExp(`\\.${epoch}$`))
					})
				)
			}
		}).pipe(Effect.scoped)
	)

	it.effect("#233: serve over the Postgres Layer still builds its store per request", () =>
		Effect.gen(function* () {
			let builds = 0
			let releases = 0
			const counted = Layer.unwrap(
				Effect.acquireRelease(
					Effect.sync(() => (builds++, Memory.layer(library))),
					() => Effect.sync(() => releases++)
				)
			)
			const served = yield* CausalogCloudflare.serve(Api.withAuthentication(LibraryApi, { provider: tokens }), { store: counted })
			const fetch = (request: Request) => HttpEffect.toWebHandler(served.fetch as never)(request)
			for (let i = 1; i <= 3; i++) {
				const response = yield* Effect.promise(() =>
					fetch(
						new Request(`${origin}/queries/Catalogue`, {
							method: "POST",
							headers: { "content-type": "application/json", authorization: "Bearer token-ada" },
							body: "{}",
						})
					)
				)
				expect(response.status).toBe(200)
				expect(builds).toBe(i)
				expect(releases).toBe(i)
			}

			const broken = yield* CausalogCloudflare.serve(LibraryApi, {
				store: Layer.effectDiscard(Effect.fail(new StorageUnreachable({ message: "connect ECONNREFUSED 10.0.0.5:5432" }))) as unknown as typeof counted,
			})
			const unreachable = yield* Effect.promise(() =>
				HttpEffect.toWebHandler(broken.fetch as never)(
					new Request(`${origin}/queries/Catalogue`, { method: "POST", body: "{}" })
				)
			)
			expect(unreachable.status).toBe(503)
			expect(((yield* Effect.promise(() => unreachable.json())) as { _tag: string })._tag).toBe("StorageUnreachable")
		})
	)
})

// ---------------------------------------------------------------------------
// C3's devices and live clients
// ---------------------------------------------------------------------------

/** Every library event a device pulls. */
const shelf = Device.ReplicationStream.make("shelf", (_: { readonly all: true }) => kit.Filter.tag("BookAdded", "LoanRecorded"))

/** The hub's options: every event admitted by standing, everything served. */
const hubOptions = {
	admit: Admission.make(library, { standing: () => Effect.succeed(Admission.everything) }),
	receive: Receive.everything,
	backupSafe: BackupSafe.atHead,
}

/** A device on a memory store, syncing with the hub at `url` through `fetch`; built in the scope. */
const deviceOn = (deviceOrigin: string, url: string, fetch: typeof globalThis.fetch) =>
	Layer.build(
		Layer.fresh(
			Device.Sync.layerDevice(library, {
				origin: deviceOrigin,
				hub: Device.Sync.http(url, { bearer: "token-desk" }),
				push: { selectors: [] },
				pull: [shelf({ all: true })],
				state: Device.Sync.layerStateInMemory,
			}).pipe(
				Layer.provideMerge(Memory.layer(library)),
				Layer.provide(Layer.fresh(FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))))
			)
		)
	)

/** The isbns of the books and loans the store in context holds. */
const heldIsbns = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(kit.Filter.tag("BookAdded", "LoanRecorded")))).pipe(
	Effect.map((events) => Array.from(events, (event) => `${event.tag} ${(event.payload as { isbn: string }).isbn}`).sort())
)

/** The runtime's WebSocketPair and its 101 Response, which Node lacks, for the scope. */
const workerdSockets = Effect.acquireRelease(
	Effect.sync(() => {
		const NodeResponse = globalThis.Response
		class WorkerdResponse extends NodeResponse {
			constructor(body?: BodyInit | null, init?: ResponseInit & { readonly webSocket?: unknown }) {
				if (init?.status === 101) {
					super(null, { ...init, status: 200 })
					Object.defineProperty(this, "status", { value: 101 })
					Object.defineProperty(this, "statusText", { value: "Switching Protocols" })
					Object.defineProperty(this, "webSocket", { value: init.webSocket ?? null })
				} else super(body, init)
			}
		}
		vi.stubGlobal("Response", WorkerdResponse)
		vi.stubGlobal(
			"WebSocketPair",
			function WebSocketPair() {
				const pair = new SocketPair()
				return Object.assign([pair.client, pair.server], { 0: pair.client, 1: pair.server })
			} as unknown as new () => unknown
		)
	}),
	() => Effect.sync(() => vi.unstubAllGlobals())
)

/** A live client's stream, run in the background: what it delivered so far. */
const listen = (stream: Stream.Stream<{ readonly event: unknown }, unknown>) =>
	Effect.gen(function* () {
		const got: Array<string> = []
		yield* Effect.forkScoped(
			Stream.runForEach(stream, (delivered) =>
				Effect.sync(() => {
					const event = delivered.event as { readonly tag: string; readonly payload: { readonly isbn: string } }
					got.push(`${event.tag} ${event.payload.isbn}`)
				})
			)
		)
		return got
	})

/** Waits until `check` holds, on the live clock, for at most five seconds. */
const eventually = (check: () => boolean) =>
	Effect.gen(function* () {
		for (let i = 0; i < 500 && !check(); i++) yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)))
		expect(check()).toBe(true)
	})

/** C3's first half: a device at /sync and a live client at /events, beside the Api, all on the one unit. */
const devicesAndSockets = (unit: Unit) =>
	Effect.gen(function* () {
		yield* workerdSockets
		for (const paths of [
			{ given: false, sync: "/sync", events: "/events" },
			{ given: true, sync: "/devices", events: "/live" },
		] as const) {
			yield* Effect.scoped(
				Effect.gen(function* () {
					const host = yield* standInHost
					const filters: Array<string> = []
					const options: UnitOptions = {
						sync: { ...hubOptions, ...(paths.given ? { path: paths.sync } : {}) },
						sockets: {
							filter: (request) =>
								Effect.sync(() => {
									filters.push(request.headers.get("authorization") ?? "")
									return request.headers.get("authorization") === "Bearer token-desk"
										? kit.Filter.tag("BookAdded", "LoanRecorded")
										: new Response("sign in first", { status: 401 })
								}),
							...(paths.given ? { path: paths.events } : {}),
						},
					}
					const fetch = webFetchOf(
						yield* construct(unit, Api.withAuthentication(LibraryApi), options, Authentication.layer(tokens)),
						host
					)
					const withDesk: typeof globalThis.fetch = (input, init) => {
						const request = new Request(input, init)
						request.headers.set("authorization", "Bearer token-desk")
						return fetch(request)
					}

					// A live client listens, through the Worker.
					const live = yield* listen(
						Do.Subscriptions.connect(library, { url: `${origin}${paths.events}`, fetch: withDesk }) as Stream.Stream<
							{ readonly event: unknown },
							unknown
						>
					)
					yield* eventually(() => filters.length === 1)

					// A command over HTTP reaches the live client and the device's next pull.
					expect((yield* post(fetch, "/commands/AddBook", { isbn: "978-0" }, "token-ada")).status).toBe(200)
					yield* eventually(() => live.includes("BookAdded 978-0"))
					const device = yield* deviceOn("desk-tablet", `${origin}${paths.sync}`, fetch)
					const onDevice = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, device)
					yield* onDevice(Device.Sync.drain({ within: "20 seconds" }))
					expect(yield* onDevice(heldIsbns)).toEqual(["BookAdded 978-0"])

					// The device's push reaches the live client and the next query.
					yield* onDevice(
						Effect.flatMap(EventStore, (store) =>
							store.append(
								DraftEventChain.make(library).add({
									tag: "LoanRecorded",
									payload: { isbn: "978-0", member: "m-1" },
									backlinks: {},
								})
							)
						)
					)
					yield* onDevice(Device.Sync.drain({ within: "20 seconds" }))
					yield* eventually(() => live.includes("LoanRecorded 978-0"))
					expect(live).toEqual(["BookAdded 978-0", "LoanRecorded 978-0"])
					// The next query, over HTTP, sees the pushed loan; the catalogue is as the command left it.
					const loans = yield* post(fetch, "/queries/Loans", {}, "token-ada")
					expect(loans.status).toBe(200)
					expect(((yield* Effect.promise(() => loans.json())) as { value: unknown }).value).toEqual(["978-0 to m-1"])
					expect(yield* catalogueOver(fetch)).toEqual(["978-0"])

					// The default paths are not served when others are given.
					if (paths.given) {
						expect((yield* post(fetch, "/sync", {}, "token-desk")).status).toBe(404)
						const events = yield* Effect.promise(() => withDesk(`${origin}/events`, { headers: { upgrade: "websocket" } }))
						expect(events.status).toBe(404)
					}

					// Every request reached the one object.
					expect(new Set(host.reached.map((r) => `${r.className}/${r.name}`))).toEqual(new Set(["LibraryUnit/Library"]))
				})
			)
		}
	}).pipe(Effect.scoped)
