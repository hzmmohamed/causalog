/**
 * #222 (C11): the sync hub on a Durable Object inside `workerd`, where the object hibernates between a device's
 * cycles. The test starts the harness of `Workerd.test.ts` (`./workerd/Harness.ts`) and asks its Worker for these
 * routes, which the Worker (`./workerd/Worker.ts`) serves with `SyncHub.make`; until it has them, the test fails at
 * the first of them. The device is a real one, in Node (`Sync.layerDevice` on a memory store, `Sync.http`).
 *
 * ```text
 * The object named <name>: a unit store (UnitStore.layer) of the library registry below, opened with the epoch the
 * request names in `epoch` (1 without one; opened again when it changes), and SyncHub.make over it: every event
 * admitted by standing (Admission.everything), everything served (Receive.everything),
 * BackupSafe.behind({ events: 5 }), the default clockAhead (5 minutes); its callers authenticated by
 * Authentication.test({ "phone-token": { subject: "phone" }, "tablet-token": { subject: "tablet" } }).
 *
 *   library: Library { BookAdded, MemberJoined, FineCharged: { n: number }, one fact per n, authoring "device" },
 *            Quarantine: Quarantine.events (@causalog/sync/hub)
 *
 * POST /hub/<name>/rpc?epoch=<n>         the sync RPCs, as Sync.http sends them (HTTP, NDJSON)
 * GET  /hub/<name>/instance              -> { instance }: drawn once per instance of the object's class
 * GET  /hub/<name>/ledger/<origin>       -> { known: true, sequence } | { known: false }: the DeviceLedger's row
 * GET  /hub/<name>/quarantined           -> { ids: [eventId] }: the events the QuarantineStore lists
 * ```
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Layer, Schema as S, Stream } from "effect"
import { FetchHttpClient } from "effect/http"

import { EventStore, Model, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { DraftEventChain } from "causalog/store"
import * as Device from "../../../sync/src/device.js"
import { Quarantine } from "../../../sync/src/hub.js"
import { start } from "./workerd/Harness.js"

import type { Workerd } from "./workerd/Harness.js"

const library = Registry.define({
	Library: {
		BookAdded: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
		MemberJoined: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
		FineCharged: { payload: { n: S.Number }, oneFactPer: ["n"], authoring: "device" },
	},
	Quarantine: Quarantine.events,
})
const kit = Model.kit(library)
const everything = kit.Filter.tag("BookAdded", "MemberJoined", "FineCharged")

/** `workerd` on the harness's Worker, its storage in a directory of its own, for the length of `body`. */
const withWorkerd = async <A>(body: (workerd: Workerd) => Promise<A>): Promise<A> => {
	const dir = mkdtempSync(join(tmpdir(), "causalog-hub-"))
	const workerd = await start({ dir })
	try {
		return await body(workerd)
	} finally {
		await workerd.stop()
		rmSync(dir, { recursive: true, force: true })
	}
}

/** A GET to the Worker; its JSON body, failing on any status but 200. */
const get = async (workerd: Workerd, path: string) => {
	const response = await fetch(`${workerd.url}${path}`)
	const text = await response.text()
	if (response.status !== 200) throw new Error(`GET ${path} answered ${response.status}: ${text}`)
	return JSON.parse(text) as Record<string, unknown>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Leaves the object idle until workerd evicts it (its instance changes); at most 30 seconds. */
const evicted = async (workerd: Workerd, name: string) => {
	const instance = (await get(workerd, `/hub/${name}/instance`)).instance
	// Each look wakes the object, so each waits a whole idle spell first.
	let now = instance
	for (const wait of [12_000, 12_000, 6_000]) {
		await sleep(wait)
		now = (await get(workerd, `/hub/${name}/instance`)).instance
		if (now !== instance) break
	}
	expect(now, `${name} was evicted within 30 seconds`).not.toBe(instance)
}

/** The hub's RPCs for the object `name` with the epoch `epoch()` names; every request and answer, recorded. */
const hubOf = (workerd: Workerd, name: string, epoch: () => number) => {
	const calls: Array<{ readonly rpc: string; readonly request: string; readonly response: string }> = []
	const fetchHub = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const original = new Request(input, init)
		const body = await original.text()
		const response = await fetch(`${workerd.url}/hub/${name}/rpc?epoch=${epoch()}`, {
			method: original.method,
			headers: original.headers,
			body,
		})
		const text = await response.text()
		const rpc = /"tag":"([A-Za-z]+)"/.exec(body)?.[1] ?? "?"
		calls.push({ rpc, request: body, response: text })
		return new Response(text, { status: response.status, headers: response.headers })
	}) as typeof globalThis.fetch
	return { fetch: fetchHub, calls }
}

/** Every event of the library a device pulls. */
const shelf = Device.ReplicationStream.make("shelf", (_: { readonly all: true }) => everything)

/** A device on a memory store, connected with `Sync.http` through `fetch`; built in the scope. */
const deviceOn = (origin: string, bearer: string, fetch: typeof globalThis.fetch) =>
	Layer.build(
		Layer.fresh(
			Device.Sync.layerDevice(library, {
				origin,
				hub: Device.Sync.http("http://library.test/rpc", { bearer }),
				push: { selectors: [] },
				pull: [shelf({ all: true })],
				state: Device.Sync.layerStateInMemory,
			}).pipe(
				Layer.provideMerge(Memory.layer(library)),
				Layer.provide(Layer.fresh(FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))))
			)
		)
	)

/** Appends `count` events of `tag` numbered from `from`, each its own chain, at `occurredAt` if given; their ids. */
const appendEach = (tag: "BookAdded" | "MemberJoined" | "FineCharged", from: number, count: number, occurredAt?: DateTime.Utc) =>
	Effect.forEach(Array.from({ length: count }, (_, i) => from + i), (n) =>
		Effect.flatMap(EventStore, (store) =>
			store.append(
				DraftEventChain.make(library).add({
					tag,
					payload: { n },
					backlinks: {},
					...(occurredAt === undefined ? {} : { occurredAt }),
				} as never)
			)
		).pipe(Effect.map((result) => String(result.all[0])))
	)

/** The ids of every library event the store in context holds. */
const held = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(everything))).pipe(
	Effect.map((events) => Array.from(events, (event) => String((event as { readonly id: string }).id)))
)

const drain = Device.Sync.drain({ within: "20 seconds" })

type Call = { readonly rpc: string; readonly request: string; readonly response: string }

/** How many times the answers to `rpc` among `calls` carry the event `id`. */
const timesIn = (calls: ReadonlyArray<Call>, rpc: string, id: string) =>
	calls.filter((call) => call.rpc === rpc).reduce((sum, call) => sum + call.response.split(`"id":"${id}"`).length - 1, 0)

/**
 * The pages a device's pull asked for among `calls`: every `FetchByFilter` of `tag` but the one-row request a
 * resumed pull sends for the seed's whole count.
 */
const pagesOf = (calls: ReadonlyArray<Call>, tag: string) =>
	calls.filter(
		(call) => call.rpc === "FetchByFilter" && call.request.includes(`"eventTag":"${tag}"`) && !/"limit":1[,}]/.test(call.request)
	)

/** The `nextCursor` of an answer, as the JSON string it was sent as; none when the page was the last. */
const nextCursorOf = (call: Call): string | undefined => /"nextCursor":("(?:[^"\\]|\\.)*")/.exec(call.response)?.[1]

describe("#222: the sync hub on a Durable Object, in workerd", () => {
	it.fails(
		"#222: a device goes on syncing after the hub hibernated",
		async () => {
			await withWorkerd((workerd) =>
				Effect.runPromise(
					Effect.gen(function* () {
						let epoch = 1
						const toPhone = hubOf(workerd, "shelf", () => epoch)
						const toTablet = hubOf(workerd, "shelf", () => epoch)
						const phone = yield* deviceOn("phone", "phone-token", toPhone.fetch)
						const tablet = yield* deviceOn("tablet", "tablet-token", toTablet.fetch)
						const onPhone = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, phone)
						const onTablet = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, tablet)

						// The phone pushes 150 events, more than a page of 100, so its cursor moves, and one claimed a day
						// ahead that the hub quarantines, and pulls.
						const first = yield* onPhone(appendEach("BookAdded", 1, 150))
						const [ahead] = yield* onPhone(appendEach("MemberJoined", 500, 1, DateTime.add(DateTime.nowUnsafe(), { days: 1 })))
						yield* onPhone(drain)
						const quarantinedBefore = (yield* Effect.promise(() => get(workerd, "/hub/shelf/quarantined"))).ids
						expect(quarantinedBefore).toContain(ahead)
						const cursor = pagesOf(toPhone.calls, "BookAdded").map(nextCursorOf).filter((c) => c !== undefined).at(-1)
						expect(cursor, "the pull's cursor moved past the first page").toBeDefined()
						const pulledBefore = toPhone.calls.length

						// The object is evicted; it still knows the phone, and still lists the quarantined event.
						yield* Effect.promise(() => evicted(workerd, "shelf"))
						const ledger = yield* Effect.promise(() => get(workerd, "/hub/shelf/ledger/phone"))
						expect(ledger.known).toBe(true)
						expect(ledger.sequence as number).toBeGreaterThanOrEqual(150)
						expect((yield* Effect.promise(() => get(workerd, "/hub/shelf/quarantined"))).ids).toContain(ahead)

						// The tablet pushes 3; the phone pushes 5 more and pulls the tablet's 3, from the cursor it had.
						const fromTablet = yield* onTablet(appendEach("FineCharged", 100, 3))
						yield* onTablet(drain)
						const more = yield* onPhone(appendEach("BookAdded", 151, 5))
						yield* onPhone(drain)
						const onPhoneNow = yield* onPhone(held)
						for (const id of [...first, ...more, ...fromTablet]) expect(onPhoneNow).toContain(id)
						// The pull after the eviction starts from the cursor the phone had.
						const resumed = pagesOf(toPhone.calls.slice(pulledBefore), "BookAdded")
						expect(resumed.length).toBeGreaterThan(0)
						expect(resumed[0]!.request, "the first page after the eviction").toContain(`"cursor":${cursor!}`)
						// No event was fetched twice: not the first page's, below the cursor, nor the new ones. (The events of
						// the last, short page, past the cursor, are asked for again on each cycle: #721.)
						const pages = [...pagesOf(toPhone.calls, "BookAdded"), ...pagesOf(toPhone.calls, "FineCharged")]
						for (const id of [...first.slice(0, 100), ...more, ...fromTablet]) {
							expect(timesIn(pages, "FetchByFilter", id), id).toBe(1)
						}

						// Second set: the unit opened with a raised epoch. The phone sees a new hub instance at its
						// handshake, and offers again the events above its watermark (the last 5: BackupSafe.behind 5).
						const instances = () =>
							toPhone.calls
								.filter((call) => call.rpc === "Handshake")
								.flatMap((call) => [.../"hubInstance":"([^"]+)"/.exec(call.response)?.slice(1) ?? []])
						const before = instances()
						expect(before.length).toBeGreaterThan(0)
						const submitsBefore = toPhone.calls.filter((call) => call.rpc === "SubmitBatch").length
						epoch = 2
						const again = yield* Effect.exit(onPhone(drain))
						expect(Exit.isSuccess(again)).toBe(true)
						const after = instances().slice(before.length)
						expect(after.length).toBeGreaterThan(0)
						expect(after[0]).not.toBe(before.at(-1))
						const offered = toPhone.calls
							.filter((call) => call.rpc === "SubmitBatch")
							.slice(submitsBefore)
							.map((call) => call.request)
							.join("\n")
						for (const id of more) expect(offered, `${id} above the watermark`).toContain(id)
						for (const id of first) expect(offered, `${id} below the watermark`).not.toContain(id)
					}).pipe(Effect.scoped) as Effect.Effect<void, unknown, never>
				)
			)
		},
		120_000
	)
})
