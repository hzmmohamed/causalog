/**
 * #223 (C12): the Worker the harness runs in `workerd`, with its Durable Object class, `Objects`, whose storage is
 * SQLite. `Harness.ts` bundles it, with `Vitest.ts` in place of `@effect/vitest`, and the routes are the ones the
 * header of `Workerd.test.ts` lists:
 *
 * - `POST /conformance { subject }`: the cases of the subject collected as vitest collects them, each case that runs
 *   on an object of its own, one after another; one that has not answered after 10 seconds is reported as failed.
 * - `POST /probes`, `POST /wide`: `Probes.ts` on fresh objects.
 * - `/unit/<name>/…`: the unit store of the object named `<name>`.
 * - `/hub/<name>/…`: the sync hub (`SyncHub.make`) on the unit store of the object named `<name>`, the routes the
 *   header of `SyncHubWorkerd.test.ts` lists.
 * - `/live/<name>/…`: the unit of the object named `<name>` with its sockets (`Subscriptions.make`), as the header of
 *   `SubscriptionsWorkerd.test.ts` lists; `listen` is the Worker's, connected to the object with
 *   `Subscriptions.connect`.
 *
 * A case's stores are on its object. A store it builds after the one before was released starts from an empty
 * object (the storage is wiped); one it builds while another is open would need a second object's storage, which no
 * object can reach, so the case stops and is reported as skipped, "needs two objects' storage at once".
 */
import { Cause, Context, Effect, Exit, Fiber, Layer, Schema as S, Scope, Stream } from "effect"

import { Authentication, EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import { DeviceLedger, QuarantineStore } from "causalog/sync-ports"
import { Sqlite } from "@causalog/sqlite"
import { Admission, BackupSafe, Quarantine, Receive } from "@causalog/sync/hub"
import { Conformance } from "@causalog/testing/store"
import * as Do from "../../index.js"
import { SyncHub } from "../../sync.js"
import "./Planted.js"
import { probes, verdictOf, wideOn } from "./Probes.js"
import { atLoad, collect, run } from "./Vitest.js"

import type { Collected } from "./Vitest.js"
import type { RetentionOptions, Store } from "causalog/store"
import type { CapabilitiesOf, Capability } from "@causalog/testing/store"
import type { SyncQueue } from "causalog/sync-ports"

// ---------------------------------------------------------------------------
// What workerd gives
// ---------------------------------------------------------------------------

/** A hibernatable WebSocket, as the object holds one. */
interface HibernatableSocket {
	send(message: string): void
	close(code?: number, reason?: string): void
	serializeAttachment(value: unknown): void
	deserializeAttachment(): unknown
}

/** A WebSocket as the Worker holds one. */
interface WorkerSocket {
	accept(): void
	send(message: string): void
	close(code?: number, reason?: string): void
	addEventListener(type: "close" | "error", listener: () => void): void
}

interface ObjectState {
	readonly storage: Do.DurableObjectStorage & { deleteAll(): Promise<void> }
	acceptWebSocket(socket: HibernatableSocket): void
	getWebSockets(): ReadonlyArray<HibernatableSocket>
}

interface ObjectStub {
	fetch(input: string | Request, init?: RequestInit): Promise<Response>
}

declare const WebSocketPair: new () => Record<0 | 1, WorkerSocket & HibernatableSocket>

const upgradeAnswer = (socket: unknown): Response => new Response(null, { status: 101, webSocket: socket } as ResponseInit)

interface Env {
	readonly OBJECTS: { idFromName(name: string): unknown; get(id: unknown): ObjectStub }
}

const objectNamed = (env: Env, name: string): ObjectStub => env.OBJECTS.get(env.OBJECTS.idFromName(name))

const json = (body: unknown, status = 200) => Response.json(body, { status })

const post = (stub: ObjectStub, path: string, body: unknown) =>
	stub.fetch(`http://object${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

// ---------------------------------------------------------------------------
// The conformance subjects, as Conformance.test.ts and UnitStoreConformance.test.ts register them
// ---------------------------------------------------------------------------

const needsTwoObjects = "needs two objects' storage at once"

/** The object a case runs on, as its stores take it. */
class CaseObject extends Context.Service<
	CaseObject,
	{
		/** The object's storage for a fresh store, released with the scope; empty, as a new object's. */
		readonly fresh: Effect.Effect<Do.DurableObjectStorage, never, Scope.Scope>
		/** The object's storage for a backing opened under several registries, held to the end of the case. */
		readonly held: Effect.Effect<Do.DurableObjectStorage>
	}
>()("causalog/test/CaseObject") {}

/** The storage of one case's object, and whether the case asked for a second at once. */
const caseObject = (storage: ObjectState["storage"]) => {
	let open = 0
	let used = false
	const state = { needsTwo: false }
	const claim = Effect.gen(function* () {
		if (open > 0) {
			state.needsTwo = true
			return yield* Effect.die(new Error(needsTwoObjects))
		}
		if (used) yield* Effect.promise(() => storage.deleteAll())
		used = true
		open++
		return storage as Do.DurableObjectStorage
	})
	const service = CaseObject.of({
		fresh: Effect.acquireRelease(claim, () =>
			Effect.sync(() => {
				open--
			})
		),
		held: claim,
	})
	return { service, state }
}

type Subject = "sqlite" | "unit" | "planted"

/** A store's layer, as the suite takes it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each subject provides its own services
type StoreLayer = Layer.Layer<any, unknown>

/** A fresh store each build, on the case's object. */
const freshOn =
	(storeOn: (storage: Do.DurableObjectStorage, registry: Registry.Any, options?: RetentionOptions) => StoreLayer) =>
	(registry: Registry.Any, options?: RetentionOptions) =>
		Layer.unwrap(Effect.map(Effect.flatMap(CaseObject, (object) => object.fresh), (storage) => storeOn(storage, registry, options))) as never

/** One backing, opened under each registry in turn, on the case's object. */
const reopenOn =
	(storeOn: (storage: Do.DurableObjectStorage, registry: Registry.Any) => StoreLayer) =>
	() => {
		let held: Do.DurableObjectStorage | undefined
		return (registry: Registry.Any) =>
			Layer.unwrap(
				Effect.gen(function* () {
					held ??= yield* (yield* CaseObject).held
					return storeOn(held, registry)
				})
			) as never
	}

const sqliteOn = (storage: Do.DurableObjectStorage, registry: Registry.Any, options?: RetentionOptions) =>
	Sqlite.layer(registry, { ...options, maxBoundParameters: 100 }).pipe(Layer.provide(Do.DurableObjectSql.layer({ storage })))

const unitOn = (storage: Do.DurableObjectStorage, registry: Registry.Any, options?: RetentionOptions) =>
	Do.UnitStore.layer(registry, { ...options, storage })

type UnitCapability = Exclude<Capability, SyncQueue>

const register: Record<Subject, () => void> = {
	sqlite: () =>
		Conformance.suite({
			name: "SQLite store on a Durable Object",
			layer: freshOn(sqliteOn),
			capabilities: Conformance.everyCapability,
			views: (registry) => freshOn(sqliteOn)(registry),
			reopen: reopenOn(sqliteOn),
		}),
	unit: () =>
		Conformance.suite<UnitCapability>({
			name: "the unit store (UnitStore.layer) on a Durable Object",
			layer: freshOn(unitOn),
			capabilities: { ...Conformance.everyCapability, syncQueue: false } satisfies CapabilitiesOf<UnitCapability>,
			views: (registry) => freshOn(unitOn)(registry),
			reopen: reopenOn(unitOn),
		}),
	planted: () => {},
}

const collected = new Map<Subject, ReadonlyArray<Collected>>()

/** The cases of `subject`, collected once an isolate. */
const casesOf = (subject: Subject): ReadonlyArray<Collected> => {
	let cases = collected.get(subject)
	if (cases === undefined) {
		cases = subject === "planted" ? [...atLoad] : collect(register[subject])
		collected.set(subject, cases)
	}
	return cases
}

const isSubject = (value: unknown): value is Subject => value === "sqlite" || value === "unit" || value === "planted"

/** How long a case may run before it is reported as failed. */
const caseTimeout = 10_000

const truncated = (message: string) => (message.length > 4_000 ? `${message.slice(0, 4_000)}…` : message)

/** Every case of `subject`, each on a fresh object, one after another. */
const conformance = async (env: Env, subject: Subject) => {
	const run = crypto.randomUUID()
	const cases = []
	for (const [index, c] of casesOf(subject).entries()) {
		if (!c.runs) {
			cases.push({ title: c.title, state: "skipped", ms: 0 })
			continue
		}
		const started = Date.now()
		const timedOut = Symbol("timed out")
		let timer: ReturnType<typeof setTimeout> | undefined
		const answer = await Promise.race([
			post(objectNamed(env, `case:${run}:${subject}:${index}`), "/case", { subject, index }).then(
				(response) => response.json() as Promise<{ state: string; message?: string }>
			),
			new Promise<typeof timedOut>((resolve) => {
				timer = setTimeout(() => resolve(timedOut), caseTimeout)
			}),
		])
		clearTimeout(timer)
		const ms = Date.now() - started
		cases.push(
			answer === timedOut
				? { title: c.title, state: "failed", message: `the case did not end within ${caseTimeout / 1_000} s`, ms }
				: { title: c.title, ...answer, ms }
		)
	}
	return { cases }
}

// ---------------------------------------------------------------------------
// A unit over HTTP (C3, C4)
// ---------------------------------------------------------------------------

const counted = Registry.define({
	Harness: {
		Counted: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

const everything = Model.kit(counted).Filter.tag("Counted")

const unitRoute = /^\/unit\/([^/]+)\/(instance|head|events|append)$/

// ---------------------------------------------------------------------------
// A sync hub over HTTP (#222 C4)
// ---------------------------------------------------------------------------

const library = Registry.define({
	Library: {
		BookAdded: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
		MemberJoined: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
		FineCharged: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
	},
	Quarantine: Quarantine.events,
})

const libraryHub = SyncHub.make(library, {
	admit: Admission.make(library, { standing: () => Effect.succeed(Admission.everything) }),
	receive: Receive.everything,
	backupSafe: BackupSafe.behind({ events: 5 }),
})

const hubTokens = Authentication.layer(
	Authentication.test({ "phone-token": { subject: "phone" }, "tablet-token": { subject: "tablet" } })
)

const hubRoute = /^\/hub\/([^/]+)\/(rpc|instance|quarantined|ledger\/([^/]+))$/

// ---------------------------------------------------------------------------
// A unit's events over WebSockets (#218)
// ---------------------------------------------------------------------------

const liveLibrary = Registry.define({
	Library: {
		BookAdded: { payload: { n: S.Number }, oneFactPer: ["n"] },
		MemberJoined: { payload: { n: S.Number }, oneFactPer: ["n"] },
		FineCharged: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})
const liveKit = Model.kit(liveLibrary)
const liveTags = ["BookAdded", "MemberJoined", "FineCharged"] as const
type LiveTag = (typeof liveTags)[number]
const isLiveTag = (value: unknown): value is LiveTag => liveTags.includes(value as LiveTag)

const liveRoute = /^\/live\/([^/]+)\/(instance|upgrades|append|socket|listen)$/

/** The object's sockets, as `Subscriptions.make` takes them: workerd's hibernatable WebSockets. */
const objectSocket = (socket: HibernatableSocket): Do.Subscriptions.ObjectSocket => ({
	send: (message) => Effect.sync(() => socket.send(message)),
	close: (code, reason) => Effect.sync(() => socket.close(code, reason)),
	serializeAttachment: (value) => socket.serializeAttachment(value),
	deserializeAttachment: <T>() => (socket.deserializeAttachment() ?? null) as T | null,
})

const socketsOf = (state: ObjectState): Do.Subscriptions.Sockets => ({
	accept: () =>
		Effect.sync(() => {
			const pair = new WebSocketPair()
			state.acceptWebSocket(pair[1])
			return [upgradeAnswer(pair[0]), objectSocket(pair[1])] as const
		}),
	all: () => Effect.sync(() => state.getWebSockets().map(objectSocket)),
})

/** The Worker's end of `listen`: each event the object's socket delivers, sent on as `{ tag, n }`. */
const listen = (env: Env, name: string, tag: string | null): Response => {
	const pair = new WebSocketPair()
	const client = pair[0]
	const server = pair[1]
	server.accept()
	const stub = objectNamed(env, `live:${name}`)
	const url = `http://object/live/${name}/socket${tag === null ? "" : `?tag=${encodeURIComponent(tag)}`}`
	const fiber = Effect.runFork(
		Do.Subscriptions.connect(liveLibrary, { url, fetch: (request) => stub.fetch(request) }).pipe(
			Stream.runForEach(({ event }) => Effect.sync(() => server.send(JSON.stringify({ tag: event.tag, n: event.payload.n })))),
			Effect.catchCause((cause) => Effect.sync(() => server.close(1011, truncated(Cause.pretty(cause)).slice(0, 120))))
		)
	)
	const stop = () => {
		Effect.runFork(Fiber.interrupt(fiber))
	}
	server.addEventListener("close", stop)
	server.addEventListener("error", stop)
	return upgradeAnswer(client)
}

// ---------------------------------------------------------------------------
// The object
// ---------------------------------------------------------------------------

/** The Durable Object: a case, a probe or a unit, by the route it is asked. */
export class Objects {
	private readonly instance = crypto.randomUUID()
	private unit: Promise<Context.Context<EventStore>> | undefined
	private hub: { readonly epoch: number; readonly unit: Promise<Context.Context<Store.Hub>>; readonly scope: Scope.Closeable } | undefined
	private live: Promise<{ readonly context: Context.Context<EventStore>; readonly bridge: Do.Subscriptions.Bridge }> | undefined

	constructor(private readonly state: ObjectState) {}

	/** The unit store of this object, built once an instance. */
	private unitStore(): Promise<Context.Context<EventStore>> {
		this.unit ??= Effect.runPromise(
			Layer.buildWithScope(Do.UnitStore.layer(counted, { storage: this.state.storage }), Scope.makeUnsafe())
		) as Promise<Context.Context<EventStore>>
		return this.unit
	}

	private async unitAnswer(route: string, request: Request): Promise<Response> {
		if (route === "instance") return json({ instance: this.instance })
		const context = await this.unitStore()
		const within = <A, E>(effect: Effect.Effect<A, E, EventStore>) => Effect.runPromiseExit(Effect.provide(effect, context))
		const store = EventStore.for(counted)
		if (route === "head") {
			const exit = await within(Effect.flatMap(store, (s) => s.captureContext({ all: everything })))
			return Exit.isSuccess(exit) ? json({ at: exit.value.at }) : json({ error: Cause.pretty(exit.cause) }, 500)
		}
		if (route === "events") {
			const exit = await within(Effect.flatMap(store, (s) => Stream.runCollect(s.query(everything))))
			return Exit.isSuccess(exit)
				? json({ events: Array.from(exit.value, (event) => ({ id: event.id, n: event.payload.n })) })
				: json({ error: Cause.pretty(exit.cause) }, 500)
		}
		const { n, at } = (await request.json()) as { n: number; at?: string }
		const exit = await within(
			Effect.gen(function* () {
				const s = yield* store
				const chain = DraftEventChain.make(counted).add({ tag: "Counted", payload: { n }, backlinks: {} })
				let options: Parameters<typeof s.append>[1]
				if (at !== undefined) {
					// A context that reads every event of the unit, as captured at `at`.
					const context = yield* s.captureContext({ all: everything })
					const validatedAgainst: typeof context = { ...context, at: at as typeof context.at }
					options = { validatedAgainst }
				}
				const result = yield* s.append(chain, options)
				return yield* s.count(everything, { upTo: result.position })
			})
		)
		if (Exit.isSuccess(exit)) return json({ stored: true, number: exit.value })
		const failure = Cause.findErrorOption(exit.cause)
		if (failure._tag === "Some" && (failure.value as { _tag?: string })._tag === "ContextChanged") {
			return json({ error: "ContextChanged" }, 409)
		}
		return json({ error: Cause.pretty(exit.cause) }, 500)
	}

	/** The hub's unit store, opened with `epoch` (the last one opened, or 1, without one); opened again when it changes. */
	private hubUnit(epoch: number | undefined): Promise<Context.Context<Store.Hub>> {
		const wanted = epoch ?? this.hub?.epoch ?? 1
		if (this.hub?.epoch !== wanted) {
			const previous = this.hub
			const scope = Scope.makeUnsafe()
			const unit = (previous === undefined ? Promise.resolve() : Effect.runPromise(Scope.close(previous.scope, Exit.void))).then(() =>
				Effect.runPromise(Layer.buildWithScope(Do.UnitStore.layer(library, { storage: this.state.storage, epoch: wanted }), scope))
			)
			this.hub = { epoch: wanted, unit, scope }
		}
		return this.hub.unit
	}

	private async hubAnswer(route: string, request: Request): Promise<Response> {
		if (route === "instance") return json({ instance: this.instance })
		const epoch = new URL(request.url).searchParams.get("epoch")
		const context = await this.hubUnit(epoch === null ? undefined : Number(epoch))
		if (route === "rpc") return Effect.runPromise(libraryHub.fetch(request).pipe(Effect.provide(context), Effect.provide(hubTokens)))
		const within = <A, E>(effect: Effect.Effect<A, E, Store.Hub>) => Effect.runPromiseExit(Effect.provide(effect, context))
		if (route === "quarantined") {
			const exit = await within(Effect.flatMap(QuarantineStore, (store) => store.list()))
			return Exit.isSuccess(exit)
				? json({ ids: exit.value.map((entry) => String(entry.event.id)) })
				: json({ error: Cause.pretty(exit.cause) }, 500)
		}
		const origin = decodeURIComponent(route.slice("ledger/".length))
		const exit = await within(Effect.flatMap(DeviceLedger, (ledger) => ledger.device(origin)))
		if (Exit.isFailure(exit)) return json({ error: Cause.pretty(exit.cause) }, 500)
		return json(exit.value._tag === "Some" ? { known: true, sequence: exit.value.value.sequence } : { known: false })
	}

	/** The library's unit of this object and the bridge over it, made once an instance, so again after an eviction. */
	private liveUnit() {
		const state = this.state
		this.live ??= Effect.runPromise(
			Effect.gen(function* () {
				const scope = Scope.makeUnsafe()
				const context = yield* Layer.buildWithScope(Do.UnitStore.layer(liveLibrary, { storage: state.storage }), scope)
				const bridge = yield* Do.Subscriptions.make(liveLibrary, {
					sockets: socketsOf(state),
					// A test convenience: `?tag=` stands for an identity the Worker has checked. An application never takes a
					// filter from the client; it reads the caller it authenticated and answers what that caller may see.
					filter: (request) => {
						const tag = new URL(request.url).searchParams.get("tag")
						return Effect.succeed(isLiveTag(tag) ? liveKit.Filter.tag(tag) : liveKit.Filter.tag(...liveTags))
					},
				}).pipe(Effect.provide(context), Scope.provide(scope))
				return { context: context as Context.Context<EventStore>, bridge }
			})
		)
		return this.live
	}

	/** The socket upgrades this object accepted, kept in its storage. */
	private upgrades(add: number): number {
		const sql = this.state.storage.sql
		sql.exec("CREATE TABLE IF NOT EXISTS harness_upgrades (id INTEGER PRIMARY KEY, n INTEGER NOT NULL)")
		if (add > 0) sql.exec("INSERT INTO harness_upgrades (id, n) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET n = n + ?", add, add)
		const row = sql.exec("SELECT n FROM harness_upgrades WHERE id = 1").toArray()[0] as { n?: number } | undefined
		return row?.n ?? 0
	}

	private async liveAnswer(route: string, request: Request): Promise<Response> {
		if (route === "instance") return json({ instance: this.instance })
		if (route === "upgrades") return json({ upgrades: this.upgrades(0) })
		const { context, bridge } = await this.liveUnit()
		if (route === "socket") {
			const answer = await Effect.runPromise(bridge.fetch(request))
			if (answer.status === 101) this.upgrades(1)
			return answer
		}
		const { tag, n } = (await request.json()) as { tag: LiveTag; n: number }
		const exit = await Effect.runPromiseExit(
			Effect.flatMap(EventStore.for(liveLibrary), (store) =>
				store.append(DraftEventChain.make(liveLibrary).add({ tag, payload: { n }, backlinks: {} }))
			).pipe(Effect.provide(context))
		)
		return Exit.isSuccess(exit) ? json({ stored: true }) : json({ error: Cause.pretty(exit.cause) }, 500)
	}

	async webSocketMessage(socket: HibernatableSocket, message: string | ArrayBuffer): Promise<void> {
		const { bridge } = await this.liveUnit()
		await Effect.runPromise(bridge.message(objectSocket(socket), message))
	}

	async webSocketClose(socket: HibernatableSocket): Promise<void> {
		const { bridge } = await this.liveUnit()
		await Effect.runPromise(bridge.close(objectSocket(socket)))
	}

	async webSocketError(socket: HibernatableSocket): Promise<void> {
		await this.webSocketClose(socket)
	}

	async fetch(request: Request): Promise<Response> {
		const { pathname } = new URL(request.url)
		const live = liveRoute.exec(pathname)
		if (live !== null) return this.liveAnswer(live[2]!, request)
		const unit = unitRoute.exec(pathname)
		if (unit !== null) return this.unitAnswer(unit[2]!, request)
		const hub = hubRoute.exec(pathname)
		if (hub !== null) return this.hubAnswer(hub[2]!, request)
		if (pathname === "/case") {
			const { subject, index } = (await request.json()) as { subject: Subject; index: number }
			const c = casesOf(subject)[index]!
			const object = caseObject(this.state.storage)
			const outcome = await run(c, (effect) => Effect.provideService(effect, CaseObject, object.service))
			if (object.state.needsTwo) return json({ state: "skipped", message: needsTwoObjects })
			return json(outcome.passed ? { state: "passed" } : { state: "failed", message: truncated(outcome.message) })
		}
		if (pathname === "/probe") {
			const { index } = (await request.json()) as { index: number }
			const probe = probes[index]!
			return json({ name: probe.name, verdict: await verdictOf(probe, this.state.storage) })
		}
		if (pathname === "/wide") return json(await wideOn(this.state.storage))
		return json({ error: `no route ${pathname}` }, 404)
	}
}

// ---------------------------------------------------------------------------
// The Worker
// ---------------------------------------------------------------------------

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url)
		try {
			if (pathname === "/ready") return json({ ready: true })
			const live = liveRoute.exec(pathname)
			if (live !== null && live[2] === "listen") {
				if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "expected a WebSocket upgrade" }, 426)
				return listen(env, live[1]!, new URL(request.url).searchParams.get("tag"))
			}
			if (live !== null) {
				return await objectNamed(env, `live:${live[1]!}`).fetch(request.url, {
					method: request.method,
					headers: request.headers,
					...(request.method === "GET" ? {} : { body: await request.text() }),
				})
			}
			if (pathname.startsWith("/unit/") || pathname.startsWith("/hub/")) {
				const [, kind, name] = pathname.split("/")
				return await objectNamed(env, `${kind!}:${name!}`).fetch(request.url, {
					method: request.method,
					headers: request.headers,
					...(request.method === "GET" ? {} : { body: await request.text() }),
				})
			}
			if (pathname === "/conformance" && request.method === "POST") {
				const { subject } = (await request.json()) as { subject: unknown }
				if (!isSubject(subject)) return json({ error: `no subject ${String(subject)}` }, 400)
				return json(await conformance(env, subject))
			}
			const run = crypto.randomUUID()
			if (pathname === "/probes" && request.method === "POST") {
				const verdicts = []
				for (const index of probes.keys()) {
					verdicts.push(await (await post(objectNamed(env, `probe:${run}:${index}`), "/probe", { index })).json())
				}
				return json({ verdicts })
			}
			if (pathname === "/wide" && request.method === "POST") {
				return await objectNamed(env, `wide:${run}`).fetch("http://object/wide", { method: "POST" })
			}
			return json({ error: `no route ${pathname}` }, 404)
		} catch (error) {
			return json({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) }, 500)
		}
	},
}
