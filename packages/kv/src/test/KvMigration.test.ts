/**
 * The key-value store's layout migrations (MG02, `docs/architecture/evolution.md`
 * §4): a store at layout 1 holding 1,000 pending events (and 500 synced ones)
 * is upgraded in place; a backing that crashes (fails every write from then on)
 * at each phase boundary of the step, and midway through each phase, leaves a
 * store that opens, finishes the step and syncs all 1,000 to a hub with their
 * ids.
 */
import { describe, expect, it } from "@effect/vitest"
import { Context, DateTime, Effect, Exit, Layer, Schema as S, Stream } from "effect"

import { EventStore, Registry } from "causalog"
import { Memory } from "causalog/memory"
import { DraftEventChain, makeLineageEventFilter } from "causalog/store"
// The push cycle, the hub's server and the in-process hub are read from @causalog/sync's sources, and the
// sync ports from the core's, as KvSync.test.ts does.
import { layer as schedulerLayer } from "../../../sync/src/device/PushScheduler.js"
import { drainPending } from "../../../sync/src/device/PushWorker.js"
import { SyncQueue, SyncStatus } from "../../../causalog/src/SyncPorts.js"
import { inProcess } from "../../../sync/src/test/hubInProcess.js"

import { Kv, ListenableKeyValueStore } from "../index.js"
import { KV_LAYOUT_VERSION } from "../Layout.js"
import { kvMigrationSteps, runKvMigrations } from "../Migrations.js"
import { trustedServer } from "../../../sync/src/test/trustedServer.js"
import type { KvMigrationStep } from "../Migrations.js"

const registry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
	},
})

const things = makeLineageEventFilter(registry, "Thing")

const PENDING = 1000
const SYNCED = 500
const prefix = "causalog:"

/** Appends `count` things named from `from`, in chains of 100; their ids in order. */
const appendThings = (from: number, count: number) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.forEach(
			Array.from({ length: Math.ceil(count / 100) }, (_, c) => c),
			(c) => {
				let chain = DraftEventChain.make(registry) as unknown as {
					add: (key: string, draft: unknown) => typeof chain
				}
				const size = Math.min(100, count - c * 100)
				for (let i = 0; i < size; i++) {
					chain = chain.add(`t${i}`, { tag: "Thing", payload: { name: `thing ${from + c * 100 + i}` }, backlinks: {} })
				}
				return store
					.append(chain as unknown as Parameters<typeof store.append>[0])
					.pipe(Effect.map((result) => (result.all as ReadonlyArray<unknown>).map(String)))
			}
		).pipe(Effect.map((ids) => ids.flat()))
	)

/** Every key and value of a memory backing under `prefix`. */
const snapshotOf = (store: ListenableKeyValueStore): ReadonlyArray<readonly [string, string]> =>
	store.keys(prefix).map((key) => [key, store.get(key)!] as const)

const restore = (entries: ReadonlyArray<readonly [string, string]>) => {
	const store = ListenableKeyValueStore.memory()
	for (const [key, value] of entries) store.set(key, value)
	return store
}

/**
 * A backing at layout 1 as a build before MG02 left it: 500 events recorded
 * synced (the flag inside their records), then 1,000 pending. Written by this
 * build and turned back into layout 1 key by key.
 */
const layoutOne = Effect.gen(function* () {
	const store = ListenableKeyValueStore.memory()
	const { synced, pending } = yield* Effect.gen(function* () {
		const synced = yield* appendThings(0, SYNCED)
		yield* Effect.flatMap(SyncQueue, (queue) => queue.recordSyncOutcome(synced, { _tag: "Synced" }))
		const pending = yield* appendThings(SYNCED, PENDING)
		return { synced, pending }
	}).pipe(Effect.provide(Kv.layer(registry, { store })))
	for (const key of store.keys(`${prefix}event:`)) {
		const id = key.slice(`${prefix}event:`.length)
		const isSynced = store.delete(`${prefix}synced:${id}`)
		store.set(key, JSON.stringify({ ...JSON.parse(store.get(key)!), synced: isSynced }))
	}
	store.set(`${prefix}meta:layout`, "1")
	expect(store.keys(`${prefix}synced:`)).toEqual([])
	expect(store.keys(`${prefix}meta:migration:`)).toEqual([])
	return { entries: snapshotOf(store), synced, pending }
})

/**
 * A backing over `inner` that lets `allowed` writes through and fails every
 * one after (`set`, `setMany` absent, `delete`), as a process killed at that
 * point writes nothing more; it logs the writes it let through.
 */
const crashingAfter = (inner: ListenableKeyValueStore, allowed: number) => {
	const log: Array<readonly [key: string, value: string | undefined]> = []
	const write = <A>(key: string, value: string | undefined, f: () => A): A => {
		if (log.length >= allowed) throw new Error("crashed")
		const result = f()
		log.push([key, value])
		return result
	}
	const store: ListenableKeyValueStore = {
		get: inner.get,
		keys: inner.keys,
		listen: inner.listen,
		set: (key, value) => write(key, value, () => inner.set(key, value)),
		delete: (key) => write(key, undefined, () => inner.delete(key)),
	}
	return { store, log }
}

/**
 * The crash points, as the number of writes let through, found from a run
 * that does not crash: before anything, midway through and after each phase,
 * after each record, and after the step.
 */
const crashPoints = (log: ReadonlyArray<readonly [string, string | undefined]>) => {
	const at = (phase: string) =>
		log.findIndex(
			([key, value]) => key === `${prefix}meta:migration:2` && value !== undefined && JSON.parse(value).phase === phase
		) + 1
	const switched = log.findIndex(([key, value]) => key === `${prefix}meta:layout` && value === "2") + 1
	const [written, recordedSwitch, done] = [at("written"), at("switched"), at("done")]
	expect([written, switched, recordedSwitch, done].every((n) => n > 0)).toBe(true)
	expect(written).toBe(SYNCED + 1)
	// Step 3 (verdict marks) writes only its records and the switch after step 2.
	expect(done).toBeLessThan(log.length)
	return [
		{ name: "before the first write", allowed: 0 },
		{ name: "midway through writing the marks", allowed: Math.floor(SYNCED / 2) },
		{ name: "after the marks, before the phase is recorded", allowed: written - 1 },
		{ name: "after the write phase is recorded", allowed: written },
		{ name: "after the layout switch", allowed: switched },
		{ name: "after the switch is recorded", allowed: recordedSwitch },
		{ name: "midway through the clean-up", allowed: recordedSwitch + Math.floor((done - 1 - recordedSwitch) / 2) },
		{ name: "after the clean-up, before it is recorded", allowed: done - 1 },
		{ name: "after step 2 is recorded done, before step 3", allowed: done },
		{ name: "after every step is recorded done", allowed: log.length },
	]
}

/** Opens the store over `store` (at layout 2 or finishing it), drains its queue into a fresh memory hub; the hub's ids. */
const syncToHub = (store: ListenableKeyValueStore) =>
	Effect.gen(function* () {
		const hubContext = yield* Layer.build(trustedServer.pipe(Layer.provideMerge(Memory.layer(registry))))
		const device = Layer.mergeAll(
			schedulerLayer("device-1"),
			inProcess("device-1").pipe(Layer.provide(Layer.succeedContext(hubContext)))
		).pipe(Layer.provideMerge(Kv.layer(registry, { store })))
		const { drained, pendingLeft } = yield* Effect.gen(function* () {
			const drained = yield* drainPending({
				batchSize: 50,
				maxEventsPerBatch: 500,
				deadline: DateTime.add(yield* DateTime.now, { minutes: 1 }),
			})
			const progress = yield* Effect.flatMap(SyncStatus, (status) => status.syncProgress())
			return { drained, pendingLeft: progress.reduce((n, s) => n + s.pending, 0) }
		}).pipe(Effect.provide(device))
		const hub = Context.get(hubContext, EventStore)
		const held = Array.from(yield* Stream.runCollect(yield* hub.query(things))).map((event) => String(event.id))
		return { drained, pendingLeft, held }
	}).pipe(Effect.scoped)

describe("key-value store: layout migrations (MG02)", () => {
	it("the steps end at the layout this code writes", () => {
		expect(kvMigrationSteps.at(-1)!.id).toBe(KV_LAYOUT_VERSION)
		expect(KV_LAYOUT_VERSION).toBe(5)
	})

	it.effect(
		"1,000 pending events on layout 1, upgraded with a crash at every boundary, all arrive with their ids",
		() =>
			Effect.gen(function* () {
				const fixture = yield* layoutOne
				const dryRun = crashingAfter(restore(fixture.entries), Number.POSITIVE_INFINITY)
				yield* Layer.build(Kv.layer(registry, { store: dryRun.store })).pipe(Effect.scoped)
				for (const boundary of crashPoints(dryRun.log)) {
					const inner = restore(fixture.entries)
					const first = yield* Effect.exit(
						Layer.build(Kv.layer(registry, { store: crashingAfter(inner, boundary.allowed).store })).pipe(
							Effect.scoped
						)
					)
					expect(Exit.isSuccess(first), boundary.name).toBe(boundary.name.endsWith("done"))
					// Whatever the crash left, the old layout or the new one is whole and readable.
					const layout = inner.get(`${prefix}meta:layout`)
					if (layout === "1") {
						const flagged = inner
							.keys(`${prefix}event:`)
							.filter((key) => JSON.parse(inner.get(key)!).synced === true)
						expect(flagged, boundary.name).toHaveLength(SYNCED)
					} else {
						expect(["2", "3", "4", "5"], boundary.name).toContain(layout)
						expect(inner.keys(`${prefix}synced:`), boundary.name).toHaveLength(SYNCED)
					}
					expect(inner.keys(`${prefix}event:`), boundary.name).toHaveLength(SYNCED + PENDING)

					// Restart on a healthy backing: the step finishes, then the queue drains to the hub.
					const { drained, pendingLeft, held } = yield* syncToHub(inner)
					expect(inner.get(`${prefix}meta:layout`), boundary.name).toBe(String(KV_LAYOUT_VERSION))
					expect(JSON.parse(inner.get(`${prefix}meta:migration:2`)!).phase, boundary.name).toBe("done")
					expect(JSON.parse(inner.get(`${prefix}meta:migration:3`)!).phase, boundary.name).toBe("done")
					expect(JSON.parse(inner.get(`${prefix}meta:migration:4`)!).phase, boundary.name).toBe("done")
					expect(JSON.parse(inner.get(`${prefix}meta:migration:5`)!).phase, boundary.name).toBe("done")
					expect(
						inner.keys(`${prefix}event:`).filter((key) => "synced" in JSON.parse(inner.get(key)!)),
						boundary.name
					).toEqual([])
					expect(drained.stoppedBy, boundary.name).toBe("DONE")
					expect(pendingLeft, boundary.name).toBe(0)
					// All 1,000 arrive with their ids; the 500 synced before the upgrade are not sent again.
					expect([...held].sort(), boundary.name).toEqual([...fixture.pending].sort())
					expect(inner.keys(`${prefix}synced:`), boundary.name).toHaveLength(SYNCED + PENDING)
				}
			}),
		120_000
	)

	it.effect("a layout newer than the code is refused, naming both versions", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			store.set(`${prefix}meta:layout`, "7")
			const error = yield* Effect.flip(runKvMigrations(store, prefix))
			expect(error).toMatchObject({ _tag: "StoreLayoutTooNew", recorded: 7, known: KV_LAYOUT_VERSION })
			expect(error.message).toContain("7")
			expect(error.message).toContain(String(KV_LAYOUT_VERSION))
			const exit = yield* Effect.exit(Layer.build(Kv.layer(registry, { store })).pipe(Effect.scoped))
			expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("StoreLayoutTooNew")
		})
	)

	it.effect("a new store is recorded at the newest layout with no step run; a second run does nothing", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			expect(yield* runKvMigrations(store, prefix)).toEqual({ applied: [], version: KV_LAYOUT_VERSION })
			expect(store.get(`${prefix}meta:layout`)).toBe(String(KV_LAYOUT_VERSION))
			expect(yield* runKvMigrations(store, prefix)).toEqual({ applied: [], version: KV_LAYOUT_VERSION })
		})
	)

	it.effect("each step is recorded with its phase, and re-running applies nothing", () =>
		Effect.gen(function* () {
			const store = ListenableKeyValueStore.memory()
			store.set(`${prefix}meta:layout`, "1")
			store.set(`${prefix}old:a`, "1")
			const step: KvMigrationStep = {
				id: 2,
				name: "old to new",
				write: (kv) => kv.set(`${prefix}new:a`, kv.get(`${prefix}old:a`)!),
				cleanUp: (kv) => void kv.delete(`${prefix}old:a`),
			}
			const steps = [kvMigrationSteps[0]!, step]
			expect(yield* runKvMigrations(store, prefix, steps)).toEqual({
				applied: [{ id: 2, name: "old to new" }],
				version: 2,
			})
			expect([...store.keys(prefix)].sort()).toEqual([`${prefix}meta:layout`, `${prefix}meta:migration:2`, `${prefix}new:a`])
			expect(JSON.parse(store.get(`${prefix}meta:migration:2`)!)).toMatchObject({ name: "old to new", phase: "done" })
			expect(yield* runKvMigrations(store, prefix, steps)).toEqual({ applied: [], version: 2 })
		})
	)
})
