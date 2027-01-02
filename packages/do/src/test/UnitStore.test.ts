/**
 * #217 (C06): the unit store, one store on one Durable Object. `UnitStore.layer(registry, { storage })` builds the
 * whole store of the object from its `ctx.storage`, and is the one way to put a store on a Durable Object. It takes
 * its layout from its own code (`UnitStore.describe()`, which a deployment manifest records), refuses a unit a newer
 * build wrote, takes an epoch the deploy raises after a point-in-time restore, runs `onAppended` after each commit that
 * stored something, and names the object's limits: an event too large for a row, and a unit nearly full.
 *
 * Every storage is the Node shim of `@causalog/do/testing`, which refuses what the object refuses; a wrapper around
 * it stands for an object that reports a size, or that is full.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Layer, Logger, References, Schema as S, Stream } from "effect"

import { differential } from "@causalog/testing/store"
import { Deployment, EventStore, Model, Registry } from "causalog"
import { DraftEventChain, EventStoreReader, EventStoreWriter, Prunable, Sequenced, sequencePosition } from "causalog/store"
import { AliasTable, hashEvent } from "causalog/store/authoring"
import { DeviceLedger, QuarantineStore, SyncInbox, SyncStatus } from "causalog/sync-ports"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { Context } from "effect"
import type { Store, Wake } from "causalog/store"
import type { FetchEventResponse } from "causalog/sync-ports"
import type { DurableObjectStorage as ObjectStorage } from "../index.js"

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const notes = Registry.define({
	Notes: {
		ProjectOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
		NoteWritten: { payload: { text: S.String }, backlinks: { project: "ProjectOpened" }, oneFactPer: ["text"] },
		Attachment: { payload: { name: S.String, body: S.String }, oneFactPer: ["name"] },
		Pair: { payload: { name: S.String, left: S.String, right: S.String }, oneFactPer: ["name"] },
	},
})

const kit = Model.kit(notes)
const everything = kit.Filter.tag("ProjectOpened", "NoteWritten", "Attachment", "Pair")
const model = Model.make("Notes", { events: notes, commands: [], queries: [], rules: [] })

/** Every event occurs at one fixed time, so a chain appended again has the same ids. */
const occurredAt = DateTime.makeUnsafe(Date.UTC(2027, 0, 1))

/** A project of `name` with a note per text in `texts`: `1 + texts.length` events. */
const projectWith = (name: string, texts: ReadonlyArray<string>) => {
	let chain = DraftEventChain.make(notes).add("project", { tag: "ProjectOpened", payload: { name }, backlinks: {}, occurredAt })
	texts.forEach((text) => {
		chain = chain.add((ctx) => ({ tag: "NoteWritten" as const, payload: { text }, backlinks: { project: ctx.refs.project }, occurredAt }))
	})
	return chain
}

/** `n` projects of their own, one event each, named from `prefix`. */
const projects = (prefix: string, n: number) =>
	DraftEventChain.concat(
		Array.from({ length: n }, (_, i) =>
			DraftEventChain.make(notes).add({ tag: "ProjectOpened", payload: { name: `${prefix}-${i}` }, backlinks: {}, occurredAt })
		)
	)

const append = (chain: ReturnType<typeof projectWith> | ReturnType<typeof projects>) =>
	Effect.flatMap(EventStore, (store) => store.append(chain))

/** Every event the store holds, as stored, in its order. */
const held = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.queryEncoded(everything))).pipe(
	Effect.map((events) => Array.from(events))
)

const heldCount = Effect.map(held, (events) => events.length)

const headNow = Effect.flatMap(Sequenced, (sequenced) => sequenced.head.current)

/** An event as the hub sends it, its id its content address. */
const remote = (tag: string, payload: Record<string, unknown>, backlinks: Record<string, string>, ms: number): FetchEventResponse => {
	const occurredAt = DateTime.makeUnsafe(Date.UTC(2027, 0, 1) + ms)
	const id = hashEvent({ tag, payload, occurredAt, backlinks })
	return { id, tag, payload, backlinks, occurredAt, persistedAt: occurredAt } as FetchEventResponse
}

/** `n` projects from the hub, each its own event. */
const remoteProjects = (prefix: string, n: number) =>
	Array.from({ length: n }, (_, i) => remote("ProjectOpened", { name: `${prefix}-${i}` }, {}, i))

const insertReplicated = (events: ReadonlyArray<FetchEventResponse>) =>
	Effect.flatMap(SyncInbox, (inbox) => inbox.insertReplicatedEvents(events))

/** A new, empty object's storage, closed when the scope closes. */
const freshStorage = Effect.acquireRelease(
	Effect.sync(() => DurableObjectStorage.make()),
	(storage) => Effect.sync(() => storage.close())
)

/** A directory of its own for SQLite files, removed when the scope closes. */
const scratchDir = Effect.acquireRelease(
	Effect.sync(() => mkdtempSync(join(tmpdir(), "causalog-unit-"))),
	(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
)

/** A storage over the SQLite file `filename`, closed when the scope closes. */
const fileStorage = (filename: string) =>
	Effect.acquireRelease(
		Effect.sync(() => DurableObjectStorage.make({ filename })),
		(storage) => Effect.sync(() => storage.close())
	)

/** A consistent copy of `storage`'s database in `filename`, as a restore of the object would give. */
const copyTo = (storage: ObjectStorage, filename: string) => {
	storage.sql.exec("VACUUM INTO ?", filename)
}

/** Every table of the database and its rows, as one string: what a failed open must leave as it was. */
const everyTable = (storage: ObjectStorage): string => {
	const tables = storage.sql
		.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
		.toArray()
	return JSON.stringify(
		tables.map(({ name, sql }) => [name, sql, storage.sql.exec(`SELECT * FROM "${name.replaceAll('"', '""')}"`).toArray()])
	)
}

/** The layout a unit's table records, or undefined with none. */
const recordedLayout = (storage: ObjectStorage, table: string): number | undefined => {
	const [row] = storage.sql
		.exec<{ value: string }>(`SELECT value FROM "${table}_schema_meta" WHERE key = 'layout_version'`)
		.toArray()
	return row === undefined ? undefined : Number(row.value)
}

/** The warnings logged while `effect` runs, each its message and annotations as one string. */
const warningsOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const warnings: Array<string> = []
		const capturing = Logger.make(({ logLevel, message, fiber }) => {
			if (logLevel === "Warn") warnings.push(JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)]))
		})
		const value = yield* effect.pipe(Effect.provide(Logger.layer([capturing])))
		return { value, warnings }
	})

/** The typed failure of `effect`, or the defect it died of. */
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.map(Effect.exit(effect), (exit) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined))

/** The numbers a message writes, thousands separators removed. */
const numbersIn = (text: string): ReadonlyArray<number> =>
	Array.from(text.matchAll(/\d[\d,]*(?:\.\d+)?/g), (match) => Number(match[0].replaceAll(",", "")))

/** A size of about `mb` million bytes, as a message may write it: in bytes, or in MB. */
const namesSize = (text: string, mb: number) =>
	numbersIn(text).some((n) => (n >= mb * 1_000_000 && n < (mb + 0.5) * 1_000_000) || (n >= mb - 0.5 && n <= mb + 0.5 && /MB|MiB/.test(text)))

/** The 8 MB row limit, as a message may write it. */
const namesRowLimit = (text: string) => /(?<![\d.])8(?:\.0+)? ?Mi?B\b|8,388,608|8388608/.test(text)

/** The 10 GB object limit, as a message may write it. */
const namesObjectLimit = (text: string) => /(?<![\d.])10(?:\.0+)? ?GB\b|10,000,000,000|10000000000/.test(text)

/**
 * A storage around `inner` that reports `size()` as its database's size, and, while `full()` holds, refuses every
 * write as a full object does.
 */
const reporting = (inner: ObjectStorage, size: () => number, full: () => boolean = () => false): ObjectStorage => ({
	sql: {
		exec: (query, ...bindings) => {
			if (full() && /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(query)) throw new Error("SQLITE_FULL: database or disk is full")
			return inner.sql.exec(query, ...bindings)
		},
		get databaseSize() {
			return size()
		},
	},
	transactionSync: (closure) => inner.transactionSync(closure),
	transaction: (closure) => inner.transaction(closure),
})

/**
 * A storage around `inner` whose next commit that inserts into the events table `table` is rolled back at its end,
 * while `armed` holds: the write runs whole, then the object discards it.
 */
const rollingBack = (inner: ObjectStorage, table: string) => {
	const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
	const insertsIntoTable = new RegExp(`INSERT\\b[\\s\\S]*\\bINTO\\s+"?${escaped}"?\\s`, "i")
	let armed = false
	let inserted = false
	let depth = 0
	const storage: ObjectStorage = {
		sql: {
			exec: (query, ...bindings) => {
				if (depth > 0 && insertsIntoTable.test(query)) inserted = true
				return inner.sql.exec(query, ...bindings)
			},
			get databaseSize() {
				return inner.sql.databaseSize
			},
		},
		transactionSync: (closure) =>
			inner.transactionSync(() => {
				depth += 1
				try {
					const value = closure()
					if (depth === 1 && armed && inserted) {
						armed = false
						throw new Error("the object rolled the commit back")
					}
					return value
				} finally {
					depth -= 1
					if (depth === 0) inserted = false
				}
			}),
		transaction: (closure) => inner.transaction(closure),
	}
	return { storage, arm: () => void (armed = true) }
}

/**
 * What these tests call of `UnitStore`, in the block's names. Each test takes `Do.UnitStore` as this: once it is
 * built, the assignment checks that its layer takes these options and needs nothing but them.
 */
interface UnitStoreCalls {
	readonly layer: (
		registry: Registry.Any,
		options: {
			readonly storage: ObjectStorage
			readonly epoch?: number
			readonly onAppended?: (signal: Wake.Signal) => Effect.Effect<void>
		}
	) => Layer.Layer<Store.Hub, unknown, never>
	readonly describe: () => {
		readonly table: string
		readonly layout: number
		readonly ddlHash: string
		readonly syncTable: boolean
	}
}

// ---------------------------------------------------------------------------
// The criteria
// ---------------------------------------------------------------------------

describe("#217: the unit store", () => {
	it.live.fails(
		"#217: one layer builds the store of a Durable Object from its storage",
		() =>
			Effect.gen(function* () {
				// @ts-expect-error #217: not built yet
				const UnitStore: UnitStoreCalls = Do.UnitStore

				// The layer needs nothing but the storage, and provides every service of a hub's store: its type says so, and
				// each of the ten is there.
				const storage = yield* freshStorage
				const layer: Layer.Layer<Store.Hub, unknown, never> = UnitStore.layer(notes, { storage })
				const services: Context.Context<Store.Hub> = yield* Layer.build(layer)
				const provided = yield* Effect.all({
					eventStore: EventStore,
					reader: EventStoreReader,
					writer: EventStoreWriter,
					sequenced: Sequenced,
					prunable: Prunable,
					aliases: AliasTable,
					inbox: SyncInbox,
					status: SyncStatus,
					ledger: DeviceLedger,
					quarantine: QuarantineStore,
				}).pipe(Effect.provideContext(services))
				expect(Object.values(provided).every((service) => service !== undefined)).toBe(true)

				// It holds what the memory store holds, for 40 histories, each on an object of its own.
				const opened: Array<DurableObjectStorage.Shim> = []
				yield* differential(
					(registry) => {
						const own = DurableObjectStorage.make()
						opened.push(own)
						return UnitStore.layer(registry, { storage: own })
					},
					{ runs: 40 }
				).pipe(Effect.ensuring(Effect.sync(() => opened.forEach((own) => own.close()))))
				expect(opened.length).toBeGreaterThanOrEqual(40)

				// Built again on the same storage: every event, the same head, and a position issued before still holds.
				const kept = yield* freshStorage
				const first = yield* Effect.gen(function* () {
					yield* append(projectWith("alpha", ["one", "two"]))
					const issued = yield* append(projectWith("beta", ["three"]))
					return { events: (yield* held).map((event) => String(event.id)), head: yield* headNow, position: issued.position }
				}).pipe(Effect.provide(Layer.fresh(UnitStore.layer(notes, { storage: kept }))))
				expect(first.events).toHaveLength(5)

				const again = yield* Effect.gen(function* () {
					const store = yield* EventStore
					const events = (yield* held).map((event) => String(event.id))
					const head = yield* headNow
					yield* append(projectWith("gamma", ["four"]))
					const after = yield* Stream.runCollect(store.queryEncoded(everything, { from: first.position }))
					return { events, head, after: Array.from(after, (event) => event.tag).sort() }
				}).pipe(Effect.provide(Layer.fresh(UnitStore.layer(notes, { storage: kept }))))
				expect(again.events).toEqual(first.events)
				expect(again.head).toBe(first.head)
				expect(again.after).toEqual(["NoteWritten", "ProjectOpened"])
			}).pipe(Effect.scoped),
		60_000
	)

	it.live.fails("#217: a unit written by a newer version is refused and left as it was", () =>
		Effect.gen(function* () {
			// @ts-expect-error #217: not built yet
			const UnitStore: UnitStoreCalls = Do.UnitStore

			// What the store's code says of its layout, without a storage, and what a manifest records of it.
			const described: { readonly table: string; readonly layout: number; readonly ddlHash: string; readonly syncTable: boolean } =
				UnitStore.describe()
			expect(typeof described.table).toBe("string")
			expect(Number.isInteger(described.layout) && described.layout >= 1).toBe(true)
			expect(described.ddlHash.length).toBeGreaterThan(0)
			const manifest = Deployment.manifest(model, { store: UnitStore.describe() })
			expect(manifest.store).toMatchObject({ table: described.table, layout: described.layout, ddlHash: described.ddlHash })

			// A fresh unit records that layout.
			const storage = yield* freshStorage
			yield* append(projectWith("kept", ["a", "b"])).pipe(Effect.provide(Layer.fresh(UnitStore.layer(notes, { storage }))))
			expect(recordedLayout(storage, described.table)).toBe(described.layout)

			// A newer build recorded one above it: the layer fails, naming both numbers, and changes no table.
			storage.sql.exec(
				`UPDATE "${described.table}_schema_meta" SET value = ? WHERE key = 'layout_version'`,
				String(described.layout + 1)
			)
			const before = everyTable(storage)
			const refused = yield* failureOf(Effect.scoped(Layer.build(Layer.fresh(UnitStore.layer(notes, { storage })))))
			expect(refused).toMatchObject({ _tag: "StoreLayoutTooNew", recorded: described.layout + 1, known: described.layout })
			const message = String((refused as { message?: unknown }).message)
			expect(message).toContain(String(described.layout + 1))
			expect(message).toContain(String(described.layout))
			expect(everyTable(storage)).toBe(before)

			// Second set: a unit recorded at layout 9, as a build of then left it, is brought to this build's layout
			// with its events kept.
			const old = yield* freshStorage
			const table = described.table
			const stored = yield* Effect.gen(function* () {
				yield* append(projectWith("old", ["x", "y", "z"]))
				return (yield* held).map((event) => String(event.id))
			}).pipe(Effect.provide(Layer.fresh(UnitStore.layer(notes, { storage: old }))))
			old.sql.exec(`DROP TABLE IF EXISTS "${table}_quarantine"`)
			old.sql.exec(`ALTER TABLE "${table}" DROP COLUMN hub_seq`)
			old.sql.exec(
				`DELETE FROM "${table}_schema_meta" WHERE key LIKE 'migration:%' AND CAST(substr(key, 11) AS INTEGER) > 9`
			)
			old.sql.exec(`UPDATE "${table}_schema_meta" SET value = '9' WHERE key = 'layout_version'`)
			expect(recordedLayout(old, table)).toBe(9)

			const upgraded = yield* Effect.map(held, (events) => events.map((event) => String(event.id))).pipe(
				Effect.provide(Layer.fresh(UnitStore.layer(notes, { storage: old })))
			)
			expect(upgraded).toEqual(stored)
			expect(recordedLayout(old, table)).toBe(described.layout)
		}).pipe(Effect.scoped)
	)

	it.live.fails("#217: after a restore under a new epoch, positions from before are refused", () =>
		Effect.gen(function* () {
			// @ts-expect-error #217: not built yet
			const UnitStore: UnitStoreCalls = Do.UnitStore

			const dir = yield* scratchDir
			const storage = yield* fileStorage(join(dir, "unit.sqlite"))
			const unit = (on: ObjectStorage, epoch: number) => Layer.fresh(UnitStore.layer(notes, { storage: on, epoch }))

			// Under epoch 1: position P at 10 events, then the storage is copied (the restore point), then 5 more.
			const P = yield* Effect.gen(function* () {
				const issued = yield* append(projectWith("before", ["1", "2", "3", "4", "5", "6", "7", "8", "9"]))
				expect(yield* heldCount).toBe(10)
				copyTo(storage, join(dir, "restored.sqlite"))
				copyTo(storage, join(dir, "restored-again.sqlite"))
				yield* append(projects("after", 5))
				expect(yield* heldCount).toBe(15)
				return issued.position
			}).pipe(Effect.provide(unit(storage, 1)))

			// The copy opened under epoch 2, as after a point-in-time restore: P is refused, and the 10 events are there.
			const restored = yield* fileStorage(join(dir, "restored.sqlite"))
			const underTwo = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const refused = yield* failureOf(Stream.runCollect(store.queryEncoded(everything, { from: P })))
				const count = yield* heldCount
				const issued = yield* append(projects("restored", 2))
				return { refused, count, position: issued.position }
			}).pipe(Effect.provide(unit(restored, 2)))
			expect(underTwo.refused).toMatchObject({ _tag: "PositionFromAnotherInstance" })
			expect(underTwo.count).toBe(10)

			// Opened under epoch 2 again: the positions issued under it hold.
			const reopened = yield* Effect.gen(function* () {
				const store = yield* EventStore
				yield* append(projects("later", 1))
				const after = yield* Stream.runCollect(store.queryEncoded(everything, { from: underTwo.position }))
				return after.length
			}).pipe(Effect.provide(unit(restored, 2)))
			expect(reopened).toBe(1)

			// Second set: the same restore point opened under epoch 1 still accepts P, which is why the guide says to raise
			// the epoch after a restore.
			const stale = yield* fileStorage(join(dir, "restored-again.sqlite"))
			const accepted = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const after = yield* Stream.runCollect(store.queryEncoded(everything, { from: P }))
				return after.length
			}).pipe(Effect.provide(unit(stale, 1)))
			expect(accepted).toBe(0)
		}).pipe(Effect.scoped)
	)

	it.live.fails("#217: onAppended runs once after each commit that stored something", () =>
		Effect.gen(function* () {
			// @ts-expect-error #217: not built yet
			const UnitStore: UnitStoreCalls = Do.UnitStore

			const { storage, arm } = rollingBack(yield* freshStorage, UnitStore.describe().table)
			const signals: Array<Wake.Signal> = []
			/** What the store held when each signal came. */
			const seenAtSignal: Array<number> = []
			let services: Context.Context<Store.Hub> | undefined
			const onAppended = (signal: Wake.Signal) =>
				Effect.gen(function* () {
					signals.push(signal)
					if (services !== undefined) seenAtSignal.push(yield* Effect.orDie(heldCount).pipe(Effect.provideContext(services)))
				})
			services = yield* Layer.build(Layer.fresh(UnitStore.layer(notes, { storage, onAppended })))
			const run = <A, E>(effect: Effect.Effect<A, E, Store.Hub>) => Effect.provideContext(effect, services!)

			// An append of 3 events: one signal, with the position and the tags, when the 3 can be read.
			const three = yield* run(append(projectWith("p", ["a", "b"])))
			const headAfterThree = yield* run(headNow)
			expect(three.appended).toHaveLength(3)
			expect(signals).toHaveLength(1)
			expect(signals[0]!.position).toEqual(sequencePosition(headAfterThree))
			expect([...new Set(signals[0]!.tags)].sort()).toEqual(["NoteWritten", "ProjectOpened"])
			expect(seenAtSignal).toEqual([3])

			// insertReplicatedEvents of 5 new ones: one signal.
			yield* run(insertReplicated(remoteProjects("hub", 5)))
			const headAfterFive = yield* run(headNow)
			expect(signals).toHaveLength(2)
			expect(signals[1]!.position).toEqual(sequencePosition(headAfterFive))
			expect([...new Set(signals[1]!.tags)]).toEqual(["ProjectOpened"])
			expect(seenAtSignal).toEqual([3, 8])

			// Events already held, a conflict and a rolled-back write: none.
			const again = yield* run(append(projectWith("p", ["a", "b"])))
			expect(again.appended).toHaveLength(0)
			yield* run(insertReplicated(remoteProjects("hub", 5)))
			const context = yield* run(Effect.flatMap(EventStore, (store) => store.captureContext({ projects: kit.Filter.tag("ProjectOpened") })))
			yield* run(append(projects("racing", 1)))
			const conflict = yield* failureOf(
				run(Effect.flatMap(EventStore, (store) => store.append(projects("late", 1), { validatedAgainst: context })))
			)
			expect(conflict).toMatchObject({ _tag: "ContextChanged" })
			expect(signals).toHaveLength(3)
			arm()
			const rolledBack = yield* failureOf(run(append(projects("discarded", 2))))
			expect(rolledBack).toBeDefined()
			expect(signals).toHaveLength(3)
			expect(yield* run(heldCount)).toBe(9)

			// One that fails, and one that dies: the append succeeds, and one warning is logged for each.
			for (const hook of [
				() => Effect.fail(new Error("the hook fails")) as unknown as Effect.Effect<void>,
				() => Effect.die(new Error("the hook dies")),
			]) {
				const own = yield* freshStorage
				const { value: exit, warnings } = yield* warningsOf(
					Effect.exit(append(projectWith("hooked", ["n"]))).pipe(
						Effect.provide(Layer.fresh(UnitStore.layer(notes, { storage: own, onAppended: hook })))
					)
				)
				expect(exit._tag).toBe("Success")
				expect(warnings).toHaveLength(1)
			}
		}).pipe(Effect.scoped)
	)

	it.live.fails("#217: an event too large for a Durable Object is refused by name before anything is written", () =>
		Effect.gen(function* () {
			// @ts-expect-error #217: not built yet
			const UnitStore: UnitStoreCalls = Do.UnitStore

			const storage = yield* freshStorage
			const services: Context.Context<Store.Hub> = yield* Layer.build(Layer.fresh(UnitStore.layer(notes, { storage })))
			const run = <A, E>(effect: Effect.Effect<A, E, Store.Hub>) => Effect.provideContext(effect, services)
			const mb = (n: number) => "x".repeat(Math.round(n * 1_000_000))

			/** The failure is StorageRejected, naming the tag, a size of about `size` MB, and the 8 MB limit. */
			const expectRefused = (failure: unknown, tag: string, size: number) => {
				expect(failure).toMatchObject({ _tag: "StorageRejected" })
				const message = String((failure as { message?: unknown }).message)
				expect(message).toContain(tag)
				expect(namesSize(message, size)).toBe(true)
				expect(namesRowLimit(message)).toBe(true)
			}

			// Three events, the second with a 9 MB payload: refused, and nothing is stored.
			const tooLarge = DraftEventChain.make(notes)
				.add({ tag: "ProjectOpened", payload: { name: "first" }, backlinks: {} })
				.add({ tag: "Attachment", payload: { name: "scan", body: mb(9) }, backlinks: {} })
				.add({ tag: "ProjectOpened", payload: { name: "third" }, backlinks: {} })
			expectRefused(yield* failureOf(run(append(tooLarge))), "Attachment", 9)
			expect(yield* run(heldCount)).toBe(0)
			expect(yield* run(headNow)).toBe(0)

			// Second set: two fields of 4.5 MB each are refused the same way; one of 7 MB is stored and read back equal.
			const twoHalves = DraftEventChain.make(notes).add({
				tag: "Pair",
				payload: { name: "halves", left: mb(4.5), right: mb(4.5) },
				backlinks: {},
			})
			expectRefused(yield* failureOf(run(append(twoHalves))), "Pair", 9)
			expect(yield* run(heldCount)).toBe(0)

			const seven = mb(7)
			const stored = yield* run(
				append(DraftEventChain.make(notes).add({ tag: "Attachment", payload: { name: "seven", body: seven }, backlinks: {} }))
			)
			const [read] = yield* run(
				Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(kit.Filter.tag("Attachment"))))
			)
			expect(String(read!.id)).toBe(String(stored.all[0]))
			expect(read!.payload).toEqual({ name: "seven", body: seven })

			// Through insertReplicatedEvents, the same event is refused with the same failure.
			const fromHub = remote("Attachment", { name: "scan", body: mb(9) }, {}, 1)
			expectRefused(yield* failureOf(run(insertReplicated([fromHub]))), "Attachment", 9)
			expect(yield* run(heldCount)).toBe(1)
		}).pipe(Effect.scoped)
	)

	it.live.fails("#217: a unit says when it is nearly full", () =>
		Effect.gen(function* () {
			// @ts-expect-error #217: not built yet
			const UnitStore: UnitStoreCalls = Do.UnitStore

			/** The warnings of building a unit reporting `size` bytes and appending to it 21 times, after the first and in all. */
			const appendsAt = (size: number) =>
				Effect.gen(function* () {
					const storage = reporting(yield* freshStorage, () => size)
					return yield* Effect.gen(function* () {
						const first = yield* warningsOf(append(projects("first", 1)))
						const rest = yield* warningsOf(
							Effect.forEach(Array.from({ length: 20 }, (_, i) => i), (i) => append(projects(`next-${i}`, 1)), { discard: true })
						)
						return { first: first.warnings, rest: rest.warnings }
					}).pipe(Effect.provide(Layer.fresh(UnitStore.layer(notes, { storage }))))
				})

			// At 8.1 GB: opening logs nothing, the first append logs one warning naming the size and the 10 GB limit, the next 20 none.
			const nearlyFull = yield* warningsOf(appendsAt(8_100_000_000))
			const atEight = nearlyFull.value
			// Opening the unit logs nothing; the first append logs exactly one.
			expect(nearlyFull.warnings).toEqual([])
			expect(atEight.first).toHaveLength(1)
			const warning = atEight.first[0]!
			expect(/(?<![\d.])8\.10* ?GB\b|8,100,000,000|8100000000/.test(warning)).toBe(true)
			expect(namesObjectLimit(warning)).toBe(true)
			expect(atEight.rest).toEqual([])

			// At 7.9 GB: none.
			const roomy = yield* warningsOf(appendsAt(7_900_000_000))
			expect([...roomy.warnings, ...roomy.value.first, ...roomy.value.rest]).toEqual([])

			// A full object: the append fails with StorageRejected naming the limit, and reads still answer.
			let full = false
			const storage = reporting(yield* freshStorage, () => 9_990_000_000, () => full)
			const services: Context.Context<Store.Hub> = yield* Layer.build(Layer.fresh(UnitStore.layer(notes, { storage })))
			const run = <A, E>(effect: Effect.Effect<A, E, Store.Hub>) => Effect.provideContext(effect, services)
			yield* run(append(projectWith("before", ["kept"])))
			full = true
			const refused = yield* failureOf(run(append(projects("refused", 1))))
			expect(refused).toMatchObject({ _tag: "StorageRejected" })
			expect(namesObjectLimit(String((refused as { message?: unknown }).message))).toBe(true)
			expect((yield* run(held)).map((event) => event.tag).sort()).toEqual(["NoteWritten", "ProjectOpened"])
		}).pipe(Effect.scoped)
	)
})
