/**
 * `Sync.layerDevice` (#432, SY-4): the device assembled in one call, with its
 * origin and registry given once, against the guide's hub served for real:
 * in process through `RpcTest`, or over HTTP through the sync RPC group's
 * HTTP handler and a `fetch` that calls it.
 *
 * - `Sync.drain({ within })` pushes what the device holds, then pulls its
 *   selections, and stops at its window;
 * - `Sync.health` reports its times as `Option<DateTime.Utc>`;
 * - `push.holdBack` keeps events younger than it back.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Duration, Effect, Exit, Fiber, Layer, Option, Ref, Schema as S } from "effect"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { RpcClient, RpcSerialization, RpcServer, RpcTest } from "effect/rpc"
import { TestClock } from "effect/testing"

import * as Authentication from "../../../causalog/src/Authentication.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { DeviceLedger } from "../../../causalog/src/SyncPorts.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"
import { Kv, ListenableKeyValueStore, streamStateBacking } from "../../../kv/src/index.js"
import * as Device from "../device.js"
import { Admission, BackupSafe, Quarantine, Receive, Sync as HubSync } from "../hub.js"
import { HubUnreachable, SyncAuthDenied, SyncInbox, SyncQueue, SyncRpc, SyncRpcMiddleware } from "../index.js"
import { StorageUnreachable } from "../../../causalog/src/StoreErrors.js"

/** The guide's registry. */
const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: "occurrence", authoring: "device" },
	},
	Quarantine: Quarantine.events,
})

const { Filter } = Model.kit(registry)

/** The guide's selection: the packages scanned at one hub. */
const scansAt = Device.ReplicationStream.make("scansAt", (p: { readonly hub: string }) =>
	Filter.tag("PackageScanned").where({ hub: p.hub })
)

/** Each device's token. */
const tokens = Authentication.test({
	"phone-token": { subject: "phone-17" },
	"tablet-token": { subject: "tablet-2" },
})

/**
 * The guide's hub, over `Memory.layer`, authenticated through the test
 * provider. No device middleware is on its layer: the device brings its own.
 */
const hubLayer = HubSync.layerHub({
	admit: Admission.make(registry, { standing: () => Effect.succeed(Admission.everything) }),
	receive: Receive.everything,
	backupSafe: BackupSafe.behind({ events: 10_000 }),
}).pipe(
	Layer.provideMerge(Memory.layer(registry)),
	Layer.provideMerge(
		SyncRpcMiddleware.layerAuthentication().pipe(Layer.provide(Authentication.layer(tokens)))
	)
)

/** A fresh hub, built for the test's scope. */
const startHub = Layer.build(Layer.fresh(hubLayer))

type HubContext = Effect.Success<typeof startHub>

/** Runs `effect` against the hub's store. */
const onHub = <A, E>(hub: HubContext, effect: Effect.Effect<A, E, EventStore | DeviceLedger>) =>
	Effect.provide(effect, hub)

/** An RPC client of the hub in process: the Effect that makes it, the device's middlewares not yet provided. */
const clientOf = (hub: HubContext) => RpcTest.makeClient(SyncRpc.EventSyncRpcs).pipe(Effect.provide(hub))

/** A device's store: the key-value store on `backing`. */
const storeOn = (backing: ListenableKeyValueStore) => Kv.layer(registry, { store: backing })

/** Appends one PackageScanned at `hub` to the store in context; its id. */
const scan = (hub: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry).add("scan", { tag: "PackageScanned", payload: { hub }, backlinks: {} })
		)
	).pipe(Effect.map((appended) => String(appended.ids.scan)))

/** Appends `n` PackageScanned at `hub`, each its own chain; their ids. */
const scans = (n: number, hub = "cairo") => Effect.forEach(Array.from({ length: n }), () => scan(hub))

/** How many PackageScanned the store in context holds, at `hub` or anywhere. */
const scanCount = (hub?: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.count(hub === undefined ? Filter.tag("PackageScanned") : Filter.tag("PackageScanned").where({ hub }))
	)

/** The ids of the events the device in context still has to push, sorted. */
const pendingIds = Effect.map(pendingEvents, (events) => events.map((e) => String(e.id)).sort())

/** Whether the hub holds each of `ids`. */
const hubHolds = (hub: HubContext, ids: ReadonlyArray<string>) =>
	onHub(
		hub,
		Effect.flatMap(EventStore, (store) =>
			Effect.forEach(ids, (id) =>
				store.getById(id).pipe(
					Effect.as(true),
					Effect.catchTag("EventNotFound", () => Effect.succeed(false))
				)
			)
		)
	)

/** The hub store's sequence the hub's device ledger records as acknowledged to `origin`, 0 when none. */
const acknowledgedTo = (hub: HubContext, origin: string) =>
	onHub(
		hub,
		Effect.flatMap(DeviceLedger, (ledger) =>
			Effect.map(ledger.device(origin), (record) => (Option.isSome(record) ? record.value.sequence : 0))
		)
	)

/**
 * The hub served over HTTP in process: the sync RPC group's HTTP handler, in
 * JSON and NDJSON (the host's choice, the specification's §1), picked by the
 * request's content type. `fetch` calls it; while `down`, every call fails as
 * a network failure does.
 */
const servedOverHttp = (hub: HubContext) =>
	Effect.gen(function* () {
		const handler = (serialization: Layer.Layer<RpcSerialization.RpcSerialization>) =>
			HttpRouter.toWebHandler(
				RpcServer.layerHttp({ group: SyncRpc.EventSyncRpcs, path: "/rpc", protocol: "http" }).pipe(
					Layer.provide([Layer.succeedContext(hub), serialization])
				),
				{ disableLogger: true }
			)
		const json = handler(RpcSerialization.layerJson)
		const ndjson = handler(RpcSerialization.layerNdjson)
		yield* Effect.addFinalizer(() => Effect.promise(() => Promise.all([json.dispose(), ndjson.dispose()])))
		let down = false
		const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (down) return Promise.reject(new TypeError("fetch failed"))
			const request = new Request(input, init)
			const web = (request.headers.get("content-type") ?? "").includes("ndjson") ? ndjson : json
			return web.handler(request)
		}) as typeof globalThis.fetch
		return {
			fetch,
			/**
			 * A `FetchHttpClient` whose `fetch` calls the handler. Fresh, so it is
			 * built apart from any `FetchHttpClient.layer` a device builds itself:
			 * memoized, the two would be one instance, and a device that ignored the
			 * `HttpClient` in context would still reach this `fetch`.
			 */
			httpClient: Layer.fresh(
				FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))
			),
			setDown: (value: boolean) =>
				Effect.sync(() => {
					down = value
				}),
		}
	})

/** An RPC client of the hub over HTTP (`fetch`): the Effect that makes it, the device's middlewares not yet provided. */
const httpClientOf = (fetch: typeof globalThis.fetch) =>
	RpcClient.make(SyncRpc.EventSyncRpcs).pipe(
		Effect.provide(
			RpcClient.layerProtocolHttp({ url: "http://hub.test/rpc" }).pipe(
				Layer.provide([
					FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
					RpcSerialization.layerNdjson,
				])
			)
		)
	)

/** Lets forked fibers run up to the test clock's current time. */
const settle = Effect.gen(function* () {
	for (let i = 0; i < 20; i++) yield* Effect.yieldNow
})

/** The instant the clock tests start at. */
const T = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-22T12:00:00Z"))

describe("Sync.device (#432)", () => {
	it.effect("#432: Sync.device pushes what the device holds, with its origin given once", () =>
		Effect.gen(function* () {
			const hub = yield* startHub

			const phoneHub = Device.Sync.rpc(clientOf(hub), { bearer: "phone-token" })
			const phoneState = Device.Sync.layerStateInMemory
			const phone = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: phoneHub, push: { selectors: [] }, pull: [], state: phoneState })
			yield* Effect.gen(function* () {
				const ids = yield* scans(3)
				yield* Device.Sync.drain({ within: "10 seconds" })
				expect(yield* pendingIds).toEqual([])
				expect(yield* hubHolds(hub, ids)).toEqual([true, true, true])
			}).pipe(Effect.provide(phone.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))))
			// Its pushes were acknowledged to "phone-17": the 3 events, the first the hub held.
			expect(yield* acknowledgedTo(hub, "phone-17")).toBe(3)

			const tabletHub = Device.Sync.rpc(clientOf(hub), { bearer: "tablet-token" })
			const tabletState = Device.Sync.layerStateInMemory
			const tablet = Device.Sync.layerDevice(registry, { origin: "tablet-2", hub: tabletHub, push: { selectors: [] }, pull: [], state: tabletState })
			yield* Effect.gen(function* () {
				const ids = yield* scans(3)
				yield* Device.Sync.drain({ within: "10 seconds" })
				expect(yield* pendingIds).toEqual([])
				expect(yield* hubHolds(hub, ids)).toEqual([true, true, true])
			}).pipe(Effect.provide(tablet.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))))
			expect(yield* acknowledgedTo(hub, "tablet-2")).toBe(6)
			expect(yield* onHub(hub, scanCount())).toBe(6)
		}).pipe(Effect.scoped)
	)

	it.effect("#432: Sync.drain stops at its window", () =>
		Effect.gen(function* () {
			// C1's device.
			const hub = yield* startHub
			const phoneHub = Device.Sync.rpc(clientOf(hub), { bearer: "phone-token" })
			const phoneState = Device.Sync.layerStateInMemory
			const phone = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: phoneHub, push: { selectors: [] }, pull: [], state: phoneState })
			yield* Effect.gen(function* () {
				const ids = yield* scans(3)
				yield* Device.Sync.drain({ within: "0 millis" })
				expect(yield* pendingIds).toEqual([...ids].sort())
				expect(yield* hubHolds(hub, ids)).toEqual([false, false, false])

				yield* Device.Sync.drain({ within: "10 seconds" })
				expect(yield* pendingIds).toEqual([])
				expect(yield* hubHolds(hub, ids)).toEqual([true, true, true])
			}).pipe(Effect.provide(phone.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))))

			// A hub that answers each submit 40 seconds after it is sent, and a
			// device holding more than two batches.
			const slowHub = yield* startHub
			const submits = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([])
			const slowClient = Effect.map(
				clientOf(slowHub),
				(client) =>
					({
						...client,
						SubmitBatch: (...args: Parameters<typeof client.SubmitBatch>) =>
							Ref.update(submits, (sent) => [
								...sent,
								args[0].chains.flatMap((chain) => chain.events.map((e) => String(e.id))),
							]).pipe(
								Effect.andThen(client.SubmitBatch(...args)),
								Effect.tap(() => Effect.sleep(Duration.seconds(40)))
							),
					}) as typeof client
			)
			const toSlowHub = Device.Sync.rpc(slowClient, { bearer: "phone-token" })
			const slowState = Device.Sync.layerStateInMemory
			const slow = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: toSlowHub, push: { selectors: [] }, pull: [], state: slowState })
			// 250 events are more than two batches only while a batch is at most 125 chains: the
			// device's default batch (Sync.layerDevice takes no batch option). A larger default fails here.
			expect(
				Device.PushWorker.defaultConfig.batchSize,
				"C2's slow half needs more than two batches of its 250 events: the default batch is above 125 chains"
			).toBeLessThanOrEqual(125)
			yield* Effect.gen(function* () {
				const ids = yield* scans(250)
				const drain = yield* Effect.forkChild(Device.Sync.drain({ within: "1 minute" }))
				yield* settle
				for (let s = 0; s < 12; s++) {
					yield* TestClock.adjust(Duration.seconds(10))
					yield* settle
				}
				// Done by the 2 minutes the clock moved: a window of 1 minute, overrun by at most one submit.
				expect(drain.pollUnsafe()).toBeDefined()
				yield* Fiber.await(drain)

				const sent = yield* Ref.get(submits)
				// No third cycle.
				expect(sent.length).toBeGreaterThanOrEqual(1)
				expect(sent.length).toBeLessThanOrEqual(2)
				// The first batch is acknowledged; what no cycle sent is still pending.
				const pending = yield* pendingIds
				const first = sent[0] ?? []
				expect(first.length).toBeGreaterThan(0)
				expect(first.filter((id) => pending.includes(id))).toEqual([])
				const sentAtAll = new Set(sent.flat())
				const neverSent = ids.filter((id) => !sentAtAll.has(id))
				expect(neverSent.length).toBeGreaterThan(0)
				expect(neverSent.every((id) => pending.includes(id))).toBe(true)
			}).pipe(Effect.provide(slow.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))))
		}).pipe(Effect.scoped)
	)

	it.effect("#432: Sync.health reports its times as Option<DateTime.Utc>", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			const http = yield* servedOverHttp(hub)
			yield* TestClock.setTime(T)

			const toHub = Device.Sync.rpc(httpClientOf(http.fetch), { bearer: "phone-token" })
			const state = Device.Sync.layerStateInMemory
			const phone = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: toHub, push: { selectors: [] }, pull: [], state })
			yield* Effect.gen(function* () {
				const ids = yield* scans(3)
				yield* Device.Sync.drain({ within: "10 seconds" })
				expect(yield* hubHolds(hub, ids)).toEqual([true, true, true])

				const healthy = yield* Device.Sync.health
				expect(Option.isSome(healthy.lastContactAt)).toBe(true)
				const contact = Option.getOrThrow<DateTime.DateTime>(healthy.lastContactAt)
				expect(DateTime.isDateTime(contact) && DateTime.isUtc(contact)).toBe(true)
				expect(DateTime.toEpochMillis(contact)).toBe(T)
				expect(Option.isNone(healthy.failingSince)).toBe(true)

				// Every call now fails as unreachable.
				const T2 = T + Duration.toMillis(Duration.hours(1))
				yield* TestClock.setTime(T2)
				yield* http.setDown(true)
				yield* scans(1)
				yield* Effect.exit(Device.Sync.drain({ within: "10 seconds" }))

				const failing = yield* Device.Sync.health
				expect(Option.isSome(failing.failingSince)).toBe(true)
				const since = Option.getOrThrow<DateTime.DateTime>(failing.failingSince)
				expect(DateTime.isDateTime(since) && DateTime.isUtc(since)).toBe(true)
				expect(DateTime.toEpochMillis(since)).toBe(T2)
				expect(failing.failureKind).toBe("UNREACHABLE")
			}).pipe(Effect.provide(phone.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))))
		}).pipe(Effect.scoped)
	)

	it.effect("#432: a device pulls its selections into the state it is given", () =>
		Effect.gen(function* () {
			/** C4's run, on a fresh hub and device, its state in the device's backing or in memory. */
			const pullsInto = (kept: "inBacking" | "inMemory") =>
				Effect.gen(function* () {
					const hub = yield* startHub
					yield* onHub(hub, Effect.andThen(scans(4, "cairo"), scans(2, "giza")))
					const backing = ListenableKeyValueStore.memory()
					const toHub = Device.Sync.rpc(clientOf(hub), { bearer: "phone-token" })
					const state = kept === "inBacking" ? Device.Sync.layerStateInBacking(streamStateBacking(backing)) : Device.Sync.layerStateInMemory
					const phone = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: toHub, push: { selectors: [] }, pull: [scansAt({ hub: "cairo" })], state })
					yield* Effect.gen(function* () {
						yield* Device.Sync.drain({ within: "10 seconds" })
						expect(yield* scanCount("cairo")).toBe(4)
						yield* Device.Sync.drain({ within: "10 seconds" })
						expect(yield* scanCount("cairo")).toBe(4)
						yield* onHub(hub, scans(3, "cairo"))
						yield* Device.Sync.drain({ within: "10 seconds" })
						expect(yield* scanCount("cairo")).toBe(7)
						// The selection only: nothing scanned at "giza".
						expect(yield* scanCount("giza")).toBe(0)
					}).pipe(Effect.provide(phone.pipe(Layer.provideMerge(storeOn(backing)))))
					return backing.keys("causalog:stream:").length
				}).pipe(Effect.scoped)

			// The selection's state is kept in the device's backing, or in memory.
			expect(yield* pullsInto("inBacking")).toBeGreaterThan(0)
			expect(yield* pullsInto("inMemory")).toBe(0)
		})
	)

	it.effect("#432: Sync.http reaches a hub served over HTTP", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			const http = yield* servedOverHttp(hub)

			const toHub = Device.Sync.http("http://hub.test/rpc", { bearer: "phone-token" })
			const state = Device.Sync.layerStateInMemory
			const phone = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: toHub, push: { selectors: [] }, pull: [], state })
			yield* Effect.gen(function* () {
				const ids = yield* scans(3)
				yield* Device.Sync.drain({ within: "10 seconds" })
				expect(yield* pendingIds).toEqual([])
				expect(yield* hubHolds(hub, ids)).toEqual([true, true, true])
			}).pipe(
				Effect.provide(
					phone.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())), Layer.provide(http.httpClient))
				)
			)

			const toHubRefused = Device.Sync.http("http://hub.test/rpc", { bearer: "wrong" })
			const refusedState = Device.Sync.layerStateInMemory
			const refused = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: toHubRefused, push: { selectors: [] }, pull: [], state: refusedState })
			const exit = yield* Effect.exit(
				Effect.gen(function* () {
					yield* scans(3)
					return yield* Device.Sync.drain({ within: "10 seconds" })
				}).pipe(
					Effect.provide(
						refused.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())), Layer.provide(http.httpClient))
					)
				)
			)
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(SyncAuthDenied)
		}).pipe(Effect.scoped)
	)

	it.effect("#432: push.holdBack keeps recent events back", () =>
		Effect.gen(function* () {
			/** Two events, 3 hours and 10 minutes before T, then a drain at T holding back `holdBack`. */
			const pushedAtT = (holdBack: "2 hours" | undefined) =>
				Effect.gen(function* () {
					const hub = yield* startHub
					const toHub = Device.Sync.rpc(clientOf(hub), { bearer: "phone-token" })
					const state = Device.Sync.layerStateInMemory
					const phone = Device.Sync.layerDevice(registry, { origin: "phone-17", hub: toHub, push: holdBack === undefined ? { selectors: [] } : { selectors: [], holdBack }, pull: [], state })
					return yield* Effect.gen(function* () {
						yield* TestClock.setTime(T - Duration.toMillis(Duration.hours(3)))
						const old = yield* scan("cairo")
						yield* TestClock.setTime(T - Duration.toMillis(Duration.minutes(10)))
						const recent = yield* scan("cairo")
						yield* TestClock.setTime(T)
						yield* Device.Sync.drain({ within: "10 seconds" })
						return {
							pending: yield* pendingIds,
							onHub: yield* hubHolds(hub, [old, recent]),
							old,
							recent,
						}
					}).pipe(Effect.provide(phone.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))))
				}).pipe(Effect.scoped)

			const held = yield* pushedAtT("2 hours")
			expect(held.pending).toEqual([held.recent])
			expect(held.onHub).toEqual([true, false])

			const all = yield* pushedAtT(undefined)
			expect(all.pending).toEqual([])
			expect(all.onHub).toEqual([true, true])
		})
	)
})

describe("Sync.drain's order (G5b-1)", () => {
	it.effect("pushes what the device holds before it pulls its selections", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			yield* onHub(hub, scans(4, "cairo"))

			// The calls the device makes, in order: a push is a SubmitBatch, a pull a FetchByFilter.
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const logged = Effect.map(
				clientOf(hub),
				(client) =>
					({
						...client,
						SubmitBatch: (...args: Parameters<typeof client.SubmitBatch>) =>
							Ref.update(calls, (sent) => [...sent, "SubmitBatch"]).pipe(Effect.andThen(client.SubmitBatch(...args))),
						FetchByFilter: (...args: Parameters<typeof client.FetchByFilter>) =>
							Ref.update(calls, (sent) => [...sent, "FetchByFilter"]).pipe(
								Effect.andThen(client.FetchByFilter(...args))
							),
					}) as typeof client
			)
			const phone = Device.Sync.layerDevice(registry, {
				origin: "phone-17",
				hub: Device.Sync.rpc(logged, { bearer: "phone-token" }),
				push: { selectors: [] },
				pull: [scansAt({ hub: "cairo" })],
				state: Device.Sync.layerStateInMemory,
			})
			yield* Effect.gen(function* () {
				// The device holds 2 pending events its own selection matches.
				const ids = yield* scans(2, "cairo")
				const report = yield* Device.Sync.drain({ within: "10 seconds" })
				expect(report.pushed.acked).toBe(2)
				expect(report.pulled.stoppedBy).toBe("DONE")
				expect(report.pulled.runs).toHaveLength(1)
				expect(yield* pendingIds).toEqual([])
				expect(yield* hubHolds(hub, ids)).toEqual([true, true])
				expect(yield* scanCount("cairo")).toBe(6)
			}).pipe(Effect.provide(phone.pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))))

			const sent = yield* Ref.get(calls)
			expect(sent).toContain("SubmitBatch")
			expect(sent).toContain("FetchByFilter")
			// Every push reached the hub before the first pull.
			expect(sent.lastIndexOf("SubmitBatch")).toBeLessThan(sent.indexOf("FetchByFilter"))
		}).pipe(Effect.scoped)
	)
})

/** The in-process client of `hub`, with some calls replaced; `calls` logs each call's name, in order. */
const clientWith = (
	hub: HubContext,
	calls: Ref.Ref<ReadonlyArray<string>>,
	replace: (client: Effect.Success<ReturnType<typeof clientOf>>) => Partial<Effect.Success<ReturnType<typeof clientOf>>>
) =>
	Effect.map(clientOf(hub), (client) => {
		const replaced = { ...client, ...replace(client) }
		const logged = (name: "SubmitBatch" | "FetchByFilter") =>
			((...args: ReadonlyArray<unknown>) =>
				Ref.update(calls, (sent) => [...sent, name]).pipe(
					Effect.andThen((replaced[name] as (...a: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown>)(...args))
				)) as never
		return { ...replaced, SubmitBatch: logged("SubmitBatch"), FetchByFilter: logged("FetchByFilter") } as typeof client
	})

/** A device of `hub` through `client`, pulling `pull`, with its state in memory. */
const deviceThrough = (
	client: Effect.Effect<Effect.Success<ReturnType<typeof clientOf>>, never, Effect.Services<ReturnType<typeof clientOf>>>,
	pull: ReadonlyArray<ReturnType<typeof scansAt>>
) =>
	Device.Sync.layerDevice(registry, {
		origin: "phone-17",
		hub: Device.Sync.rpc(client, { bearer: "phone-token" }),
		push: { selectors: [] },
		pull,
		state: Device.Sync.layerStateInMemory,
	})

/** The device store's `SyncQueue`, whose pending chains cannot be read. */
const brokenQueue = Layer.effect(
	SyncQueue,
	Effect.map(SyncQueue, (queue) => ({
		...queue,
		getPendingChains: () => Effect.fail(new StorageUnreachable({ message: "disk I/O error" })),
	}))
)

/** The device store's `SyncInbox`, which cannot store what it pulls. */
const brokenInbox = Layer.effect(
	SyncInbox,
	Effect.map(SyncInbox, (inbox) => ({
		...inbox,
		replicateFromRemote: () => Effect.fail(new StorageUnreachable({ message: "disk full" })),
	}))
)

/** `Sync.health`'s failure, its start as epoch ms. */
const failure = Effect.map(Device.Sync.health, (h) => ({
	failureKind: h.failureKind,
	failingSince: Option.map(h.failingSince, DateTime.toEpochMillis),
	lastFailure: h.lastFailure,
}))

describe("Sync.drain's failures and window", () => {
	it.effect("a push the hub does not answer is recorded in health, and nothing is pulled", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T)
			const hub = yield* startHub
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const client = clientWith(hub, calls, () => ({
				SubmitBatch: (() => Effect.fail(new HubUnreachable({ message: "link down" }))) as never,
			}))
			yield* Effect.gen(function* () {
				yield* scans(2)
				const report = yield* Device.Sync.drain({ within: "10 seconds" })
				expect(report.pushed.stoppedBy).toBe("UNREACHABLE")
				expect(report.pulled).toEqual({ runs: [], stoppedBy: "NOT_RUN" })
				const health = yield* failure
				expect(health.failureKind).toBe("UNREACHABLE")
				expect(health.failingSince).toEqual(Option.some(T))
				expect(yield* pendingIds).toHaveLength(2)
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))
				)
			)
			expect(yield* Ref.get(calls)).toEqual(["SubmitBatch"])
		}).pipe(Effect.scoped)
	)

	it.effect("a push whose store fails is recorded in health as STORAGE_FAILED", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T)
			const hub = yield* startHub
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const client = clientWith(hub, calls, () => ({}))
			yield* Effect.gen(function* () {
				const report = yield* Device.Sync.drain({ within: "10 seconds" })
				expect(report.pushed.stoppedBy).toBe("STORAGE_FAILED")
				expect(report.pulled.stoppedBy).toBe("NOT_RUN")
				expect(yield* failure).toEqual({
					failureKind: "STORAGE_FAILED",
					failingSince: Option.some(T),
					lastFailure: Option.some("disk I/O error"),
				})
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(
						Layer.provide(brokenQueue),
						Layer.provideMerge(storeOn(ListenableKeyValueStore.memory()))
					)
				)
			)
			expect(yield* Ref.get(calls)).toEqual([])
		}).pipe(Effect.scoped)
	)

	it.effect("a pull the hub does not answer, after a good push, is recorded in health", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T)
			const hub = yield* startHub
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const client = clientWith(hub, calls, () => ({
				FetchByFilter: (() => Effect.fail(new HubUnreachable({ message: "link down" }))) as never,
			}))
			yield* Effect.gen(function* () {
				yield* scans(2)
				const report = yield* Device.Sync.drain({ within: "10 seconds" })
				expect(report.pushed).toMatchObject({ stoppedBy: "DONE", acked: 2 })
				expect(report.pulled).toMatchObject({ runs: [], stoppedBy: "UNREACHABLE" })
				const health = yield* failure
				expect(health.failureKind).toBe("UNREACHABLE")
				expect(health.failingSince).toEqual(Option.some(T))
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))
				)
			)
		}).pipe(Effect.scoped)
	)

	it.effect("a pull whose store fails is recorded in health as STORAGE_FAILED", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(T)
			const hub = yield* startHub
			yield* onHub(hub, scans(2, "cairo"))
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const client = clientWith(hub, calls, () => ({}))
			yield* Effect.gen(function* () {
				const report = yield* Device.Sync.drain({ within: "10 seconds" })
				expect(report.pushed.stoppedBy).toBe("DONE")
				expect(report.pulled).toMatchObject({ runs: [], stoppedBy: "STORAGE_FAILED" })
				const health = yield* failure
				expect(health.failureKind).toBe("STORAGE_FAILED")
				expect(health.failingSince).toEqual(Option.some(T))
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(
						Layer.provide(brokenInbox),
						Layer.provideMerge(storeOn(ListenableKeyValueStore.memory()))
					)
				)
			)
		}).pipe(Effect.scoped)
	)

	it.effect("a pull the hub refuses the device's token for fails the drain with SyncAuthDenied", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const client = clientWith(hub, calls, () => ({
				FetchByFilter: (() => Effect.fail(new SyncAuthDenied())) as never,
			}))
			const exit = yield* Effect.exit(
				Device.Sync.drain({ within: "10 seconds" }).pipe(
					Effect.provide(
						deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(
							Layer.provideMerge(storeOn(ListenableKeyValueStore.memory()))
						)
					)
				)
			)
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(SyncAuthDenied)
		}).pipe(Effect.scoped)
	)

	it.effect("a window that closes during the first selection runs no other", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			yield* onHub(hub, Effect.andThen(scans(2, "cairo"), scans(2, "giza")))
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			// Each page is answered, then 20 seconds pass before the device has it.
			const client = clientWith(hub, calls, (c) => ({
				FetchByFilter: ((...args: Parameters<typeof c.FetchByFilter>) =>
					c.FetchByFilter(...args).pipe(Effect.tap(() => Effect.sleep(Duration.seconds(20))))) as never,
			}))
			yield* Effect.gen(function* () {
				const drain = yield* Effect.forkChild(Device.Sync.drain({ within: "10 seconds" }))
				yield* settle
				yield* TestClock.adjust(Duration.seconds(10))
				yield* settle
				expect(drain.pollUnsafe()).toBeDefined()
				const report = yield* Fiber.join(drain)
				expect(report.pulled).toEqual({ runs: [], stoppedBy: "DEADLINE" })
				expect(yield* scanCount("giza")).toBe(0)
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" }), scansAt({ hub: "giza" })]).pipe(
						Layer.provideMerge(storeOn(ListenableKeyValueStore.memory()))
					)
				)
			)
			// One FetchByFilter, the first selection's: the second never ran.
			expect(yield* Ref.get(calls)).toEqual(["FetchByFilter"])
		}).pipe(Effect.scoped)
	)

	it.effect("a window the push uses up leaves the pull not begun, for the window", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			// Each submit is answered, then 40 seconds pass: past the window of 30.
			const client = clientWith(hub, calls, (c) => ({
				SubmitBatch: ((...args: Parameters<typeof c.SubmitBatch>) =>
					c.SubmitBatch(...args).pipe(Effect.tap(() => Effect.sleep(Duration.seconds(40))))) as never,
			}))
			yield* Effect.gen(function* () {
				// More than one batch: the push has more to send when the window closes.
				yield* scans(150)
				const drain = yield* Effect.forkChild(Device.Sync.drain({ within: "30 seconds" }))
				yield* settle
				for (let s = 0; s < 4; s++) {
					yield* TestClock.adjust(Duration.seconds(10))
					yield* settle
				}
				const report = yield* Fiber.join(drain)
				expect(report.pushed).toMatchObject({ stoppedBy: "DEADLINE", cycles: 1 })
				expect(report.pulled).toEqual({ runs: [], stoppedBy: "DEADLINE" })
				expect(yield* pendingIds).toHaveLength(50)
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))
				)
			)
			expect(yield* Ref.get(calls)).toEqual(["SubmitBatch"])
		}).pipe(Effect.scoped)
	)

	it.effect("a window of 0 neither pushes nor pulls, and says so", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			yield* onHub(hub, scans(2, "cairo"))
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const client = clientWith(hub, calls, () => ({}))
			yield* Effect.gen(function* () {
				yield* scans(2)
				const report = yield* Device.Sync.drain({ within: 0 })
				expect(report).toEqual({
					pushed: { cycles: 0, acked: 0, stoppedBy: "DEADLINE" },
					pulled: { runs: [], stoppedBy: "DEADLINE" },
				})
				expect(yield* pendingIds).toHaveLength(2)
				expect(yield* scanCount("cairo")).toBe(2)
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))
				)
			)
			expect(yield* Ref.get(calls)).toEqual([])
		}).pipe(Effect.scoped)
	)

	it.effect("a large first pull stops at the window and the next drain resumes it", () =>
		Effect.gen(function* () {
			const hub = yield* startHub
			yield* onHub(hub, scans(250, "cairo"))
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			// Each page (100 events) is answered, then 10 seconds pass before the device has it.
			const client = clientWith(hub, calls, (c) => ({
				FetchByFilter: ((...args: Parameters<typeof c.FetchByFilter>) =>
					c.FetchByFilter(...args).pipe(Effect.tap(() => Effect.sleep(Duration.seconds(10))))) as never,
			}))
			yield* Effect.gen(function* () {
				// 15 seconds: the first page lands at 10, the second is cut at 15.
				const first = yield* Effect.forkChild(Device.Sync.drain({ within: "15 seconds" }))
				yield* settle
				for (let s = 0; s < 3; s++) {
					yield* TestClock.adjust(Duration.seconds(5))
					yield* settle
				}
				expect(first.pollUnsafe(), "the drain ends at its window").toBeDefined()
				expect((yield* Fiber.join(first)).pulled).toEqual({ runs: [], stoppedBy: "DEADLINE" })
				expect(yield* scanCount("cairo")).toBe(100)

				// The next drain resumes from the first page's cursor: 2 more pages and a count.
				const before = (yield* Ref.get(calls)).length
				const second = yield* Effect.forkChild(Device.Sync.drain({ within: "1 minute" }))
				yield* settle
				for (let s = 0; s < 6; s++) {
					yield* TestClock.adjust(Duration.seconds(10))
					yield* settle
				}
				const report = yield* Fiber.join(second)
				expect(report.pulled.stoppedBy).toBe("DONE")
				expect(report.pulled.runs[0]?.fetched).toBe(150)
				expect(yield* scanCount("cairo")).toBe(250)
				expect((yield* Ref.get(calls)).length - before).toBe(3)
			}).pipe(
				Effect.provide(
					deviceThrough(client, [scansAt({ hub: "cairo" })]).pipe(Layer.provideMerge(storeOn(ListenableKeyValueStore.memory())))
				)
			)
		}).pipe(Effect.scoped)
	)
})
