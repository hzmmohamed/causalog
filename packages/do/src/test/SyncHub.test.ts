/**
 * #222 (C11): the sync hub on a Durable Object. `SyncHub` is `@causalog/do/sync`'s (the package's `./sync` entry,
 * its source `src/sync.ts`), so an application without sync installs no `@causalog/sync`. What these tests ask of it:
 *
 * ```text
 * SyncHub.make(registry, { admit, receive, backupSafe, clockAhead? }): { fetch }
 *   the options are Sync.layerHub's (@causalog/sync/hub), judged the same way
 *   fetch(request: Request): Effect<Response, E, Store.Hub | Authentication.Service>
 *     the sync RPCs over HTTP, as Sync.http sends them, answered on the unit's store (UnitStore.layer), each caller
 *     authenticated by the Authentication in context
 * ```
 *
 * The devices are real ones (`Sync.layerDevice` on memory stores, connected with `Sync.http`), whose `fetch` calls
 * the object's. `Sync.layerHub` over the memory store, served over HTTP the same way, is what the object is
 * compared with. Until `@causalog/do` depends on `@causalog/sync`, sync is imported from its source here.
 */
import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Layer, Schema as S, Scope, Stream } from "effect"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { Rpc, RpcClient, RpcMiddleware, RpcSerialization, RpcServer } from "effect/rpc"
import { TestClock } from "effect/testing"

import { Authentication, EventStore, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { DraftEventChain } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { libraryRegistry } from "@causalog/testing/store"
import * as Device from "../../../sync/src/device.js"
import { Admission, BackupSafe, Quarantine, Receive, Sync as HubSync } from "../../../sync/src/hub.js"
import { SyncRpc, SyncRpcMiddleware } from "../../../sync/src/index.js"
import {
	handshakeRequest,
	MINIMUM_PROTOCOL_VERSION,
	PROTOCOL_VERSION,
	SYNC_PROTOCOL_HEADER,
} from "../../../sync/src/protocol/SyncProtocol.js"
import { SyncProtocolMiddleware } from "../../../sync/src/protocol/SyncRpcMiddleware.js"
import { WireChainSchema } from "../../../sync/src/protocol/WireChain.js"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { Context } from "effect"
import type { Store } from "causalog/store"

// ---------------------------------------------------------------------------
// The library, its devices' tokens and its hub's options
// ---------------------------------------------------------------------------

const library = Registry.define({
	Library: {
		BookAdded: { payload: { n: S.Number, note: S.optional(S.String) }, oneFactPer: ["n"], authoring: "device" },
		MemberJoined: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
		FineCharged: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
	},
	Quarantine: Quarantine.events,
})
const kit = Model.kit(library)

type Tag = "BookAdded" | "MemberJoined" | "FineCharged"
const everything = kit.Filter.tag("BookAdded", "MemberJoined", "FineCharged")

/** Each device's token; `token-device` is the recorded traffic's. */
const tokens = Authentication.test({
	"phone-token": { subject: "phone" },
	"tablet-token": { subject: "tablet" },
	"token-device": { subject: "test-user-id" },
})

/** The library's hub: every event admitted by standing, the fines never served to a device. */
const hubOptions = {
	admit: Admission.make(library, { standing: () => Effect.succeed(Admission.everything) }),
	receive: Receive.where((_actor, node) => node.tag !== "FineCharged"),
	backupSafe: BackupSafe.atHead,
}

/** The object's side, as `SyncHub.make` gives it. */
interface ObjectHub {
	readonly fetch: (request: Request) => Effect.Effect<Response, unknown, Store.Hub | Authentication.Service>
}

// ---------------------------------------------------------------------------
// The object and the memory hub, each behind a fetch
// ---------------------------------------------------------------------------

/** A new, empty object's storage, closed when the scope closes. */
const freshStorage = Effect.acquireRelease(
	Effect.sync(() => DurableObjectStorage.make()),
	(storage) => Effect.sync(() => storage.close())
)

/** The unit store of `storage` under `registry`, built in the scope. */
const unitOn = (storage: Do.DurableObjectStorage, registry: Registry.Any = library) =>
	Effect.flatMap(Scope.Scope, (scope) => Layer.buildWithScope(Do.UnitStore.layer(registry, { storage }), scope))

/**
 * The object's fetch: `hub` on the unit's store, its callers authenticated by the tokens. With `testClock`, on the
 * clock the recorded traffic was recorded on (vitest's, at 0), as SyncTraffic.test.ts replays it.
 */
const objectFetch =
	(hub: ObjectHub, unit: Context.Context<Store.Hub>, testClock = false): typeof globalThis.fetch =>
	(input, init) =>
		Effect.runPromise(
			hub.fetch(new Request(input, init)).pipe(
				Effect.provide(unit),
				Effect.provide(Authentication.layer(tokens)),
				testClock ? Effect.provide(TestClock.layer()) : (effect) => effect
			)
		)

/** `Sync.layerHub` with `options` over a fresh memory store of `registry`, served over HTTP: its fetch, and its store. */
const memoryHub = (registry: Registry.Any, options: Parameters<typeof HubSync.layerHub>[0]) =>
	Effect.gen(function* () {
		const hub = yield* Layer.build(
			Layer.fresh(
				HubSync.layerHub(options).pipe(
					Layer.provideMerge(Memory.layer(registry)),
					Layer.provideMerge(SyncRpcMiddleware.layerAuthentication().pipe(Layer.provide(Authentication.layer(tokens))))
				)
			)
		)
		const web = HttpRouter.toWebHandler(
			RpcServer.layerHttp({ group: SyncRpc.EventSyncRpcs, path: "/rpc", protocol: "http" }).pipe(
				Layer.provide([Layer.succeedContext(hub), RpcSerialization.layerNdjson])
			),
			{ disableLogger: true }
		)
		yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()))
		const fetch = ((input: RequestInfo | URL, init?: RequestInit) => web.handler(new Request(input, init))) as typeof globalThis.fetch
		return { fetch, store: hub }
	})

/** An `HttpClient` whose `fetch` is `fetch`, fresh, so it is never shared with another. */
const httpClientOf = (fetch: typeof globalThis.fetch) =>
	Layer.fresh(FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))))

/** Every request `fetch` is sent and the answer's text, recorded; the calls themselves unchanged. */
const recorded = (fetch: typeof globalThis.fetch) => {
	const calls: Array<{ readonly request: string; readonly response: string }> = []
	const through = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		const body = await request.clone().text()
		const response = await fetch(request)
		calls.push({ request: body, response: await response.clone().text() })
		return response
	}) as typeof globalThis.fetch
	return { fetch: through, calls }
}

const hubUrl = "http://library.test/rpc"

/** An RPC client of the hub behind `fetch`, over HTTP (NDJSON), sending `bearer` and the current version. */
const rpcOver = (fetch: typeof globalThis.fetch, bearer: string) =>
	RpcClient.make(SyncRpc.EventSyncRpcs).pipe(
		Effect.provide(
			Layer.mergeAll(
				RpcClient.layerProtocolHttp({ url: hubUrl }).pipe(
					Layer.provide(RpcSerialization.layerNdjson),
					Layer.provide(httpClientOf(fetch))
				),
				SyncRpcMiddleware.layerBearerClient(bearer),
				SyncRpcMiddleware.layerProtocolClient()
			)
		)
	)

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

/** Every event of the library a device pulls. */
const shelf = Device.ReplicationStream.make("shelf", (_: { readonly all: true }) => everything)

/** A device on a memory store, connected with `Sync.http` to the hub behind `fetch`; built in the scope. */
const deviceOn = (origin: string, bearer: string, fetch: typeof globalThis.fetch, maxBytes?: number) =>
	Layer.build(
		Layer.fresh(
			Device.Sync.layerDevice(library, {
				origin,
				hub: Device.Sync.http(hubUrl, { bearer, ...(maxBytes === undefined ? {} : { maxBytes }) }),
				push: { selectors: [] },
				pull: [shelf({ all: true })],
				state: Device.Sync.layerStateInMemory,
			}).pipe(Layer.provideMerge(Memory.layer(library)), Layer.provide(httpClientOf(fetch)))
		)
	)

/** Appends one chain of `[tag, n]` to the store in context; the ids. */
const appendChain = (events: ReadonlyArray<readonly [Tag, number]>, note?: string) =>
	Effect.flatMap(EventStore, (store) => {
		let chain = DraftEventChain.make(library) as ReturnType<typeof DraftEventChain.make<typeof library>>
		for (const [tag, n] of events) {
			const payload = tag === "BookAdded" && note !== undefined ? { n, note } : { n }
			chain = chain.add({ tag, payload, backlinks: {} } as never) as typeof chain
		}
		return Effect.map(store.append(chain), (result) => result.all.map(String))
	})

/** The ids of every library event the store in context holds, sorted. */
const held = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(everything))).pipe(
	Effect.map((events) => Array.from(events, (event) => String((event as { readonly id: string }).id)).sort())
)

/** The ids and tags of every library event the store in context holds. */
const heldWithTags = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(everything))).pipe(
	Effect.map((events) =>
		Array.from(events, (event) => ({ id: String((event as { readonly id: string }).id), tag: (event as { readonly tag: string }).tag }))
	)
)

const drain = Device.Sync.drain({ within: "20 seconds" })

// ---------------------------------------------------------------------------
// Chains as a device sends them
// ---------------------------------------------------------------------------

const wireEvent = (tag: Tag, payload: { readonly n: number; readonly note?: string }, occurredAt: DateTime.Utc) => ({
	id: String(hashEvent({ tag, payload, occurredAt, backlinks: {} })),
	tag,
	payload,
	backlinks: {},
	occurredAt: DateTime.formatIso(occurredAt),
})

const wireChain = (events: ReadonlyArray<ReturnType<typeof wireEvent>>) =>
	S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "phone",
		createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
		events,
	})

/** The verdicts of a `SubmitBatch` answer, chain by chain. */
const verdictsOf = (answer: { readonly results: ReadonlyArray<unknown> }) =>
	answer.results.map((result) =>
		((result as { readonly verdicts?: ReadonlyArray<{ readonly eventId: string; readonly verdict: string; readonly reason?: string }> })
			.verdicts ?? []).map((v) => ({ eventId: String(v.eventId), verdict: v.verdict, reason: v.reason }))
	)

const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(program))

// ---------------------------------------------------------------------------
// Recorded traffic, replayed over HTTP, compared as SyncTraffic.test.ts compares it (its helpers, syncTraffic.ts)
// ---------------------------------------------------------------------------

/** One RPC call as it crossed the wire: the recordings' shape. */
interface Exchange {
	readonly rpc: string
	readonly headers: Readonly<Record<string, string>>
	readonly request: unknown
	readonly response: unknown
}

type Step = Omit<Exchange, "response">

interface Session {
	readonly protocolVersion: number
	readonly description: string
	readonly exchanges: ReadonlyArray<Exchange>
}

const TRAFFIC_DIR = fileURLToPath(new URL("../../../sync/src/test/sync-traffic", import.meta.url))

type WireCodec = S.Codec<unknown, unknown>
const rpcNamed = (tag: string) => SyncRpc.EventSyncRpcs.requests.get(tag)!
const payloadCodec = (tag: string) => S.toCodecJson(rpcNamed(tag).payloadSchema) as unknown as WireCodec
const exitCodec = (tag: string) => S.toCodecJson(Rpc.exitSchema(rpcNamed(tag))) as unknown as WireCodec

const decodeRequest = (exchange: Pick<Exchange, "rpc" | "request">): unknown =>
	S.decodeUnknownSync(payloadCodec(exchange.rpc))(exchange.request)
const decodeResponse = (exchange: Pick<Exchange, "rpc" | "response">): Exit.Exit<unknown, unknown> =>
	S.decodeUnknownSync(exitCodec(exchange.rpc))(exchange.response) as Exit.Exit<unknown, unknown>

/** The protocol version an exchange's request names: `Handshake`'s body, every other RPC's header. */
const requestedVersion = (exchange: Pick<Exchange, "rpc" | "headers" | "request">): number | undefined => {
	if (exchange.rpc === "Handshake") {
		const body = exchange.request as { readonly protocolVersion?: unknown }
		return typeof body.protocolVersion === "number" ? body.protocolVersion : undefined
	}
	const header = exchange.headers[SYNC_PROTOCOL_HEADER]
	return header === undefined || !/^[0-9]+$/.test(header) ? undefined : Number(header)
}

/** An answer to a request of a version at or below the session's is fixed; one above it is the window's. */
const answerIsFixed = (session: Pick<Session, "protocolVersion">, exchange: Exchange): boolean => {
	const version = requestedVersion(exchange)
	return version === undefined || version <= session.protocolVersion
}

/** Fields that differ between two runs of the same session, and the fields that say the answering hub's window. */
const VOLATILE = new Set(["serverTime", "persistedAt", "originalAckTime", "hubInstance"])
const WINDOW = new Set(["minimumVersion", "minimum", "maximum"])

const stable = (json: unknown, otherWindow = false): unknown =>
	Array.isArray(json)
		? json.map((x) => stable(x, otherWindow))
		: json !== null && typeof json === "object"
			? Object.fromEntries(
					Object.entries(json).map(([k, v]) => [
						k,
						VOLATILE.has(k) || (otherWindow && WINDOW.has(k)) ? "<volatile>" : stable(v, otherWindow),
					])
				)
			: json

const recordedVersions = (): ReadonlyArray<number> =>
	readdirSync(TRAFFIC_DIR, { withFileTypes: true })
		.filter((d) => d.isDirectory() && /^v[0-9]+$/.test(d.name))
		.map((d) => Number(d.name.slice(1)))
		.sort((a, b) => a - b)

const sessionsOf = (version: number): ReadonlyArray<readonly [string, Session]> =>
	readdirSync(`${TRAFFIC_DIR}/v${version}`)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((f) => [f, JSON.parse(readFileSync(`${TRAFFIC_DIR}/v${version}/${f}`, "utf8")) as Session] as const)

/** The recorded headers are sent as they are: the client adds no version header of its own. */
const AsRecordedClient = RpcMiddleware.layerClient(SyncProtocolMiddleware, ({ request, next }) => next(request))

/** Sends `steps` as recorded, over HTTP to `fetch`, with the recordings' token; each with its encoded answer. */
const replayOver = (fetch: typeof globalThis.fetch, steps: ReadonlyArray<Step>) =>
	Effect.gen(function* () {
		const client = (yield* RpcClient.make(SyncRpc.EventSyncRpcs, { flatten: true }).pipe(
			Effect.provide(
				Layer.mergeAll(
					RpcClient.layerProtocolHttp({ url: hubUrl }).pipe(
						Layer.provide(RpcSerialization.layerNdjson),
						Layer.provide(httpClientOf(fetch))
					),
					SyncRpcMiddleware.layerBearerClient("token-device"),
					AsRecordedClient
				)
			)
		)) as unknown as (tag: string, payload: unknown) => Effect.Effect<unknown, unknown>
		const out: Array<Exchange> = []
		for (const step of steps) {
			const exit = yield* client(step.rpc, decodeRequest(step)).pipe(RpcClient.withHeaders(step.headers), Effect.exit)
			out.push({
				rpc: step.rpc,
				headers: step.headers,
				request: step.request,
				response: S.encodeUnknownSync(exitCodec(step.rpc))(exit),
			})
		}
		return out
	}).pipe(Effect.scoped)

describe("#222: the sync hub on a Durable Object", () => {
	it.fails("#222: two devices sync through a hub on a Durable Object", async () => {
		// @ts-expect-error #222: not built yet
		const { SyncHub } = await import("../sync.js")
		await run(
			Effect.gen(function* () {
				const unit = yield* unitOn(yield* freshStorage)
				const hub: ObjectHub = SyncHub.make(library, hubOptions)
				const fetch = objectFetch(hub, unit)
				const phone = yield* deviceOn("phone", "phone-token", fetch)
				const tablet = yield* deviceOn("tablet", "tablet-token", fetch)
				const onPhone = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, phone)
				const onTablet = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, tablet)

				// The phone pushes 3 chains; the tablet pulls them, pushes 2; the phone pulls those.
				const phoneOwn = [
					...(yield* onPhone(appendChain([["BookAdded", 1], ["MemberJoined", 2]]))),
					...(yield* onPhone(appendChain([["FineCharged", 3]]))),
					...(yield* onPhone(appendChain([["BookAdded", 4], ["FineCharged", 5], ["MemberJoined", 6]]))),
				]
				yield* onPhone(drain)
				yield* onTablet(drain)
				const tabletOwn = [
					...(yield* onTablet(appendChain([["BookAdded", 7]]))),
					...(yield* onTablet(appendChain([["FineCharged", 8], ["MemberJoined", 9]]))),
				]
				yield* onTablet(drain)
				yield* onPhone(drain)

				// Both end with the hub's events that `receive` allows (the fines stay with the device that wrote them).
				const onHub = yield* Effect.provide(heldWithTags, unit)
				expect(onHub.map((e) => e.id).sort()).toEqual([...phoneOwn, ...tabletOwn].sort())
				const allowed = onHub.filter((e) => e.tag !== "FineCharged").map((e) => e.id)
				expect(yield* onPhone(held)).toEqual([...new Set([...allowed, ...phoneOwn])].sort())
				expect(yield* onTablet(held)).toEqual([...new Set([...allowed, ...tabletOwn])].sort())

				// The verdicts of one admitted, one quarantined and one refused chain equal the memory hub's, event by event.
				const now = DateTime.nowUnsafe()
				const admitted = wireEvent("BookAdded", { n: 101 }, now)
				const ahead = wireEvent("BookAdded", { n: 102 }, DateTime.add(now, { days: 1 }))
				const forged = { ...wireEvent("BookAdded", { n: 103 }, now), id: wireEvent("BookAdded", { n: 104 }, now).id }
				const chains = [wireChain([admitted]), wireChain([ahead]), wireChain([forged])]
				const memory = yield* memoryHub(library, hubOptions)
				const toObject = yield* rpcOver(fetch, "phone-token")
				const toMemory = yield* rpcOver(memory.fetch, "phone-token")
				const fromObject = verdictsOf(yield* toObject.SubmitBatch({ chains, origin: "phone" }))
				const fromMemory = verdictsOf(yield* toMemory.SubmitBatch({ chains, origin: "phone" }))
				expect(fromObject.map((chain) => chain.map((v) => v.verdict))).toEqual([["admitted"], ["quarantined"], ["refused"]])
				expect(fromObject).toEqual(fromMemory)
			})
		)
	})

	it.fails("#222: recorded traffic of both protocol versions is answered as it was", async () => {
		// @ts-expect-error #222: not built yet
		const { SyncHub } = await import("../sync.js")
		await run(
			Effect.gen(function* () {
				// The recordings' hub: everything admitted and served, the head backup-safe, no claimed time checked
				// against its clock (they were recorded at 2026-01-01 on a clock at 0).
				const options = {
					admit: Admission.make(libraryRegistry, { standing: () => Effect.succeed(Admission.everything) }),
					receive: Receive.everything,
					backupSafe: BackupSafe.atHead,
					clockAhead: false as const,
				}
				const window = recordedVersions().filter((v) => v >= MINIMUM_PROTOCOL_VERSION && v <= PROTOCOL_VERSION)
				expect(window).toContain(PROTOCOL_VERSION)
				let replayed = 0
				for (const version of window) {
					for (const [file, session] of sessionsOf(version)) {
						const unit = yield* unitOn(yield* freshStorage, libraryRegistry)
						const hub: ObjectHub = SyncHub.make(libraryRegistry, options)
						const answers = yield* replayOver(objectFetch(hub, unit, true), session.exchanges)
						expect(answers.map((x) => x.rpc), file).toEqual(session.exchanges.map((x) => x.rpc))
						for (const [i, answer] of answers.entries()) {
							expect(() => decodeResponse(answer)).not.toThrow()
							const recording = session.exchanges[i]!
							if (!answerIsFixed(session, recording)) continue
							const otherWindow = version !== PROTOCOL_VERSION
							expect(stable(answer.response, otherWindow), `v${version}/${file} exchange ${i} (${answer.rpc})`).toEqual(
								stable(recording.response, otherWindow)
							)
						}
						replayed++
					}
				}
				expect(replayed).toBeGreaterThanOrEqual(7)

				// A version below the window is refused with ProtocolTooOld.
				const unit = yield* unitOn(yield* freshStorage, libraryRegistry)
				const hub: ObjectHub = SyncHub.make(libraryRegistry, options)
				const tooOld = yield* replayOver(objectFetch(hub, unit, true), [
					{
						rpc: "Handshake",
						headers: {},
						request: { ...handshakeRequest(libraryRegistry, "phone-1"), protocolVersion: MINIMUM_PROTOCOL_VERSION - 1 },
					},
				])
				const exit = decodeResponse(tooOld[0]!)
				expect(Exit.isFailure(exit)).toBe(true)
				expect(JSON.stringify(tooOld[0]!.response)).toContain("ProtocolTooOld")
				// No wire change.
				expect(PROTOCOL_VERSION).toBe(10)
				expect(MINIMUM_PROTOCOL_VERSION).toBe(10)
			})
		)
	})

	it.fails(
		"#222: full batches and events too large do not stop a device",
		async () => {
			// @ts-expect-error #222: not built yet
			const { SyncHub } = await import("../sync.js")
			await run(
				Effect.gen(function* () {
					const unit = yield* unitOn(yield* freshStorage)
					const hub: ObjectHub = SyncHub.make(library, hubOptions)
					const traffic = recorded(objectFetch(hub, unit))

					// A chain of 2,000 events, the hub's budget, is admitted whole.
					const now = DateTime.nowUnsafe()
					const budget = wireChain(Array.from({ length: 2_000 }, (_, i) => wireEvent("MemberJoined", { n: 10_000 + i }, now)))
					const answer = yield* (yield* rpcOver(traffic.fetch, "phone-token")).SubmitBatch({ chains: [budget], origin: "phone" })
					const verdicts = verdictsOf(answer)
					expect(verdicts).toHaveLength(1)
					expect(verdicts[0]).toHaveLength(2_000)
					expect(verdicts[0]!.every((v) => v.verdict === "admitted")).toBe(true)
					expect(yield* Effect.provide(Effect.flatMap(EventStore, (store) => store.count(kit.Filter.tag("MemberJoined"))), unit)).toBe(2_000)

					// A batch of three chains whose second holds a 9 MB event: the first and third stored, the second
					// answered with a final error, and not sent again on the device's next cycle.
					const phone = yield* deviceOn("phone", "phone-token", traffic.fetch, 64_000_000)
					const onPhone = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, phone)
					const first = yield* onPhone(appendChain([["BookAdded", 1]]))
					const large = yield* onPhone(appendChain([["BookAdded", 2]], "x".repeat(9_000_000)))
					const third = yield* onPhone(appendChain([["BookAdded", 3]]))
					traffic.calls.length = 0
					yield* Effect.exit(onPhone(drain))
					const submits = () => traffic.calls.filter((call) => call.request.includes('"SubmitBatch"'))
					const carrying = (id: string) => submits().filter((call) => call.request.includes(id))
					// The device offered the three as one batch.
					expect(
						submits().filter((call) => [first[0]!, large[0]!, third[0]!].every((id) => call.request.includes(id))),
						"one batch of the three"
					).toHaveLength(1)
					// The last answer about the large chain is an error, not a stored result.
					const lastAboutLarge = carrying(large[0]!).at(-1)!.response
					expect(lastAboutLarge).not.toMatch(/"verdict":"admitted"/)
					const stored = yield* Effect.provide(held, unit)
					expect(stored).toContain(first[0])
					expect(stored).toContain(third[0])
					expect(stored).not.toContain(large[0])
					traffic.calls.length = 0
					yield* Effect.exit(onPhone(drain))
					expect(carrying(large[0]!), "the next cycle sends it no more").toEqual([])

					// Two devices pushing 500 events each at once: all stored, no number used twice.
					const one = yield* deviceOn("reading-room", "phone-token", traffic.fetch)
					const two = yield* deviceOn("front-desk", "tablet-token", traffic.fetch)
					const five = (device: typeof one, base: number) =>
						Effect.forEach(Array.from({ length: 10 }, (_, c) => c), (c) =>
							Effect.provide(
								appendChain(Array.from({ length: 50 }, (_, i) => ["FineCharged", base + 50 * c + i] as const)),
								device
							)
						)
					const ids = [...(yield* five(one, 20_000)).flat(), ...(yield* five(two, 30_000)).flat()]
					yield* Effect.all([Effect.provide(drain, one), Effect.provide(drain, two)], { concurrency: 2 })
					const after = yield* Effect.provide(held, unit)
					for (const id of ids) expect(after).toContain(id)
					const positions = yield* Effect.provide(
						Effect.flatMap(EventStore, (store) =>
							Effect.flatMap(store.subscribe(everything, { until: ids.at(-1)! }), (stream) =>
								Effect.map(Stream.runCollect(stream), (chunk) => Array.from(chunk, (d) => String(d.position)))
							)
						).pipe(Effect.scoped),
						unit
					)
					expect(new Set(positions).size).toBe(positions.length)
					expect(positions.length).toBeGreaterThanOrEqual(2_000 + 2 + 1_000)
				})
			)
		},
		60_000
	)
})
