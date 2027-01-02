/**
 * #218 (C08): a unit's events over WebSockets. The object's side is `Subscriptions.make`, the client's
 * `Subscriptions.connect`, both of `@causalog/do`'s root entry. A socket carries events, and the application's server
 * code (`filter`) chooses which events each connection may see (Q-2). What these tests ask of them:
 *
 * ```text
 * Subscriptions.make(registry, { sockets, filter }): Effect<Bridge, never, EventStore | Scope>
 *   sockets   the object's sockets, shaped like Alchemy's ObjectState.sockets (below): accept() takes the current
 *             request's upgrade, all() lists the sockets the object holds (after an eviction too, with their
 *             attachments)
 *   filter    (request: Request) => Effect<FilterExpr | Response>: the events this connection may see, asked with the
 *             upgrade request; a Response refuses the upgrade with it
 *   made on the unit's store, once each time the object wakes; it goes on serving the sockets the object still holds
 *
 * Bridge
 *   fetch(request): Effect<Response>           the upgrade, as the object's fetch receives it
 *   message(socket, message): Effect<void>     a client's message, as the object's webSocketMessage receives it
 *   close(socket): Effect<void>                a socket that closed, as webSocketClose or webSocketError
 *
 * Sockets (the port)                           ObjectSocket (the object's end)
 *   accept(): Effect<readonly [Response, ObjectSocket]>   send(message: string): Effect<void>
 *   all(): Effect<ReadonlyArray<ObjectSocket>>            close(code: number, reason: string): Effect<void>
 *                                                         serializeAttachment(value: unknown): void
 *                                                         deserializeAttachment<T>(): T | null
 *
 * Subscriptions.connect(registry, { url, from?, fetch? }): Stream<Delivered<StoredEvent>, E>
 *   url       the object's socket route
 *   from      a position the client was given with an event; without it, from the beginning
 *   fetch     how a Worker reaches the object (a stub's fetch): the upgrade request goes through it, and the socket is
 *             the answer's `webSocket` (accepted with accept()); without it, `new WebSocket(url)`, as in a browser
 *
 * On the wire: each message either way is one JSON text, an object whose `v` is the protocol's version. A message
 * of the object's that carries events has `events`, an array of one element per event. The object sends a page of
 * the backlog only when the client asks for it; an event stored once the client has caught up is sent as it is
 * stored, one message a commit.
 * ```
 *
 * The sockets here are an in-process pair: the object's end is what the port accepted, the client's is the answer's
 * `webSocket`, a WebSocket as a Worker holds one (`accept()`, `send`, `close`, `message` and `close` events). Every
 * message either way is recorded, so a test counts them.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Fiber, Layer, Schema as S, Scope, Stream } from "effect"

import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox } from "causalog/sync-ports"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { Delivered, FilterExpr, Position, Store } from "causalog/store"
import type { FetchEventResponse } from "causalog/sync-ports"

// ---------------------------------------------------------------------------
// The library
// ---------------------------------------------------------------------------

const library = Registry.define({
	Library: {
		BookAdded: { payload: { n: S.Number }, oneFactPer: ["n"] },
		MemberJoined: { payload: { n: S.Number }, oneFactPer: ["n"] },
		FineCharged: { payload: { n: S.Number }, oneFactPer: ["n"] },
		CoverScanned: { payload: { n: S.Number, image: S.String }, oneFactPer: ["n"] },
	},
})
const kit = Model.kit(library)

type Tag = "BookAdded" | "MemberJoined" | "FineCharged"
const tags: ReadonlyArray<Tag> = ["BookAdded", "MemberJoined", "FineCharged"]

const everything = kit.Filter.tag("BookAdded", "MemberJoined", "FineCharged", "CoverScanned")

/** Appends one event of `tag` carrying `n`, as one commit. */
const appendOne = (tag: Tag, n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(library).add({ tag, payload: { n }, backlinks: {} }))
	)

/** Appends the events `[tag, n]`, as one commit. */
const appendChain = (events: ReadonlyArray<readonly [Tag, number]>) =>
	Effect.flatMap(EventStore, (store) => {
		let chain = DraftEventChain.make(library) as ReturnType<typeof DraftEventChain.make<typeof library>>
		for (const [tag, n] of events) chain = chain.add({ tag, payload: { n }, backlinks: {} }) as typeof chain
		return store.append(chain)
	})

/** A new, empty object's storage, closed when the scope closes. */
const freshStorage = Effect.acquireRelease(
	Effect.sync(() => DurableObjectStorage.make()),
	(storage) => Effect.sync(() => storage.close())
)

/** The unit store of `storage`, built in the scope. */
const unitOn = (storage: Do.DurableObjectStorage) =>
	Effect.flatMap(Scope.Scope, (scope) => Layer.buildWithScope(Do.UnitStore.layer(library, { storage }), scope))

/** What `subscribe` delivers from `from` up to the event `until`, the stream this suite compares with. */
const subscribed = (filter: FilterExpr<typeof library>, options: { readonly from?: Position; readonly until: string }) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.flatMap(
			store.subscribe(filter, { ...(options.from === undefined ? {} : { from: options.from }), until: options.until }),
			Stream.runCollect
		)
	).pipe(Effect.scoped, Effect.map((chunk) => Array.from(chunk) as ReadonlyArray<Delivered<unknown>>))

/** An event as both sides compare it: its value and the position after it. */
const shape = (delivered: Delivered<unknown>) => {
	const event = delivered.event as {
		readonly id: string
		readonly tag: string
		readonly payload: unknown
		readonly backlinks: unknown
		readonly occurredAt: DateTime.DateTime
	}
	return {
		id: String(event.id),
		tag: event.tag,
		payload: event.payload,
		backlinks: event.backlinks,
		occurredAt: DateTime.formatIso(DateTime.toUtc(event.occurredAt)),
		position: String(delivered.position),
	}
}

const payloadN = (delivered: Delivered<unknown>) => (delivered.event as { readonly payload: { readonly n: number } }).payload.n
const tagOf = (delivered: Delivered<unknown>) => (delivered.event as { readonly tag: string }).tag

// ---------------------------------------------------------------------------
// An in-process pair of sockets
// ---------------------------------------------------------------------------

/** The object's end of a socket, as the port hands it to the bridge. */
interface ObjectSocket {
	send(message: string): Effect.Effect<void>
	close(code: number, reason: string): Effect.Effect<void>
	serializeAttachment(value: unknown): void
	deserializeAttachment<T>(): T | null
}

/** What the bridge does with a socket's traffic: the part of `Bridge` the pair calls. */
interface BridgeCalls {
	readonly message: (socket: ObjectSocket, message: string) => Effect.Effect<void, unknown>
	readonly close: (socket: ObjectSocket) => Effect.Effect<void, unknown>
}

/** What `Subscriptions.make` gives: the bridge, made on the unit's store in a scope. */
type Making = Effect.Effect<Bridge, unknown, Store.Hub | Scope.Scope>

/** The object's side, as `Subscriptions.make` gives it (the header's `Bridge`). */
interface Bridge extends BridgeCalls {
	readonly fetch: (request: Request) => Effect.Effect<Response, unknown>
}

/** The bridge the pairs of one object call, set once it is made. */
interface Link {
	bridge: BridgeCalls | undefined
}

/** The number of events a message of the object's carries (0 for one that is not JSON or carries none). */
const eventsIn = (message: string): number => {
	try {
		const parsed = JSON.parse(message) as { readonly events?: unknown }
		return Array.isArray(parsed.events) ? parsed.events.length : 0
	} catch {
		return 0
	}
}

const closeEvent = (code: number, reason: string) => Object.assign(new Event("close"), { code, reason, wasClean: code !== 1006 })

/** The client's end, a WebSocket as a Worker holds one. */
class ClientEnd extends EventTarget {
	readyState = 0
	binaryType = "blob"
	constructor(private readonly pair: Pair) {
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

/** One socket: both ends, what crossed, and the network between them. */
class Pair {
	/** Every message the object sent, in order. */
	readonly sent: Array<string> = []
	/** Every message of the client's the object received, in order. */
	readonly received: Array<string> = []
	/** Events in the messages that reached the client. */
	eventsDelivered = 0
	/** Once the client has this many events, the object's messages that carry events are lost on the way. */
	deliverEvents = Number.POSITIVE_INFINITY
	/** The object's send throws. */
	sendThrows = false
	/** What the client's messages become on the way to the object. */
	rewrite: (message: string) => string = (message) => message
	/** Called with each message as the object sends it. */
	onSend: ((message: string) => void) | undefined
	/** The object closed the socket, with this code and reason. */
	closedByObject: { readonly code: number; readonly reason: string } | undefined
	open = true
	private attachment: unknown = null
	private toObject: Promise<void> = Promise.resolve()
	readonly client = new ClientEnd(this)
	readonly server: ObjectSocket
	/** The answer to the upgrade, as Cloudflare's: status 101, the client's end in `webSocket`. */
	readonly response: Response

	constructor(private readonly link: Link) {
		this.server = {
			send: (message) =>
				Effect.sync(() => {
					if (this.sendThrows) throw new Error("the library desk's socket is gone")
					if (!this.open) return
					this.sent.push(message)
					this.onSend?.(message)
					queueMicrotask(() => this.deliver(message))
				}),
			close: (code, reason) =>
				Effect.sync(() => {
					this.closedByObject = { code, reason }
					this.shut(code, reason)
				}),
			serializeAttachment: (value) => {
				const bytes = new TextEncoder().encode(JSON.stringify(value) ?? "").length
				if (bytes > 16_384) throw new RangeError(`the attachment is ${bytes} bytes, over 16,384`)
				this.attachment = structuredClone(value)
			},
			deserializeAttachment: <T>() => (this.attachment === null ? null : (structuredClone(this.attachment) as T)),
		}
		this.response = {
			status: 101,
			statusText: "Switching Protocols",
			ok: false,
			headers: new Headers(),
			body: null,
			webSocket: this.client,
			text: () => Promise.resolve(""),
		} as unknown as Response
	}

	private deliver(message: string) {
		if (!this.open) return
		const n = eventsIn(message)
		if (n > 0 && this.eventsDelivered >= this.deliverEvents) return
		this.eventsDelivered += n
		this.client.dispatchEvent(new MessageEvent("message", { data: message }))
	}

	private shut(code: number, reason: string) {
		if (!this.open) return
		this.open = false
		this.client.readyState = 3
		queueMicrotask(() => this.client.dispatchEvent(closeEvent(code, reason)))
	}

	private toBridge(call: (bridge: BridgeCalls) => Effect.Effect<void, unknown>) {
		this.toObject = this.toObject.then(() =>
			this.link.bridge === undefined ? undefined : Effect.runPromise(Effect.ignore(call(this.link.bridge)))
		)
	}

	fromClient(data: string) {
		if (!this.open) return
		const message = this.rewrite(data)
		this.received.push(message)
		this.toBridge((bridge) => bridge.message(this.server, message))
	}

	closeFromClient(code: number, reason: string) {
		if (!this.open) return
		this.shut(code, reason)
		this.toBridge((bridge) => bridge.close(this.server))
	}

	/** The network drops: whatever is on its way is lost, and both ends see the socket closed abnormally. */
	cut() {
		if (!this.open) return
		this.shut(1006, "")
		this.toBridge((bridge) => bridge.close(this.server))
	}

	/** The messages the object sent that carry events. */
	get eventMessages(): ReadonlyArray<string> {
		return this.sent.filter((message) => eventsIn(message) > 0)
	}
}

/** The object's sockets: the port the bridge is made with, and every pair it accepted. */
const socketsPort = (link: Link, onAccept?: (pair: Pair) => void) => {
	const pairs: Array<Pair> = []
	const port = {
		accept: () =>
			Effect.sync(() => {
				const pair = new Pair(link)
				pairs.push(pair)
				onAccept?.(pair)
				return [pair.response, pair.server] as const
			}),
		all: () => Effect.sync(() => pairs.filter((pair) => pair.open).map((pair) => pair.server)),
	}
	return { port, pairs }
}

/** The object's route, as a client is given it. */
const url = "http://library.test/live"

/** A Worker's way to the object: the upgrade, with the desk's header the Worker adds, to the bridge's fetch. */
const viaWorker =
	(bridge: Bridge, desk?: string, seen?: Array<Request>) =>
	(request: Request): Promise<Response> => {
		const headers = new Headers(request.headers)
		if (desk !== undefined) headers.set("x-library-desk", desk)
		const upgrade = new Request(request, { headers })
		seen?.push(upgrade)
		return Effect.runPromise(bridge.fetch(upgrade))
	}

/** A client stream run in the background: what it delivered so far, and how it ended. */
const listen = <A, E>(stream: Stream.Stream<A, E>) =>
	Effect.gen(function* () {
		const got: Array<A> = []
		const fiber = yield* Effect.forkScoped(Stream.runForEach(stream, (a) => Effect.sync(() => got.push(a))))
		return { got, fiber }
	})

/** Waits, on the live clock, until `condition` holds; fails naming `what` after `ms`. */
const eventually = (what: string, condition: () => boolean, ms = 10_000) =>
	Effect.gen(function* () {
		const until = Date.now() + ms
		while (!condition()) {
			if (Date.now() > until) return yield* Effect.die(new Error(`not within ${ms} ms: ${what}`))
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 2)))
		}
	})

/** Waits until no socket of `pairs` has been sent anything for 50 ms; at most 5 seconds. */
const quiet = (pairs: ReadonlyArray<Pair>) =>
	Effect.gen(function* () {
		const until = Date.now() + 5_000
		let last = -1
		while (Date.now() < until) {
			const now = pairs.reduce((sum, pair) => sum + pair.sent.length + pair.received.length, 0)
			if (now === last) return
			last = now
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
		}
	})

/** Runs a test's program on the live clock, its scope closed at the end. */
const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(program))

/** The desks of the library, as the application's filter reads them from the upgrade request. */
const byDesk = (seen?: Array<Request>) => (request: Request) =>
	Effect.sync((): FilterExpr<typeof library> | Response => {
		seen?.push(request)
		switch (request.headers.get("x-library-desk")) {
			case "books":
				return kit.Filter.tag("BookAdded")
			case "members":
				return kit.Filter.tag("MemberJoined")
			case "front":
				return everything
			case "banned":
				return new Response("this card is suspended", { status: 403 })
			case "catalogue":
				// A filter of 2,000 conditions: far more than a socket's attachment keeps.
				return kit.Filter.tag("BookAdded").wherePredicate({
					or: Array.from({ length: 2_000 }, (_, j) => ({ "==": [{ var: "n" }, 100_000 + j] })),
				} as never)
			default:
				return new Response("sign in at the desk first", { status: 401 })
		}
	})

/** A random number source, seeded, so a failing history can be run again. */
const seeded = (seed: number) => {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
	}
}

/** A book from a device, as a hub receives it: its id its content address. */
const bookFromDevice = (n: number): FetchEventResponse => {
	const occurredAt = DateTime.makeUnsafe(Date.UTC(2027, 0, 1) + n)
	const payload = { n }
	const id = hashEvent({ tag: "BookAdded", payload, occurredAt, backlinks: {} })
	return { id, tag: "BookAdded", payload, backlinks: {}, occurredAt, persistedAt: occurredAt } as FetchEventResponse
}

describe("#218: the unit's events over WebSockets", () => {
	it.fails(
		"#218: a client that lost its connection goes on from the last event it has",
		() =>
			run(
				Effect.gen(function* () {
					const storage = yield* freshStorage
					const unit = yield* unitOn(storage)
					const within = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, unit)
					const link: Link = { bridge: undefined }
					// Set by the second set: what a socket is given as the port accepts it.
					let onAccept: ((pair: Pair) => void) | undefined
					const { port, pairs } = socketsPort(link, (pair) => onAccept?.(pair))
					// @ts-expect-error #218: not built yet
					const making: Making = Do.Subscriptions.make(library, { sockets: port, filter: byDesk() })
					const bridge = yield* within(making)
					link.bridge = bridge
					// @ts-expect-error #218: not built yet
					const connect = (options: { readonly from?: Position }): Stream.Stream<Delivered<unknown>, unknown> => Do.Subscriptions.connect(library, { url, fetch: viaWorker(bridge, "front"), ...options })

					// First set: cut while 10 events are being sent, after the client received 4.
					const first = yield* listen(connect({}))
					yield* eventually("the first socket is open", () => pairs.length === 1)
					const pair = pairs[0]!
					pair.deliverEvents = 4
					for (let n = 1; n <= 10; n++) {
						yield* within(appendOne("BookAdded", n))
						// One at a time: each event goes out in its own message before the next is stored.
						yield* eventually(`event ${n} sent`, () => pair.eventMessages.length === n)
					}
					yield* eventually("the client has 4 events", () => first.got.length === 4)
					pair.cut()
					yield* Fiber.await(first.fiber)
					expect(first.got.map(payloadN)).toEqual([1, 2, 3, 4])
					expect(pair.eventMessages).toHaveLength(10)

					// From the client's own last position: the other 6, each once, in order, then live ones.
					const again = yield* listen(connect({ from: first.got.at(-1)!.position }))
					yield* eventually("the other 6", () => again.got.length >= 6)
					yield* within(appendOne("BookAdded", 11))
					yield* within(appendOne("MemberJoined", 12))
					yield* eventually("the live ones", () => again.got.length >= 8)
					expect(again.got.map(payloadN)).toEqual([5, 6, 7, 8, 9, 10, 11, 12])
					const whole = [...first.got, ...again.got].map(shape)
					const expected = (yield* within(subscribed(everything, { until: whole.at(-1)!.id }))).map(shape)
					expect(whole).toEqual(expected)

					// Second set: cut before its first message; without a position, from the beginning. The network drops as
					// the object sends its first message, so the backlog page is lost on the way, however fast it is sent.
					const before = pairs.length
					onAccept = (pair) => {
						pair.deliverEvents = 0
						pair.onSend = () => pair.cut()
					}
					const early = yield* listen(connect({}))
					yield* eventually("the second socket is open", () => pairs.length === before + 1)
					onAccept = undefined
					const lost = pairs[before]!
					yield* Fiber.await(early.fiber)
					expect(lost.open).toBe(false)
					expect(early.got).toEqual([])
					const fresh = yield* listen(connect({}))
					yield* eventually("all 12", () => fresh.got.length >= 12)
					yield* within(appendOne("FineCharged", 13))
					yield* eventually("and the live one", () => fresh.got.length >= 13)
					expect(fresh.got.map(payloadN)).toEqual(Array.from({ length: 13 }, (_, i) => i + 1))

					// A position another store instance issued is refused.
					const other = yield* unitOn(yield* freshStorage)
					const elsewhere = yield* Effect.provide(appendOne("BookAdded", 1), other)
					const foreign = (yield* Effect.provide(subscribed(everything, { until: String(elsewhere.all[0]) }), other))[0]!.position
					const refused = yield* Effect.exit(Stream.runCollect(connect({ from: foreign })))
					expect(Exit.isFailure(refused)).toBe(true)
					const failure = Exit.isFailure(refused) ? Cause.findErrorOption(refused.cause) : undefined
					expect(failure?._tag === "Some" && (failure.value as { readonly _tag?: string })._tag).toBe(
						"PositionFromAnotherInstance"
					)
				})
			),
		30_000
	)

	it.fails(
		"#218: a long backlog arrives in pages the client asks for",
		() =>
			run(
				Effect.gen(function* () {
					const storage = yield* freshStorage
					const unit = yield* unitOn(storage)
					const within = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, unit)

					// 5,000 events behind: 4,999 in commits of 100 and one cover of 1.2 MiB, alone in the middle.
					let n = 0
					for (let commit = 0; commit < 50; commit++) {
						const size = commit === 25 ? 99 : 100
						yield* within(appendChain(Array.from({ length: size }, () => [tags[n % 3]!, ++n] as const)))
						if (commit === 25) {
							yield* within(
								Effect.flatMap(EventStore, (store) =>
									store.append(
										DraftEventChain.make(library).add({
											tag: "CoverScanned",
											payload: { n: ++n, image: "c".repeat(1_200_000) },
											backlinks: {},
										})
									)
								)
							)
						}
					}
					expect(n).toBe(5_000)

					// The object never has more than one page of the backlog the client has not answered.
					const unanswered: Array<number> = []
					let carried = 0
					const watch = (pair: Pair) => {
						pair.onSend = (message) => {
							const events = eventsIn(message)
							if (events > 0 && carried < 5_000) unanswered.push(pair.eventMessages.length - pair.received.length)
							carried += events
						}
					}
					const link: Link = { bridge: undefined }
					const { port, pairs } = socketsPort(link, watch)
					// @ts-expect-error #218: not built yet
					const making: Making = Do.Subscriptions.make(library, { sockets: port, filter: byDesk() })
					const bridge = yield* within(making)
					link.bridge = bridge

					// A client that reads slowly: it stops a moment after every 50 events.
					const got: Array<Delivered<unknown>> = []
					// @ts-expect-error #218: not built yet
					const source: Stream.Stream<Delivered<unknown>, unknown> = Do.Subscriptions.connect(library, { url, fetch: viaWorker(bridge, "front") })
					const stream = Stream.tap(
						source,
						(delivered) =>
							Effect.gen(function* () {
								got.push(delivered)
								if (got.length % 50 === 0) yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
							})
					)
					const fiber = yield* Effect.forkScoped(Stream.runDrain(stream))
					yield* eventually("the socket is open", () => pairs.length === 1)

					// An event appended meanwhile comes after the 5,000, once.
					yield* eventually("the first page", () => got.length >= 1, 20_000)
					const meanwhile = yield* within(appendOne("BookAdded", 9_999))
					yield* eventually("all 5,001", () => got.length >= 5_001, 50_000)
					yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
					yield* Fiber.interrupt(fiber)

					const expected = (yield* within(subscribed(everything, { until: String(meanwhile.all[0]) }))).map(shape)
					expect(expected).toHaveLength(5_001)
					expect(got.map(shape)).toEqual(expected)
					expect(got.filter((d) => payloadN(d) === 9_999)).toHaveLength(1)

					// Pages of at most 200 events or 1 MiB; an event larger than that goes alone.
					const pages = pairs[0]!.eventMessages
					expect(pages.length).toBeGreaterThanOrEqual(25)
					for (const page of pages) {
						const events = eventsIn(page)
						expect(events).toBeLessThanOrEqual(200)
						if (events > 1) expect(new TextEncoder().encode(page).length).toBeLessThanOrEqual(1_048_576)
					}
					const cover = pages.filter((page) => page.includes("c".repeat(1_000)))
					expect(cover).toHaveLength(1)
					expect(eventsIn(cover[0]!)).toBe(1)
					expect(unanswered.length).toBeGreaterThan(0)
					expect(Math.max(...unanswered)).toBeLessThanOrEqual(1)
				})
			),
		60_000
	)

	it.fails(
		"#218: the application decides what each socket may see",
		() =>
			run(
				Effect.gen(function* () {
					const storage = yield* freshStorage
					const unit = yield* unitOn(storage)
					const within = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, unit)
					const link: Link = { bridge: undefined }
					// Whatever the client's own messages say: from the first, each asks for every event.
					const { port, pairs } = socketsPort(link, (pair) => {
						pair.rewrite = (message) => {
							const parsed = JSON.parse(message) as Record<string, unknown>
							return JSON.stringify({ ...parsed, filter: "everything", tags: ["MemberJoined", "FineCharged"], tag: "MemberJoined" })
						}
					})
					const asked: Array<Request> = []
					// @ts-expect-error #218: not built yet
					const making: Making = Do.Subscriptions.make(library, { sockets: port, filter: byDesk(asked) })
					const bridge = yield* within(making)
					link.bridge = bridge
					// @ts-expect-error #218: not built yet
					const connect = (desk: string | undefined, sent: Array<Request>): Stream.Stream<Delivered<unknown>, unknown> => Do.Subscriptions.connect(library, { url, fetch: viaWorker(bridge, desk, sent) })

					// The filter is asked with the upgrade request, and answers the books desk the books alone.
					const sent: Array<Request> = []
					const books = yield* listen(connect("books", sent))
					yield* eventually("the books socket is open", () => pairs.length === 1)
					expect(sent).toHaveLength(1)
					expect(asked).toContain(sent[0])
					yield* within(appendOne("BookAdded", 1))
					yield* within(appendOne("MemberJoined", 2))
					yield* within(appendOne("FineCharged", 3))
					yield* within(appendChain([["MemberJoined", 4], ["BookAdded", 5], ["FineCharged", 6]]))
					yield* within(appendOne("BookAdded", 7))
					yield* eventually("the three books", () => books.got.length >= 3)
					yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))
					expect(books.got.map((d) => [tagOf(d), payloadN(d)])).toEqual([
						["BookAdded", 1],
						["BookAdded", 5],
						["BookAdded", 7],
					])
					// The object had the rewritten messages, the first among them.
					expect(pairs[0]!.received.length).toBeGreaterThan(0)
					for (const message of pairs[0]!.received) expect(message).toContain('"filter":"everything"')

					// A filter that refuses answers the upgrade with its status, and no socket is accepted.
					for (const [desk, status] of [
						[undefined, 401],
						["banned", 403],
					] as const) {
						const headers = new Headers({ upgrade: "websocket" })
						if (desk !== undefined) headers.set("x-library-desk", desk)
						const accepted = pairs.length
						const answer: Response = yield* bridge.fetch(new Request(url, { headers }))
						expect(answer.status, desk ?? "no desk").toBe(status)
						expect(pairs.length, desk ?? "no desk").toBe(accepted)
					}

					// A filter too large to keep with a socket is refused when it connects, naming the size.
					const open = pairs.filter((pair) => pair.open).length
					const tooLarge = yield* Effect.exit(Stream.runCollect(connect("catalogue", [])))
					expect(Exit.isFailure(tooLarge)).toBe(true)
					expect(Exit.isFailure(tooLarge) ? Cause.pretty(tooLarge.cause) : "").toMatch(/16,?384/)
					expect(pairs.filter((pair) => pair.open).length).toBe(open)
				})
			),
		30_000
	)

	it.fails(
		"#218: one commit reaches every matching socket, and a broken one harms no other",
		() =>
			run(
				Effect.gen(function* () {
					const storage = yield* freshStorage
					const unit = yield* unitOn(storage)
					const within = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, unit)
					const link: Link = { bridge: undefined }
					const { port, pairs } = socketsPort(link)
					// @ts-expect-error #218: not built yet
					const making: Making = Do.Subscriptions.make(library, { sockets: port, filter: byDesk() })
					const bridge = yield* within(making)
					link.bridge = bridge
					// @ts-expect-error #218: not built yet
					const connect = (desk: string): Stream.Stream<Delivered<unknown>, unknown> => Do.Subscriptions.connect(library, { url, fetch: viaWorker(bridge, desk) })

					// 50 sockets: 25 at the books desk, 25 at the members desk.
					const clients: Array<{ readonly desk: string; readonly got: Array<Delivered<unknown>> }> = []
					for (let i = 0; i < 50; i++) {
						const desk = i % 2 === 0 ? "books" : "members"
						clients.push({ desk, got: (yield* listen(connect(desk))).got })
					}
					yield* eventually("50 sockets open", () => pairs.length === 50)
					const booksPairs = pairs.filter((_, i) => clients[i]!.desk === "books")
					const membersPairs = pairs.filter((_, i) => clients[i]!.desk === "members")
					// Every message each socket is sent, counted from once the connections are quiet.
					yield* quiet(pairs)
					const before = new Map(pairs.map((pair) => [pair, pair.sent.length]))
					const messagesTo = (group: ReadonlyArray<Pair>) => group.map((pair) => pair.sent.length - before.get(pair)!)

					// One append: one message to each of the 25 books sockets and none to the members sockets; then theirs.
					yield* within(appendOne("BookAdded", 1))
					yield* eventually("each books socket has one message", () => messagesTo(booksPairs).every((m) => m === 1))
					expect(messagesTo(membersPairs)).toEqual(Array.from({ length: 25 }, () => 0))
					yield* within(appendOne("MemberJoined", 2))
					yield* eventually("each members socket has one message", () => messagesTo(membersPairs).every((m) => m === 1))
					expect(messagesTo(booksPairs)).toEqual(Array.from({ length: 25 }, () => 1))
					for (const pair of membersPairs) expect(pair.sent.slice(before.get(pair)!).join("\n")).not.toContain('"BookAdded"')
					yield* eventually("every client has its event", () => clients.every((c) => c.got.length === 1))
					for (const client of clients) {
						expect(client.got.map(tagOf)).toEqual([client.desk === "books" ? "BookAdded" : "MemberJoined"])
					}

					// Events from a device are sent the same way.
					const fromDevice = bookFromDevice(3)
					yield* within(Effect.flatMap(SyncInbox, (inbox) => inbox.insertReplicatedEvents([fromDevice])))
					yield* eventually("each books socket has the device's book", () => messagesTo(booksPairs).every((m) => m === 2))
					yield* eventually("each books client has it", () =>
						clients.filter((c) => c.desk === "books").every((c) => c.got.length === 2)
					)
					for (const client of clients.filter((c) => c.desk === "books")) {
						expect(String((client.got[1]!.event as { readonly id: string }).id)).toBe(String(fromDevice.id))
					}

					// A socket whose send throws is closed; the other 24 get the event, and the append succeeds.
					const broken = booksPairs[0]!
					broken.sendThrows = true
					const stored = yield* Effect.exit(within(appendOne("BookAdded", 4)))
					expect(Exit.isSuccess(stored)).toBe(true)
					yield* eventually("the other 24 have it", () => messagesTo(booksPairs.slice(1)).every((m) => m === 3))
					yield* eventually("the broken socket is closed", () => broken.closedByObject !== undefined)
					expect(broken.open).toBe(false)
					expect(messagesTo(membersPairs)).toEqual(Array.from({ length: 25 }, () => 1))

					// With no socket open, an append runs no statement beyond its own.
					const statementsOfAppend = (withBridge: boolean) =>
						Effect.gen(function* () {
							const counted = yield* freshStorage
							const exec = counted.sql.exec.bind(counted.sql)
							let statements = 0
							;(counted.sql as { exec: typeof exec }).exec = ((query: string, ...bindings: Array<unknown>) => {
								statements++
								return exec(query, ...bindings)
							}) as typeof exec
							const quiet = yield* unitOn(counted)
							if (withBridge) {
								const none = socketsPort({ bridge: undefined })
								// @ts-expect-error #218: not built yet
								const making: Making = Do.Subscriptions.make(library, { sockets: none.port, filter: byDesk() })
								yield* Effect.provide(making, quiet)
							}
							yield* Effect.provide(appendOne("BookAdded", 1), quiet)
							statements = 0
							yield* Effect.provide(appendOne("BookAdded", 2), quiet)
							return statements
						})
					const alone = yield* statementsOfAppend(false)
					const bridged = yield* statementsOfAppend(true)
					expect(alone).toBeGreaterThan(0)
					expect(bridged).toBe(alone)
				})
			),
		30_000
	)

	it.fails(
		"#218: events received over a socket equal the events subscribe gives",
		() =>
			run(
				Effect.gen(function* () {
					// A Worker calling the object has no browser: nothing here may reach for one.
					const browser = globalThis.WebSocket
					yield* Effect.acquireRelease(
						Effect.sync(() => {
							;(globalThis as { WebSocket?: unknown }).WebSocket = class {
								constructor() {
									throw new Error("no browser here: a Worker calls the object through its fetch")
								}
							}
						}),
						() =>
							Effect.sync(() => {
								;(globalThis as { WebSocket?: unknown }).WebSocket = browser
							})
					)

					for (let history = 0; history < 30; history++) {
						const random = seeded(218_000 + history)
						const storage = yield* freshStorage
						const unit = yield* unitOn(storage)
						const within = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, unit)

						// A random history: up to 12 commits of up to 8 events of the three tags.
						let n = 0
						const commits = 1 + Math.floor(random() * 12)
						for (let c = 0; c < commits; c++) {
							const size = 1 + Math.floor(random() * 8)
							yield* within(appendChain(Array.from({ length: size }, () => [tags[Math.floor(random() * 3)]!, ++n] as const)))
						}
						// A random filter of one to three tags, and a random start: the beginning, or after one of its events.
						const chosen = tags.filter(() => random() < 0.5)
						const some = chosen.length === 0 ? [tags[Math.floor(random() * 3)]!] : chosen
						const filter = kit.Filter.tag(...(some as [Tag, ...Array<Tag>]))
						const last = yield* within(appendOne(some[0]!, ++n))
						const until = String(last.all[0])
						const all = yield* within(subscribed(filter, { until }))
						const start = random() < 0.3 || all.length < 2 ? undefined : all[Math.floor(random() * (all.length - 1))]!.position
						const expected = (yield* within(subscribed(filter, { ...(start === undefined ? {} : { from: start }), until }))).map(
							shape
						)

						const link: Link = { bridge: undefined }
						const { port } = socketsPort(link)
						// @ts-expect-error #218: not built yet
						const making: Making = Do.Subscriptions.make(library, { sockets: port, filter: () => Effect.succeed(filter) })
						const bridge = yield* within(making)
						link.bridge = bridge
						const from = start === undefined ? {} : { from: start }
						// @ts-expect-error #218: not built yet
						const source: Stream.Stream<Delivered<unknown>, unknown> = Do.Subscriptions.connect(library, { url, fetch: viaWorker(bridge), ...from })
						const received = yield* Stream.runCollect(Stream.take(source, expected.length)).pipe(Effect.timeout("10 seconds"))
						expect(Array.from(received).map(shape), `history ${history}`).toEqual(expected)
					}

					// A message of an unknown version ends the stream with a typed failure.
					const storage = yield* freshStorage
					const unit = yield* unitOn(storage)
					yield* Effect.provide(appendOne("BookAdded", 1), unit)
					const link: Link = { bridge: undefined }
					const { port, pairs } = socketsPort(link)
					// @ts-expect-error #218: not built yet
					const making: Making = Do.Subscriptions.make(library, { sockets: port, filter: () => Effect.succeed(everything) })
					const bridge = yield* Effect.provide(making, unit)
					link.bridge = bridge
					// @ts-expect-error #218: not built yet
					const versioned: Stream.Stream<Delivered<unknown>, unknown> = Do.Subscriptions.connect(library, { url, fetch: viaWorker(bridge) })
					const client = yield* listen(versioned)
					yield* eventually("the first event", () => client.got.length === 1)
					const pair = pairs[0]!
					const real = JSON.parse(pair.eventMessages[0]!) as Record<string, unknown>
					pair.client.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ ...real, v: 999 }) }))
					const ended = yield* Fiber.await(client.fiber).pipe(Effect.timeout("5 seconds"))
					expect(Exit.isFailure(ended)).toBe(true)
					const failure = Exit.isFailure(ended) ? Cause.findErrorOption(ended.cause) : undefined
					expect(failure?._tag).toBe("Some")
					expect(typeof (failure?._tag === "Some" ? (failure.value as { readonly _tag?: unknown })._tag : undefined)).toBe(
						"string"
					)
				})
			),
		60_000
	)
})
