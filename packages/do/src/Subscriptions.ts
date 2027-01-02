/**
 * A unit's events over WebSockets: `Subscriptions.make` on the Durable Object, `Subscriptions.connect` on the client.
 * A socket carries events, and the application's server code chooses which events each connection may see, with
 * `filter`, asked once with the upgrade request: nothing a client sends changes it.
 *
 * The object keeps what each socket needs in the socket's own attachment (its filter and how far it has been sent),
 * so the sockets are hibernatable: the object can be evicted while they stay open, and the bridge made when it wakes
 * goes on serving them. It hears of each commit from its store in memory, so an append while no socket is open costs
 * nothing more. A client that connects with events behind it asks for them in pages, at most 200 events or 1 MiB a
 * message (an event larger than that goes alone); once it has caught up, each commit's matching events are sent as
 * the commit is stored.
 *
 * A message that is lost when a connection drops is not sent again: a client goes on by connecting again from the
 * position of the last event it has (`from`).
 *
 * @since 0.1.0
 * @experimental
 */
import { Cause, DateTime, Deferred, Effect, Queue, Result, Schema as S, Semaphore, Stream } from "effect"
import { EventStore } from "causalog"
import { PositionFromAnotherInstance, Sequenced, sequencePosition } from "causalog/store"
import { decodePosition, sequenceOf } from "causalog/internal"

import { Limits } from "./Limits.js"

import type { Registry, StoredEvent } from "causalog"
import type { Delivered, FilterExpr, Position } from "causalog/store"
import type { Scope } from "effect"

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/**
 * The object's end of a socket, as {@link Sockets} hands it to the bridge: Cloudflare's hibernatable `WebSocket`, or
 * Alchemy's, with `send` and `close` as effects. An attachment stays with the socket while the object is evicted.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ObjectSocket {
	/** Sends one text message. */
	send(message: string): Effect.Effect<void>
	/** Closes the socket with a close code and a reason. */
	close(code: number, reason: string): Effect.Effect<void>
	/** Keeps `value` with the socket, at most 16,384 bytes ({@link Limits.socketAttachmentBytes}). */
	serializeAttachment(value: unknown): void
	/** What {@link ObjectSocket.serializeAttachment} kept, or `null`. */
	deserializeAttachment<T>(): T | null
}

/**
 * The object's sockets, shaped like Alchemy's `ObjectState.sockets`: `accept` takes the upgrade of the request being
 * served (on Cloudflare, `new WebSocketPair()` and `ctx.acceptWebSocket`), and `all` lists the sockets the object
 * holds, after an eviction too (`ctx.getWebSockets()`).
 *
 * @since 0.1.0
 * @experimental
 */
export interface Sockets {
	/** Accepts the upgrade: the answer to return (status 101) and the object's end of the new socket. */
	accept(): Effect.Effect<readonly [Response, ObjectSocket]>
	/** Every socket the object holds open. */
	all(): Effect.Effect<ReadonlyArray<ObjectSocket>>
}

/**
 * What {@link make} takes: the object's sockets, and the application's permission check.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Options<Reg extends Registry.Any> {
	readonly sockets: Sockets
	/**
	 * The events this connection may see, asked once with the upgrade request: read the caller from it (a header, a
	 * cookie, a token the Worker checked) and answer a filter, or a `Response` that refuses the upgrade with it (401,
	 * 403). It is the application's permission check: the client's messages never widen or change it. It is asked
	 * again only when the client connects again.
	 */
	readonly filter: (request: Request) => Effect.Effect<FilterExpr<Reg> | Response>
}

/**
 * The object's side, made by {@link make}: the object's `fetch`, `webSocketMessage`, `webSocketClose` and
 * `webSocketError` hand it what they receive.
 *
 * @since 0.1.0
 * @experimental
 */
export interface Bridge {
	/**
	 * Answers a WebSocket upgrade: asks `filter`, and accepts the socket, or answers with the filter's `Response`;
	 * 409 for a `from` another store instance issued, 413 for a filter too large to keep with a socket, 426 for a
	 * request that is not an upgrade.
	 */
	readonly fetch: (request: Request) => Effect.Effect<Response>
	/** A client's message, as `webSocketMessage` receives it. */
	readonly message: (socket: ObjectSocket, message: string | ArrayBuffer) => Effect.Effect<void>
	/** A socket that closed or failed, as `webSocketClose` and `webSocketError` receive it. */
	readonly close: (socket: ObjectSocket) => Effect.Effect<void>
}

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

/** The protocol's version, the `v` of every message either way. */
const version = 1

/** The most events one message carries. */
const pageEvents = 200

/** The most bytes a message of several events carries: 1 MiB. */
const pageBytes = 1_048_576

/** How many sequence numbers one read of the backlog spans, and the most one page request scans. */
const readSpan = 200
const scanSpan = 10_000

/** One event as a message carries it: its payload encoded by the registry, its times as ISO strings. */
interface WireEvent {
	readonly id: string
	readonly tag: string
	readonly payload: unknown
	readonly backlinks: Readonly<Record<string, string>>
	readonly ancestors: ReadonlyArray<string>
	readonly occurredAt: string
	readonly persistedAt: string
	readonly position: string
}

/** What the object keeps with each socket. */
interface Attachment {
	readonly v: typeof version
	/** The filter, as data ({@link encodeFilter}). */
	readonly filter: unknown
	/** The sequence number the socket has been sent up to. */
	readonly at: number
	/** The socket has caught up: each commit is sent to it as it is stored. */
	readonly caughtUp: boolean
}

const utf8 = new TextEncoder()
const bytesOf = (text: string): number => utf8.encode(text).length

/** `n` with its thousands grouped: `16,384`. */
const grouped = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")

/** A filter as plain data, its `occurredAt` window as ISO strings, so an attachment keeps it. */
const encodeFilter = (filter: FilterExpr<Registry.Any>): unknown => {
	if (filter._tag !== "LineageEventFilter") {
		return { _tag: filter._tag, eventTags: filter.eventTags, filters: filter.filters.map(encodeFilter) }
	}
	const window = filter.occurredAt
	return {
		_tag: filter._tag,
		eventTag: filter.eventTag,
		payloadPredicate: filter.payloadPredicate,
		lineage: filter.lineage,
		...(window === undefined
			? {}
			: {
					occurredAt: {
						...(window.from === undefined ? {} : { from: DateTime.formatIso(window.from) }),
						...(window.to === undefined ? {} : { to: DateTime.formatIso(window.to) }),
					},
				}),
		...(filter.ids === undefined ? {} : { ids: filter.ids }),
	}
}

const utc = (iso: string): DateTime.Utc => DateTime.toUtc(DateTime.makeUnsafe(iso))

/** The filter {@link encodeFilter} kept. */
const decodeFilter = (data: unknown): FilterExpr<Registry.Any> => {
	const value = data as Record<string, unknown>
	if (value._tag !== "LineageEventFilter") {
		return { ...value, filters: (value.filters as ReadonlyArray<unknown>).map(decodeFilter) } as never
	}
	const window = value.occurredAt as { readonly from?: string; readonly to?: string } | undefined
	return {
		...value,
		...(window === undefined
			? {}
			: {
					occurredAt: {
						...(window.from === undefined ? {} : { from: utc(window.from) }),
						...(window.to === undefined ? {} : { to: utc(window.to) }),
					},
				}),
	} as never
}

/** A stored event as a message carries it. */
const toWire = (
	registry: Registry.Any,
	event: {
		readonly id: string
		readonly tag: string
		readonly payload: unknown
		readonly backlinks: unknown
		readonly ancestors: ReadonlyArray<string>
		readonly occurredAt: DateTime.Utc
		readonly stored: { readonly position: Position; readonly persistedAt: DateTime.Utc }
	}
): WireEvent => {
	const definition = (registry.events as Record<string, { readonly payload: S.Top } | undefined>)[event.tag]
	const payload =
		definition === undefined
			? event.payload
			: Result.getOrElse(S.encodeUnknownResult(definition.payload as S.Codec<unknown, unknown>)(event.payload), () => event.payload)
	return {
		id: String(event.id),
		tag: event.tag,
		payload,
		backlinks: event.backlinks as Readonly<Record<string, string>>,
		ancestors: event.ancestors,
		occurredAt: DateTime.formatIso(event.occurredAt),
		persistedAt: DateTime.formatIso(event.stored.persistedAt),
		position: String(event.stored.position),
	}
}

/** The messages that carry `events`: at most 200 events or 1 MiB each, an event larger than that alone. */
const pages = (events: ReadonlyArray<WireEvent>, more: boolean): ReadonlyArray<string> => {
	const out: Array<string> = []
	let page: Array<string> = []
	let bytes = 0
	const wrap = (texts: ReadonlyArray<string>, last: boolean) =>
		`{"v":${version},"type":"events","more":${last ? more : true},"events":[${texts.join(",")}]}`
	const overhead = bytesOf(wrap([], false))
	for (const event of events) {
		const text = JSON.stringify(event)
		const size = bytesOf(text) + 1
		if (page.length > 0 && (page.length === pageEvents || overhead + bytes + size > pageBytes)) {
			out.push(wrap(page, false))
			page = []
			bytes = 0
		}
		page.push(text)
		bytes += size
	}
	out.push(wrap(page, true))
	return out
}

/** The answer to a refused upgrade: a status, and a JSON body the client reads. */
const refusal = (status: number, body: Record<string, unknown>): Response =>
	new Response(JSON.stringify({ v: version, ...body }), { status, headers: { "content-type": "application/json" } })

// ---------------------------------------------------------------------------
// The object's side
// ---------------------------------------------------------------------------

/**
 * The object's side of a unit's sockets, made on the unit's store (`UnitStore.layer`) each time the object wakes,
 * before it serves a request: it goes on serving the sockets the object still holds. Route the object's `fetch` for
 * the socket's path to `bridge.fetch`, and its `webSocketMessage`, `webSocketClose` and `webSocketError` to
 * `bridge.message` and `bridge.close`.
 *
 * `filter` is the application's permission check: it is asked with the upgrade request and answers the events that
 * connection may see, or a `Response` that refuses it. A client's messages only ask for the next page of the
 * backlog; nothing in them widens the filter. The filter is kept with the socket, so one over 16,384 bytes as JSON is
 * refused at the upgrade (413, naming its size).
 *
 * Each commit is sent to every socket that has caught up and whose filter it matches, one message a commit (split
 * at 200 events or 1 MiB); a socket whose send fails is closed and the others are sent theirs. The append never
 * waits for the sockets, and with no socket open it runs no statement more.
 *
 * **Example** (A unit whose sockets see what the caller's desk may)
 *
 * ```ts
 * import { Effect, Schema as S } from "effect"
 * import { Subscriptions, UnitStore, type DurableObjectStorage } from "@causalog/do"
 * import { Model, Registry } from "causalog"
 *
 * const parcels = Registry.define({
 *   Shipping: {
 *     ParcelRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
 *     ParcelDelivered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
 *   },
 * })
 * const kit = Model.kit(parcels)
 *
 * // `storage` is the object's `ctx.storage`, `sockets` its sockets (Alchemy's `ObjectState.sockets`).
 * export const bridgeOf = (storage: DurableObjectStorage, sockets: Subscriptions.Sockets) =>
 *   Subscriptions.make(parcels, {
 *     sockets,
 *     // The Worker checked the caller and named their desk; the client's messages cannot change it.
 *     filter: (request) =>
 *       Effect.succeed(
 *         request.headers.get("x-desk") === "delivery"
 *           ? kit.Filter.tag("ParcelDelivered")
 *           : new Response("sign in first", { status: 401 })
 *       ),
 *   }).pipe(Effect.provide(UnitStore.layer(parcels, { storage })))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const make = <Reg extends Registry.Any>(
	registry: Reg,
	options: Options<Reg>
): Effect.Effect<Bridge, never, EventStore | Sequenced | Scope.Scope> =>
	Effect.gen(function* () {
		const store = yield* EventStore.for(registry)
		const sequenced = yield* Sequenced
		const { sockets } = options
		const lock = yield* Semaphore.make(1)
		const serial = <A>(effect: Effect.Effect<A>) => lock.withPermits(1)(effect)

		type Filter = FilterExpr<Registry.Any>
		const read = store as unknown as EventStore["Service"]

		/** The events of `filter` numbered in `(after, upTo]`, as messages carry them. */
		const between = (filter: Filter, after: number, upTo: number) =>
			read
				.query(filter as never, {
					...(after > 0 ? { from: sequencePosition(after) } : {}),
					upTo: sequencePosition(upTo),
				})
				.pipe(
					Stream.map((event) => ({ event: toWire(registry, event as never), seq: sequenceOf(event as never) })),
					Stream.runCollect,
					Effect.map((chunk) => Array.from(chunk))
				)

		const attachmentOf = (socket: ObjectSocket): Attachment | null => {
			try {
				const value = socket.deserializeAttachment<Attachment>()
				return value !== null && value.v === version ? value : null
			} catch {
				return null
			}
		}

		const keep = (socket: ObjectSocket, attachment: Attachment) =>
			Effect.try({ try: () => socket.serializeAttachment(attachment), catch: (cause) => cause })

		/** Sends `messages` in order; a socket whose send fails is closed. Whether all were sent. */
		const sendAll = (socket: ObjectSocket, messages: ReadonlyArray<string>) =>
			Effect.forEach(messages, (message) => socket.send(message), { discard: true }).pipe(
				Effect.as(true),
				Effect.catchCause((cause) =>
					Effect.logWarning("a socket's send failed; it is closed", { cause }).pipe(
						Effect.andThen(Effect.ignoreCause(socket.close(1011, "the socket's send failed"))),
						Effect.as(false)
					)
				)
			)

		/** The next page of a socket's backlog, as the client asked for it. */
		const nextPage = (socket: ObjectSocket, attachment: Attachment) =>
			Effect.gen(function* () {
				const filter = decodeFilter(attachment.filter)
				const head = yield* sequenced.head.current
				const page: Array<WireEvent> = []
				let bytes = 0
				let cursor = attachment.at
				let full = false
				while (!full && cursor < head && cursor - attachment.at < scanSpan) {
					const upTo = Math.min(head, cursor + readSpan)
					const rows = yield* between(filter, cursor, upTo)
					let stopped = false
					for (const row of rows) {
						const size = bytesOf(JSON.stringify(row.event)) + 1
						if (page.length > 0 && (page.length === pageEvents || bytes + size > pageBytes - 256)) {
							full = true
							stopped = true
							break
						}
						page.push(row.event)
						bytes += size
						cursor = row.seq
					}
					if (!stopped) cursor = upTo
				}
				const more = cursor < head
				const sent = yield* sendAll(socket, [
					`{"v":${version},"type":"events","more":${more},"events":[${page.map((e) => JSON.stringify(e)).join(",")}]}`,
				])
				if (sent) yield* keep(socket, { ...attachment, at: cursor, caughtUp: !more })
			})

		/** How far the caught-up sockets were last sent: a head at or below it is already covered. */
		let covered = 0

		/**
		 * Sends every caught-up socket the events stored up to the head, as it is now. The store moves its head once
		 * for each event a commit stores, and runs this once the commit has returned, so the first move of a commit
		 * sends all of it in one message and the later moves find it covered.
		 */
		const pushUpTo = (notified: number) =>
			Effect.gen(function* () {
				if (notified <= covered) return
				const open = yield* sockets.all()
				if (open.length === 0) return
				const head = Math.max(notified, yield* sequenced.head.current)
				covered = head
				const groups = new Map<string, { filter: unknown; at: number; members: Array<[ObjectSocket, Attachment]> }>()
				for (const socket of open) {
					const attachment = attachmentOf(socket)
					if (attachment === null || !attachment.caughtUp || attachment.at >= head) continue
					const key = `${attachment.at} ${JSON.stringify(attachment.filter)}`
					const group = groups.get(key) ?? { filter: attachment.filter, at: attachment.at, members: [] }
					group.members.push([socket, attachment])
					groups.set(key, group)
				}
				for (const group of groups.values()) {
					const rows = yield* between(decodeFilter(group.filter), group.at, head)
					const messages = rows.length === 0 ? [] : pages(rows.map((row) => row.event), false)
					for (const [socket, attachment] of group.members) {
						const sent = yield* sendAll(socket, messages)
						if (sent) yield* Effect.ignore(keep(socket, { ...attachment, at: head }))
					}
				}
			}).pipe(Effect.catchCause((cause) => Effect.logWarning("sending a commit to the sockets failed", { cause })))

		// Attached before `make` returns: a commit after it reaches the sockets.
		const attached = yield* Deferred.make<void>()
		yield* sequenced.head.changes.pipe(
			Stream.tap(() => Deferred.succeed(attached, undefined)),
			Stream.runForEach((head) => serial(pushUpTo(head))),
			Effect.catchCause((cause) => Effect.logWarning("the sockets stopped hearing the unit's commits", { cause })),
			Effect.ensuring(Deferred.succeed(attached, undefined)),
			Effect.forkScoped
		)
		yield* Deferred.await(attached)

		const fetch = (request: Request): Effect.Effect<Response> =>
			Effect.gen(function* () {
				if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
					return new Response("expected a WebSocket upgrade", { status: 426 })
				}
				const answer = yield* options.filter(request)
				if (answer instanceof Response) return answer
				const filter = answer as Filter
				const from = new URL(request.url).searchParams.get("from")
				let at = 0
				if (from !== null && from !== "") {
					const position = from as Position
					const checked = yield* Effect.result(read.count(filter as never, { from: position, upTo: position }))
					if (Result.isFailure(checked)) {
						const failure = checked.failure as { readonly _tag?: string }
						if (failure._tag === "PositionFromAnotherInstance") {
							const refused = failure as PositionFromAnotherInstance
							return refusal(409, {
								error: "PositionFromAnotherInstance",
								storeInstance: refused.storeInstance,
								...(refused.positionInstance === undefined ? {} : { positionInstance: refused.positionInstance }),
							})
						}
						return refusal(500, { error: "StorageFailure", message: String((checked.failure as Error).message) })
					}
					const envelope = decodePosition(position)
					at = envelope._tag === "Some" ? envelope.value.seq : 0
				}
				const attachment: Attachment = { v: version, filter: encodeFilter(filter), at, caughtUp: false }
				const size = bytesOf(JSON.stringify(attachment))
				if (size > Limits.socketAttachmentBytes) {
					return refusal(413, {
						error: "FilterTooLarge",
						message:
							`the filter this connection may see is ${grouped(size)} bytes kept with its socket, over the ` +
							`${grouped(Limits.socketAttachmentBytes)} bytes a socket's attachment holds`,
					})
				}
				const [response, socket] = yield* sockets.accept()
				const kept = yield* Effect.result(keep(socket, attachment))
				if (Result.isFailure(kept)) {
					yield* Effect.ignoreCause(socket.close(1009, "the filter is too large to keep with the socket"))
				}
				return response
			}).pipe(
				Effect.catchCause((cause) =>
					Effect.logWarning("a socket's upgrade failed", { cause }).pipe(
						Effect.as(refusal(500, { error: "UpgradeFailed", message: "the upgrade failed" }))
					)
				)
			)

		const message = (socket: ObjectSocket, data: string | ArrayBuffer): Effect.Effect<void> =>
			serial(
				Effect.gen(function* () {
					let parsed: { readonly v?: unknown; readonly type?: unknown } | undefined
					try {
						parsed = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as typeof parsed
					} catch {
						parsed = undefined
					}
					if (parsed === undefined || parsed === null || parsed.v !== version) {
						return yield* socket.close(1002, `a message of an unknown version; this object speaks version ${version}`)
					}
					if (parsed.type !== "more") return
					const attachment = attachmentOf(socket)
					if (attachment === null || attachment.caughtUp) return
					yield* nextPage(socket, attachment)
				}).pipe(Effect.catchCause((cause) => Effect.logWarning("a socket's message failed", { cause })))
			)

		// Nothing is held in memory for a socket: what it needs goes with it.
		const close = (_socket: ObjectSocket): Effect.Effect<void> => Effect.void

		return { fetch, message, close }
	})

// ---------------------------------------------------------------------------
// The client's side
// ---------------------------------------------------------------------------

/**
 * The object refused the socket: its filter answered a `Response` (401, 403), or the filter was too large to keep
 * with a socket (413). `status` is the answer's, `message` its body.
 *
 * @since 0.1.0
 * @experimental
 */
export class SocketRefused extends /*#__PURE__*/ S.TaggedError<SocketRefused>()("SocketRefused", {
	status: S.Number,
	message: S.String,
}) {}

/**
 * The socket closed: the connection dropped, or the object closed it. Connect again from the position of the last
 * event received; a message on its way when it closed is not sent again.
 *
 * @since 0.1.0
 * @experimental
 */
export class SocketClosed extends /*#__PURE__*/ S.TaggedError<SocketClosed>()("SocketClosed", {
	code: S.Number,
	reason: S.String,
}) {
	override get message() {
		return `the socket closed (${this.code}${this.reason === "" ? "" : `: ${this.reason}`})`
	}
}

/**
 * The object sent a message this client cannot read: of another protocol version, or not of its shape.
 *
 * @since 0.1.0
 * @experimental
 */
export class SocketMessageUnknown extends /*#__PURE__*/ S.TaggedError<SocketMessageUnknown>()("SocketMessageUnknown", {
	detail: S.String,
}) {
	override get message() {
		return `a message this client cannot read: ${this.detail}`
	}
}

/**
 * How {@link connect}'s stream fails.
 *
 * @since 0.1.0
 * @experimental
 */
export type ConnectError = SocketRefused | SocketClosed | SocketMessageUnknown | PositionFromAnotherInstance

/**
 * What {@link connect} takes.
 *
 * @since 0.1.0
 * @experimental
 */
export interface ConnectOptions {
	/** The object's socket route, `http(s)://` or `ws(s)://`. */
	readonly url: string
	/** The position of the last event the client has, as it was delivered; without it, from the beginning. */
	readonly from?: Position
	/**
	 * How a Worker reaches the object: a stub's `fetch`. The upgrade goes through it and the socket is the answer's
	 * `webSocket`. Without it, `new WebSocket(url)`, as in a browser (which cannot read why an upgrade was refused).
	 */
	readonly fetch?: (request: Request) => Promise<Response>
}

/** The client's end of a socket, as a Worker and a browser hold one. */
interface ClientSocket {
	readonly readyState: number
	accept?(): void
	send(data: string): void
	close(code?: number, reason?: string): void
	addEventListener(type: string, listener: (event: Event) => void): void
}

interface Page {
	readonly events: ReadonlyArray<WireEvent>
	readonly more: boolean
}

/**
 * The events of a unit's socket, as `EventStore.subscribe` delivers them: each with the position after it, the
 * backlog first (asked for page by page), then each commit as it is stored. The stream ends with
 * {@link SocketClosed} when the connection drops: connect again with `from` the last position delivered to go on,
 * each event once.
 *
 * **Example** (A Worker listening to its unit)
 *
 * ```ts
 * import { Effect, Schema as S, Stream } from "effect"
 * import { Subscriptions } from "@causalog/do"
 * import { Registry } from "causalog"
 *
 * const parcels = Registry.define({
 *   Shipping: { ParcelDelivered: { payload: { ref: S.String }, oneFactPer: ["ref"] } },
 * })
 *
 * // `stub` is the unit's Durable Object stub; the object routes `/live` to its bridge.
 * export const deliveries = (stub: { fetch: (request: Request) => Promise<Response> }) =>
 *   Subscriptions.connect(parcels, { url: "https://unit/live", fetch: (request) => stub.fetch(request) }).pipe(
 *     Stream.runForEach(({ event }) => Effect.log(`delivered ${event.payload.ref}`))
 *   )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const connect = <Reg extends Registry.Any>(
	registry: Reg,
	options: ConnectOptions
): Stream.Stream<Delivered<StoredEvent<Reg>>, ConnectError> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const pages = yield* Queue.unbounded<Page, ConnectError>()
			const socket = yield* Effect.acquireRelease(open(options), (socket) =>
				Effect.sync(() => {
					try {
						if (socket.readyState <= 1) socket.close(1000, "the client stopped listening")
					} catch {
						// Closed already.
					}
				})
			)
			const ask = () => {
				try {
					socket.send(JSON.stringify({ v: version, type: "more" }))
				} catch {
					// The close that follows ends the stream.
				}
			}
			socket.addEventListener("message", (event) => {
				const data = (event as MessageEvent).data
				let parsed: { readonly v?: unknown; readonly type?: unknown; readonly events?: unknown; readonly more?: unknown }
				try {
					parsed = JSON.parse(String(data)) as typeof parsed
				} catch {
					Queue.failCauseUnsafe(pages, failOf(new SocketMessageUnknown({ detail: "a message that is not JSON" })))
					return
				}
				if (parsed === null || typeof parsed !== "object" || parsed.v !== version) {
					Queue.failCauseUnsafe(
						pages,
						failOf(new SocketMessageUnknown({ detail: `version ${String(parsed?.v)}; this client reads version ${version}` }))
					)
					return
				}
				if (parsed.type !== "events" || !Array.isArray(parsed.events)) return
				Queue.offerUnsafe(pages, { events: parsed.events as ReadonlyArray<WireEvent>, more: parsed.more === true })
			})
			socket.addEventListener("close", (event) => {
				const closed = event as CloseEvent
				Queue.failCauseUnsafe(pages, failOf(new SocketClosed({ code: closed.code ?? 1006, reason: closed.reason ?? "" })))
			})
			if (socket.readyState === 1) ask()
			else socket.addEventListener("open", () => ask())

			return Stream.fromQueue(pages).pipe(
				Stream.flatMap((page) =>
					Stream.fromIterable(page.events).pipe(
						Stream.mapEffect((wire) => fromWire(registry, wire)),
						// The next page is asked for once this one has been read.
						Stream.concat(page.more ? Stream.fromEffectDrain(Effect.sync(ask)) : Stream.empty)
					)
				)
			)
		})
	)

const failOf = <E>(error: E) => Cause.fail(error)

/** The socket of `options`, open or opening; a refused upgrade fails. */
const open = (options: ConnectOptions): Effect.Effect<ClientSocket, SocketRefused | PositionFromAnotherInstance> =>
	Effect.gen(function* () {
		const url = new URL(options.url)
		if (options.from !== undefined) url.searchParams.set("from", options.from)
		if (options.fetch === undefined) {
			const ws = new URL(url)
			if (ws.protocol === "http:") ws.protocol = "ws:"
			if (ws.protocol === "https:") ws.protocol = "wss:"
			return new WebSocket(ws) as unknown as ClientSocket
		}
		const fetch = options.fetch
		const response = yield* Effect.promise(() =>
			fetch(new Request(url, { headers: { upgrade: "websocket" } })).catch(
				(cause: unknown) => new Response(String(cause), { status: 502 })
			)
		)
		const socket = (response as Response & { readonly webSocket?: ClientSocket | null }).webSocket
		if (response.status !== 101 || socket === undefined || socket === null) {
			const text = yield* Effect.promise(() => response.text().catch(() => ""))
			let body: Record<string, unknown> | undefined
			try {
				body = JSON.parse(text) as Record<string, unknown>
			} catch {
				body = undefined
			}
			if (body?.error === "PositionFromAnotherInstance") {
				return yield* Effect.fail(
					new PositionFromAnotherInstance({
						storeInstance: String(body.storeInstance),
						...(typeof body.positionInstance === "string" ? { positionInstance: body.positionInstance } : {}),
					})
				)
			}
			const message = typeof body?.message === "string" ? body.message : text
			return yield* Effect.fail(new SocketRefused({ status: response.status, message }))
		}
		socket.accept?.()
		return socket
	})

/** An event of a message, decoded by the registry, as `subscribe` delivers it. */
const fromWire = (registry: Registry.Any, wire: WireEvent): Effect.Effect<Delivered<never>, SocketMessageUnknown> =>
	Effect.suspend(() => {
		const definition = (registry.events as Record<string, { readonly payload: S.Top } | undefined>)[wire.tag]
		if (definition === undefined) {
			return Effect.fail(new SocketMessageUnknown({ detail: `an event of the tag ${wire.tag}, which this registry does not declare` }))
		}
		const payload = S.decodeUnknownResult(definition.payload as S.Codec<unknown, unknown>)(wire.payload)
		if (Result.isFailure(payload)) {
			return Effect.fail(new SocketMessageUnknown({ detail: `an event of ${wire.tag} whose payload does not decode` }))
		}
		const position = wire.position as Position
		const event = {
			id: wire.id,
			tag: wire.tag,
			payload: payload.success,
			occurredAt: utc(wire.occurredAt),
			backlinks: wire.backlinks,
			ancestors: wire.ancestors,
			stored: { position, persistedAt: utc(wire.persistedAt) },
		}
		return Effect.succeed({ event, position } as Delivered<never>)
	})
