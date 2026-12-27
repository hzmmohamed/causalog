/**
 * #533 (SY-5, SY-6, X-3's sync half): sync's names say what each part holds. The device's push worker is
 * `PushWorker` and the root's client of the hub is `HubClient`; a trusted hub is built one way,
 * `Sync.layerHubTrusted`; every Layer is named `layer…`, none `…Live`, and no two names differ by case alone; a
 * selection is made with `ReplicationStream.make`. The stored keys and the wire stay as they are.
 *
 * The names are read from the entries' module objects (`await import`), so the lists compile today and fail on
 * their contents. The tests that build a hub and devices use the new names through the namespace imports below.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S } from "effect"

import * as Authentication from "../../../causalog/src/Authentication.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import * as Model from "../../../causalog/src/Model.js"
import { sequencePosition } from "../../../causalog/src/Position.js"
import * as Registry from "../../../causalog/src/Registry.js"
import * as Device from "../device.js"
import * as HubEntry from "../hub.js"
import * as Root from "../index.js"

const registry = Registry.define({
	Shipping: {
		PackageScanned: { payload: { hub: S.String }, oneFactPer: "occurrence", authoring: "device" },
	},
})

const Scans = Model.kit(registry)
const Filter = Scans.Filter

/** The hub's identity provider: the phone's token. */
const provider = Authentication.test({ "phone-token": { subject: "phone-user" } })

/** One PackageScanned at `hub`, its own chain, on the store in context. */
const scan = (hub: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("scan", { tag: "PackageScanned", payload: { hub }, backlinks: {} }))
	).pipe(Effect.map((result) => result.ids.scan))

const BUDGET = { batchSize: 10, maxEventsPerBatch: 100, deadline: Number.MAX_SAFE_INTEGER }

const handshakeRequest = () => Root.SyncProtocol.handshakeRequest(registry, "phone-1")

/** What `f` throws, or `undefined`. */
const thrownBy = (f: () => unknown): unknown => {
	try {
		f()
		return undefined
	} catch (error) {
		return error
	}
}

/** The three entries, by name. */
const entries = async (): Promise<ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]>> => [
	["root", await import("../index.js")],
	["device", await import("../device.js")],
	["hub", await import("../hub.js")],
]

const isModule = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && Object.prototype.toString.call(value) === "[object Module]"

/** For each `[label, namespace, names]`, the names the namespace lacks (`label.name missing`). */
const lacking = (rows: ReadonlyArray<readonly [string, unknown, ReadonlyArray<string>]>): Array<string> =>
	rows.flatMap(([label, space, names]) =>
		names.filter((name) => !isModule(space) || !(name in space)).map((name) => `${label}.${name} missing`)
	)

/** For each `[label, namespace, names]`, the names the namespace still has (`label.name kept`). */
const keeping = (rows: ReadonlyArray<readonly [string, unknown, ReadonlyArray<string>]>): Array<string> =>
	rows.flatMap(([label, space, names]) =>
		names.filter((name) => isModule(space) && name in space).map((name) => `${label}.${name} kept`)
	)

/** A space of names: an entry's exports, or a namespace's members, labelled by `prefix` (empty for an entry). */
interface Space {
	readonly prefix: string
	readonly members: Readonly<Record<string, unknown>>
}

/**
 * The names of `spaces` off the rule: the Layers not named `layer` or `layer` and an uppercase letter, the names
 * ending in `Live`, and the pairs of one space that are equal ignoring case.
 */
const audit = (spaces: ReadonlyArray<Space>) => {
	const misnamed: Array<string> = []
	const live: Array<string> = []
	const pairs: Array<string> = []
	let layers = 0
	for (const { prefix, members } of spaces) {
		const names = Object.keys(members)
		for (const name of names) {
			const label = prefix === "" ? name : `${prefix}.${name}`
			if (Layer.isLayer(members[name])) {
				layers++
				if (!/^layer($|[A-Z])/.test(name)) misnamed.push(label)
			}
			if (name.endsWith("Live")) live.push(label)
		}
		for (let i = 0; i < names.length; i++)
			for (let j = i + 1; j < names.length; j++)
				if (names[i]!.toLowerCase() === names[j]!.toLowerCase()) {
					const at = prefix === "" ? "" : `${prefix}.`
					pairs.push(`${at}${names[i]} with ${at}${names[j]}`)
				}
	}
	return { misnamed, live, pairs, layers }
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The git-tracked TypeScript files under packages/<name>/src, outside the tests. */
const sources = (): Array<string> =>
	execFileSync("git", ["ls-files", "-z", "--", "packages"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter(
			(path) =>
				/^packages\/[^/]+\/src\//.test(path) &&
				path.endsWith(".ts") &&
				!/(^|\/)test\//.test(path) &&
				!path.endsWith(".test.ts") &&
				!path.endsWith(".test.types.ts")
		)

/** `text` with its comments replaced by spaces (newlines kept), its strings and templates left as they are. */
const blankComments = (text: string): string => {
	let out = ""
	let i = 0
	while (i < text.length) {
		const c = text[i]!
		const next = text[i + 1]
		if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") {
				out += " "
				i++
			}
		} else if (c === "/" && next === "*") {
			out += "  "
			i += 2
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
				out += text[i] === "\n" ? "\n" : " "
				i++
			}
			out += "  "
			i += 2
		} else if (c === '"' || c === "'" || c === "`") {
			out += c
			i++
			while (i < text.length && text[i] !== c) {
				if (text[i] === "\\") {
					out += text[i]
					i++
				}
				out += text[i]
				i++
			}
			out += text[i] ?? ""
			i++
		} else {
			out += c
			i++
		}
	}
	return out
}

const DECLARATION = /\bexport\s+(?:declare\s+)?(?:const|let|(?:async\s+)?function\s*\*?|(?:abstract\s+)?class)\s+([A-Za-z_$][\w$]*)/g
const EXPORT_LIST = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g
const RENAMED = /\bas\s+([A-Za-z_$][\w$]*)/g

/** The names `source` declares ending in `Live`: an exported const, let, function or class, or an export list's `as`. */
const liveNames = (source: string): Array<string> => {
	const text = blankComments(source)
	const names = [...text.matchAll(DECLARATION)].map((match) => match[1]!)
	for (const list of text.matchAll(EXPORT_LIST)) for (const match of list[1]!.matchAll(RENAMED)) names.push(match[1]!)
	return names.filter((name) => name.endsWith("Live"))
}

describe("#533: sync's names", () => {
	it.fails("#533: the sync entries name each part for what it holds, and the old names are gone", async () => {
		const device = (await import("../device.js")) as Readonly<Record<string, unknown>>
		const root = (await import("../index.js")) as Readonly<Record<string, unknown>>
		const hub = (await import("../hub.js")) as Readonly<Record<string, unknown>>

		const deviceRows = [
			["PushWorker", device["PushWorker"], ["PushWorker", "layer", "pushOnce", "drainPending", "handshake", "defaultConfig"]],
			["PushScheduler", device["PushScheduler"], ["layer", "make", "defaultConfig"]],
			["Replicator", device["Replicator"], ["Replicator", "make", "layer"]],
			["StreamState", device["StreamState"], ["layerMemory", "layerKv"]],
			["ReplicationStream", device["ReplicationStream"], ["make", "constant"]],
			["Sync", device["Sync"], ["Device", "layerDevice", "layerStateInMemory", "layerStateInBacking", "drain", "health", "http", "rpc"]],
		] as const
		const deviceGone = [
			["PushWorker", device["PushWorker"], ["SyncWorker", "SyncWorkerLive", "defaultWorkerConfig"]],
			["PushScheduler", device["PushScheduler"], ["PushSchedulerLive", "defaultPushSchedulerConfig"]],
			["Replicator", device["Replicator"], ["makeReplicator", "ReplicatorLive"]],
			["StreamState", device["StreamState"], ["makeMemoryStreamStateStore", "makeKVStreamStateStore"]],
			["ReplicationStream", device["ReplicationStream"], ["define"]],
			["Sync", device["Sync"], ["device", "stateInMemory", "stateInBacking"]],
		] as const
		const exportingSyncClient = [root, device, hub].filter((entry) => "SyncClient" in entry).length
		expect({ missing: lacking(deviceRows), kept: keeping(deviceGone), exportingSyncClient }).toEqual({
			missing: [],
			kept: [],
			exportingSyncClient: 0,
		})

		// Second set: the root and the hub.
		const hubRows = [
			["HubClient", root["HubClient"], ["rpc", "layerRpc", "submitWithinBytes"]],
			[
				"SyncRpcMiddleware",
				root["SyncRpcMiddleware"],
				["layerAuthentication", "layerCredentialsClient", "layerBearerClient", "layerProtocol", "layerProtocolClient"],
			],
			["Sync", hub["Sync"], ["layerHub", "layerHubTrusted"]],
			["SyncServer", hub["SyncServer"], ["layer", "make"]],
			["SyncRpcServer", hub["SyncRpcServer"], ["layer"]],
		] as const
		const hubGone = [
			[
				"SyncRpcMiddleware",
				root["SyncRpcMiddleware"],
				[
					"syncAuthentication",
					"syncCredentialsClient",
					"syncBearerClient",
					"syncProtocolClient",
					"SyncProtocolClient",
					"SyncProtocolCheck",
				],
			],
			["Sync", hub["Sync"], ["hub"]],
			["SyncServer", hub["SyncServer"], ["SyncServerLive", "layerTrusted"]],
			["SyncRpcServer", hub["SyncRpcServer"], ["EventSyncHandlers"]],
		] as const
		const exportingSyncHub = [root, device, hub].filter((entry) => "SyncHub" in entry).length
		expect({ missing: lacking(hubRows), kept: keeping(hubGone), exportingSyncHub }).toEqual({
			missing: [],
			kept: [],
			exportingSyncHub: 0,
		})
	})

	it.effect.fails("#533: a trusted hub is built one way, and answers the watermark it declares", () =>
		Effect.gen(function* () {
			/** `chains` scans pushed by a phone to a fresh trusted hub declaring `backupSafe`, and its next handshake. */
			const pushed = (backupSafe: HubEntry.BackupSafe.BackupSafe, chains: number) =>
				Effect.gen(function* () {
					// @ts-expect-error #533: not built yet
					const trusted = HubEntry.Sync.layerHubTrusted({ backupSafe })
					// @ts-expect-error #533: not built yet
					const authentication = Root.SyncRpcMiddleware.layerAuthentication().pipe(Layer.provide(Authentication.layer(provider)))
					// @ts-expect-error #533: not built yet
					const credentials = Root.SyncRpcMiddleware.layerBearerClient("phone-token")
					// @ts-expect-error #533: not built yet
					const protocol = Root.SyncRpcMiddleware.layerProtocolClient()
					// @ts-expect-error #533: not built yet
					const toHub = (client: Device.Sync.SyncRpcClient) => Root.HubClient.rpc(client, { origin: "phone-1" })
					// @ts-expect-error #533: not built yet
					const scheduler = Device.PushScheduler.layer("phone-1")

					const hubStore = Layer.fresh(Layer.mergeAll(trusted, authentication).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry)))))
					const hubPort = Layer.effect(Root.Hub, Effect.map(RpcTest.makeClient(Root.SyncRpc.EventSyncRpcs), toHub)).pipe(
						Layer.provide(Layer.mergeAll(hubStore, credentials, protocol))
					)
					const phone = Layer.mergeAll(scheduler, hubPort).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))

					return yield* Effect.gen(function* () {
						for (let i = 0; i < chains; i++) yield* scan("cairo")
						// @ts-expect-error #533: not built yet
						const drained = yield* Device.PushWorker.drainPending({ ...BUDGET, handshake: handshakeRequest() })
						// @ts-expect-error #533: not built yet
						const opened = yield* Device.PushWorker.handshake(handshakeRequest())
						return { acked: drained.acked, stoppedBy: drained.stoppedBy, backupSafe: opened.response.backupSafe }
					}).pipe(Effect.provide(phone))
				})

			expect(yield* pushed(HubEntry.BackupSafe.behind({ events: 2 }), 5)).toEqual({
				acked: 5,
				stoppedBy: "DONE",
				backupSafe: sequencePosition(3),
			})

			// Second set: a hub at its head, and one further behind than it holds.
			expect(yield* pushed(HubEntry.BackupSafe.atHead, 4)).toEqual({
				acked: 4,
				stoppedBy: "DONE",
				backupSafe: sequencePosition(4),
			})
			expect(yield* pushed(HubEntry.BackupSafe.behind({ events: 10 }), 3)).toEqual({
				acked: 3,
				stoppedBy: "DONE",
				backupSafe: sequencePosition(0),
			})
		})
	)

	it.fails(
		"#533: every Layer the sync entries export is named layer…, none ends in Live, and no two names differ by case alone",
		async () => {
			// The planted space: the check lists what it should.
			const planted = audit([
				{ prefix: "Planted", members: { FooLive: Layer.empty, layerOk: Layer.empty, Handlers: Layer.empty, thing: 1, Thing: 2 } },
			])
			expect(planted).toEqual({
				misnamed: ["Planted.FooLive", "Planted.Handlers"],
				live: ["Planted.FooLive"],
				pairs: ["Planted.thing with Planted.Thing"],
				layers: 3,
			})

			// Each entry's exports, and each module namespace among them, once.
			const seen = new Set<unknown>()
			const spaces: Array<Space> = []
			let deviceNamespaces = 0
			for (const [entry, exports] of await entries()) {
				spaces.push({ prefix: "", members: exports })
				for (const [name, value] of Object.entries(exports)) {
					if (!isModule(value) || seen.has(value)) continue
					seen.add(value)
					spaces.push({ prefix: name, members: value })
					if (entry === "device") deviceNamespaces++
				}
			}
			const found = audit(spaces)
			expect(found.layers).toBeGreaterThanOrEqual(4)
			expect(deviceNamespaces).toBeGreaterThanOrEqual(6)
			expect({ misnamed: found.misnamed, live: found.live, pairs: found.pairs }).toEqual({ misnamed: [], live: [], pairs: [] })
		}
	)

	it.fails("#533: no package declares a layer named …Live", () => {
		// The matcher lists what it should.
		expect(liveNames("export const ThingLive = Layer.empty\nconst a = 1\nexport { a as BLive }\n// export const CommentLive = 1\n")).toEqual([
			"ThingLive",
			"BLive",
		])

		const paths = sources()
		expect(paths.length).toBeGreaterThanOrEqual(300)
		expect(paths.some((path) => path.startsWith("packages/sync/src/"))).toBe(true)
		expect(paths.some((path) => path.startsWith("packages/projection/src/"))).toBe(true)

		const declared = paths.flatMap((path) =>
			liveNames(readFileSync(join(root, path), "utf8")).map((name) => `${path}: ${name}`)
		)
		expect(declared.sort()).toEqual([
			"packages/projection/src/internal/ModelTable.ts: isLive",
			"packages/testing/src/conformance/store.ts: notLive",
		])
	})

	it.effect.fails("#533: a device assembled from the parts by their new names pushes, and another pulls a selection", () =>
		Effect.gen(function* () {
			// @ts-expect-error #533: not built yet
			const trusted = HubEntry.Sync.layerHubTrusted({ backupSafe: HubEntry.BackupSafe.atHead })
			// @ts-expect-error #533: not built yet
			const authentication = Root.SyncRpcMiddleware.layerAuthentication().pipe(Layer.provide(Authentication.layer(provider)))
			// @ts-expect-error #533: not built yet
			const credentials = Root.SyncRpcMiddleware.layerBearerClient("phone-token")
			// @ts-expect-error #533: not built yet
			const protocol = Root.SyncRpcMiddleware.layerProtocolClient()
			// @ts-expect-error #533: not built yet
			const toHub = (client: Device.Sync.SyncRpcClient) => Root.HubClient.layerRpc(client, { origin: "phone-1" })
			// @ts-expect-error #533: not built yet
			const scheduler = Device.PushScheduler.layer("phone-1", Device.PushScheduler.defaultConfig)
			// @ts-expect-error #533: not built yet
			const replicator = Device.Replicator.layer
			// @ts-expect-error #533: not built yet
			const scansAt = Device.ReplicationStream.make("scansAt", (p: { readonly hub: string }) => Filter.tag("PackageScanned").where({ hub: p.hub }))

			// One hub for every device, as the trusted hub serves it over the RPCs.
			const hubContext = yield* Layer.build(Layer.mergeAll(trusted, authentication).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry)))))
			/** A device's Hub: an RPC client of the hub, sending the phone's token and this code's version. */
			const hubPort = () =>
				Layer.unwrap(Effect.map(RpcTest.makeClient(Root.SyncRpc.EventSyncRpcs), toHub)).pipe(
					Layer.provide(Layer.mergeAll(Layer.succeedContext(hubContext), credentials, protocol))
				)

			// The phone pushes 5 scans, 3 at cairo and 2 at giza.
			const phone = Layer.mergeAll(scheduler, hubPort()).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))
			const drained = yield* Effect.gen(function* () {
				for (const hub of ["cairo", "cairo", "giza", "cairo", "giza"]) yield* scan(hub)
				// @ts-expect-error #533: not built yet
				return yield* Device.PushWorker.drainPending(BUDGET)
			}).pipe(Effect.provide(phone))
			expect({ acked: drained.acked, stoppedBy: drained.stoppedBy }).toEqual({ acked: 5, stoppedBy: "DONE" })

			/** A fresh tablet pulls the scans at `hub`: what its run fetched, and how many scans its store then holds. */
			const pulled = (hub: string) =>
				Effect.gen(function* () {
					const stats = yield* Effect.flatMap(Device.Replicator.Replicator, (r) => r.run(scansAt({ hub })))
					const held = yield* Effect.flatMap(EventStore, (store) => store.count(Filter.tag("PackageScanned")))
					return { fetched: stats.fetched, held }
				}).pipe(
					Effect.provide(
						replicator.pipe(
							Layer.provideMerge(
								Layer.mergeAll(Layer.fresh(Device.StreamState.layerMemory), hubPort(), Layer.fresh(Memory.layer(registry)))
							)
						)
					)
				)

			expect(yield* pulled("cairo")).toEqual({ fetched: 3, held: 3 })
			// Second set: another tablet, giza.
			expect(yield* pulled("giza")).toEqual({ fetched: 2, held: 2 })
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#533: the hub's authentication and the device's credentials and protocol version are layers", () =>
		Effect.gen(function* () {
			// @ts-expect-error #533: not built yet
			const trusted = HubEntry.Sync.layerHubTrusted({ backupSafe: HubEntry.BackupSafe.atHead })
			// @ts-expect-error #533: not built yet
			const authentication = Root.SyncRpcMiddleware.layerAuthentication().pipe(Layer.provide(Authentication.layer(provider)))
			const hubContext = yield* Layer.build(Layer.mergeAll(trusted, authentication).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry)))))

			/** `use` run with a device's Hub: an RPC client of the hub sending `token` (as a bearer, or as headers) and speaking `version`. */
			const through = <A, E>(
				use: Effect.Effect<A, E, Root.Hub>,
				token: string,
				options: { readonly version?: number; readonly headers?: boolean } = {}
			) =>
				Effect.gen(function* () {
					// @ts-expect-error #533: not built yet
					const credentials = options.headers === true ? Root.SyncRpcMiddleware.layerCredentialsClient({ authorization: `Bearer ${token}` }) : Root.SyncRpcMiddleware.layerBearerClient(token)
					// @ts-expect-error #533: not built yet
					const protocol = Root.SyncRpcMiddleware.layerProtocolClient(options.version)
					// @ts-expect-error #533: not built yet
					const toHub = (client: Device.Sync.SyncRpcClient) => Root.HubClient.rpc(client, { origin: "phone-1" })
					const hubPort = Layer.effect(Root.Hub, Effect.map(RpcTest.makeClient(Root.SyncRpc.EventSyncRpcs), toHub)).pipe(
						Layer.provide(Layer.mergeAll(Layer.succeedContext(hubContext), credentials, protocol))
					)
					return yield* use.pipe(Effect.provide(hubPort))
				})

			const handshake = Effect.flatMap(Root.Hub, (hub) => hub.handshake(handshakeRequest()))
			const aliases = Effect.flatMap(Root.Hub, (hub) => hub.fetchAliases(0))

			expect((yield* through(handshake, "phone-token")).protocolVersion).toBe(10)
			expect(yield* through(handshake, "eve-token").pipe(Effect.flip)).toBeInstanceOf(Root.SyncAuthDenied)
			expect((yield* through(handshake, "phone-token", { headers: true })).protocolVersion).toBe(10)

			// Second set: the version the device speaks.
			expect(yield* through(aliases, "phone-token", { version: 9 }).pipe(Effect.flip)).toBeInstanceOf(Root.ProtocolTooOld)
			expect(yield* through(aliases, "phone-token", { version: 11 }).pipe(Effect.flip)).toBeInstanceOf(Root.ProtocolTooNew)
			expect(yield* through(aliases, "phone-token", { version: 10 })).toEqual({ version: 0, rewrites: [] })
			// @ts-expect-error #533: not built yet
			expect(Layer.isLayer(Root.SyncRpcMiddleware.layerProtocol)).toBe(true)
		}).pipe(Effect.scoped)
	)

	it.effect.fails("#533: a selection is made with ReplicationStream.make", () =>
		Effect.gen(function* () {
			// @ts-expect-error #533: not built yet
			const scansAt = Device.ReplicationStream.make("scansAt", (p: { readonly hub: string }) => Filter.tag("PackageScanned").where({ hub: p.hub }))

			const cairo = scansAt({ hub: "cairo" })
			expect(cairo.name).toBe("scansAt")
			expect(cairo.key).toBe(Device.ReplicationStream.constant("scansAt", [Filter.tag("PackageScanned").where({ hub: "cairo" })]).key)

			// Second set: giza, another key.
			const giza = scansAt({ hub: "giza" })
			expect(giza.key).not.toBe(cairo.key)
			expect(giza.key).toBe(Device.ReplicationStream.constant("scansAt", [Filter.tag("PackageScanned").where({ hub: "giza" })]).key)

			// A filter by ids: made without throwing, refused when called.
			const id = yield* scan("cairo").pipe(Effect.provide(Layer.fresh(Memory.layer(registry))))
			// @ts-expect-error #533: not built yet
			const byId = Device.ReplicationStream.make("scanById", (p: { readonly id: typeof id }) => Filter.tag("PackageScanned").only(p.id))
			const refused = thrownBy(() => byId({ id }))
			expect(refused).toBeInstanceOf(Device.ReplicationStream.SelectionNotCarried)
			expect(refused).toMatchObject({ _tag: "SelectionNotCarried", part: "ids" })
		})
	)

	it("#533: a selection's stored key comes from its name and filter only", () => {
		expect(Device.ReplicationStream.constant("scansAt", [Filter.tag("PackageScanned").where({ hub: "cairo" })]).key).toBe(
			"bciqhqnsn5hzhkhxh66g2rnewqbasrhm7bscyi65qfi5k6g5zusslfey"
		)
		expect(Device.ReplicationStream.constant("scansAt", [Filter.tag("PackageScanned").where({ hub: "giza" })]).key).toBe(
			"bciqlltux7vdhq4kk7d5w2a6t2pyq7dupnrha466a3a5hse7umdzwjpq"
		)
	})

	it("#533: the sync RPC group's procedures and protocol version stay", () => {
		const requests = Root.SyncRpc.EventSyncRpcs.requests
		const keys = requests instanceof Map ? [...requests.keys()] : Object.keys(requests)
		expect(keys.sort()).toEqual(["FetchAliases", "FetchByFilter", "FetchEvent", "Handshake", "IsProcessed", "SubmitBatch"])
		expect(Root.SyncProtocol.PROTOCOL_VERSION).toBe(10)
		expect(Root.SyncProtocol.MINIMUM_PROTOCOL_VERSION).toBe(10)
	})
})
