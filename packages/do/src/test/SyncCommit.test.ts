/**
 * #215 (C04): on a Durable Object, every write of the SQLite store commits as one synchronous transaction
 * (`storage.transactionSync`), so nothing else the object does runs between its first statement and its last.
 * `DurableObjectSql.layer`'s `withTransaction` makes that commit; the store's own code, which Node runs too, does not
 * change. A step that waits inside the commit cannot be kept, so it aborts the commit.
 *
 * A recording storage wraps the Node shim (`@causalog/do/testing`): it counts the storage's transactions, top-level
 * `transactionSync` calls apart, and logs when each top-level commit starts and ends.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Cause, Data, DateTime, Deferred, Effect, Exit, Fiber, Layer, Schema as S, Stream } from "effect"
import { SqlClient, SqlError } from "effect/sql"

import { Sqlite } from "@causalog/sqlite"
import { EventStore, Model, Registry, Rewrite } from "causalog"
import { DraftEventChain, Prunable } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"
import { SyncInbox, SyncQueue } from "causalog/sync-ports"
import * as Do from "../index.js"
import { DurableObjectStorage } from "../testing.js"

import type { Context } from "effect"
import type { FetchEventResponse } from "causalog/sync-ports"
import type { DurableObjectStorage as ObjectStorage } from "../index.js"

/** The shape of `DurableObjectSql.layer`: a `SqlClient` over an object's storage. */
type SqlLayer = (options: { readonly storage: ObjectStorage }) => Layer.Layer<SqlClient.SqlClient>

// ---------------------------------------------------------------------------
// The recording storage
// ---------------------------------------------------------------------------

interface Recording {
	readonly storage: ObjectStorage
	/** Top-level `transactionSync` calls since the last reset. */
	readonly commits: () => number
	/** `transaction` calls since the last reset, at any depth. */
	readonly asyncTransactions: () => number
	/** How many `transactionSync` calls are open now. */
	readonly depth: () => number
	/** `"start"` and `"end"` of each top-level commit since the last reset. */
	readonly log: Array<"start" | "end">
	readonly reset: () => void
}

const recording = (inner: ObjectStorage): Recording => {
	const log: Array<"start" | "end"> = []
	let commits = 0
	let asyncTransactions = 0
	let depth = 0
	return {
		storage: {
			sql: inner.sql,
			transactionSync: (closure) => {
				if (depth === 0) {
					commits += 1
					log.push("start")
				}
				depth += 1
				try {
					return inner.transactionSync(closure)
				} finally {
					depth -= 1
					if (depth === 0) log.push("end")
				}
			},
			transaction: (closure) => {
				asyncTransactions += 1
				return inner.transaction(closure)
			},
		},
		commits: () => commits,
		asyncTransactions: () => asyncTransactions,
		depth: () => depth,
		log,
		reset: () => {
			commits = 0
			asyncTransactions = 0
			log.length = 0
		},
	}
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const notes = Registry.define({
	Notes: {
		ProjectOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
		NoteWritten: { payload: { text: S.String }, backlinks: { project: "ProjectOpened" }, oneFactPer: ["text"] },
	},
})

const kit = Model.kit(notes)
const everything = kit.Filter.tag("ProjectOpened", "NoteWritten")
const allNotes = kit.Filter.tag("NoteWritten")

const T0 = Date.UTC(2027, 0, 1)
const at = (ms: number) => DateTime.makeUnsafe(T0 + ms)

/** A project of `name`, then a note per text in `texts` on it, each at its own time from `ms` on. */
const projectWith = (name: string, texts: ReadonlyArray<string>, ms: number) => {
	let chain = DraftEventChain.make(notes).add("project", {
		tag: "ProjectOpened",
		payload: { name },
		backlinks: {},
		occurredAt: at(ms),
	})
	texts.forEach((text, i) => {
		chain = chain.add((ctx) => ({
			tag: "NoteWritten" as const,
			payload: { text },
			backlinks: { project: ctx.refs.project },
			occurredAt: at(ms + 1 + i),
		}))
	})
	return chain
}

/** One note of `text` on the stored project `project`, at `ms`. */
const noteOn = (project: string, text: string, ms: number) =>
	DraftEventChain.make(notes).add({
		tag: "NoteWritten",
		payload: { text },
		backlinks: { project: project as Registry.IdOf<typeof notes, "ProjectOpened"> },
		occurredAt: at(ms),
	})

/** An event as the hub sends it, its id its content address. */
const remote = (tag: string, payload: Record<string, unknown>, backlinks: Record<string, string>, ms: number): FetchEventResponse => {
	const occurredAt = at(ms)
	const id = hashEvent({ tag, payload, occurredAt, backlinks })
	return { id, tag, payload, backlinks, occurredAt, persistedAt: occurredAt } as FetchEventResponse
}

/** A project from the hub, and a note on it per text. */
const remoteChain = (name: string, texts: ReadonlyArray<string>, ms: number): ReadonlyArray<FetchEventResponse> => {
	const project = remote("ProjectOpened", { name }, {}, ms)
	return [project, ...texts.map((text, i) => remote("NoteWritten", { text }, { project: project.id }, ms + 1 + i))]
}

/** Upper-cases every note: a rewrite that changes every note's id. */
const shout = Rewrite.transform("ShoutNotes", {
	registry: notes,
	tags: ["NoteWritten"],
	map: (event) => ({ payload: { text: event.payload.text.toUpperCase() } }),
})

/** The SQLite store of {@link notes} over `sqlLayer`, with its `SqlClient` beside it. */
const storeOver = (sql: Layer.Layer<SqlClient.SqlClient, unknown>) =>
	Layer.fresh(Layer.provideMerge(Sqlite.layer(notes, { maxBoundParameters: 100 }), sql))

type Services = Context.Context<Layer.Success<ReturnType<typeof storeOver>>>

/** The ids the store holds, sorted. */
const storedIds = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.queryEncoded(everything))).pipe(
	Effect.map((events) => Array.from(events, (event) => String(event.id)).sort())
)

/** The highest sequence number stored, and the one of `id`. */
const sequenceOf = (id: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [row] = yield* sql<{ readonly n: number }>`SELECT sequence_number AS n FROM events WHERE id = ${id}`
		return Number(row!.n)
	})

const highestSequence = Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ readonly n: number | null }>`SELECT max(sequence_number) AS n FROM events`).pipe(
	Effect.map(([row]) => Number(row!.n ?? 0))
)

/** What `sql.exec` of the storage reads of the store's tables, as one string: its events and its bookkeeping. */
const stateOf = (storage: ObjectStorage) => () =>
	JSON.stringify([
		storage.sql.exec("SELECT count(*) AS n, total(sequence_number) AS s, total(is_synced) AS y FROM events").one(),
		storage.sql.exec("SELECT group_concat(key || '=' || value, ',') AS m FROM (SELECT key, value FROM events_schema_meta ORDER BY key)").one(),
	])

/**
 * Runs `write` while other tasks of the process, queued before it (microtasks and immediates, each queueing the
 * next until the write ends), read `state`: what they read, and `state` before and after.
 */
const watched = <A, E, R>(state: () => string, write: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const before = state()
		const seen: Array<string> = []
		let done = false
		let hops = 0
		const hop = () => {
			if (done) return
			seen.push(state())
			hops += 1
			if (hops % 2 === 0) queueMicrotask(hop)
			else setImmediate(hop)
		}
		queueMicrotask(hop)
		const result = yield* write.pipe(Effect.ensuring(Effect.sync(() => (done = true))))
		return { result, before, after: state(), seen }
	})

class Boom extends Data.TaggedError("Boom")<{ readonly step: string }> {}

/** The defect's message of a failed exit, or undefined when it did not die. */
const defectMessage = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
	if (Exit.isSuccess(exit) || !Cause.hasDies(exit.cause)) return undefined
	const defect = Cause.squash(exit.cause)
	return defect instanceof Error ? defect.message : String(defect)
}

/** Whether `message` says that a Durable Object's commit cannot wait. */
const saysCommitCannotWait = (message: string | undefined): boolean =>
	message !== undefined && /Durable Object/i.test(message) && /commit/i.test(message) && /wait/i.test(message)

describe("#215: one synchronous commit on a Durable Object", () => {
	it.live("#215: each write is one synchronous transaction, and subscribers hear it afterwards", () =>
		Effect.gen(function* () {
			const sqlLayer: SqlLayer = Do.DurableObjectSql.layer
			const shim = DurableObjectStorage.make()
			const rec = recording(shim)
			const state = stateOf(shim)

			/**
			 * Runs `write` as the only task that changes the object: one top-level `transactionSync`, no
			 * `transaction`, and the other tasks {@link watched} runs see the store as it was before or as it is
			 * after, never between.
			 */
			const alone = <A, E, R>(name: string, write: Effect.Effect<A, E, R>) =>
				Effect.gen(function* () {
					rec.reset()
					const { result, before, after, seen } = yield* watched(state, write)
					expect(after, `${name}: the write changes the store`).not.toBe(before)
					expect(rec.commits(), `${name}: top-level transactionSync calls`).toBe(1)
					expect(rec.asyncTransactions(), `${name}: transaction calls`).toBe(0)
					expect(
						seen.filter((s) => s !== before && s !== after),
						`${name}: what another task saw between the first statement and the last`
					).toEqual([])
					return result
				})

			// Control: the other tasks do see a write that lets them run between its two statements.
			shim.sql.exec("CREATE TABLE control (n INTEGER)")
			const controlState = () => String(shim.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM control").one().n)
			const insertControl = Effect.sync(() => shim.sql.exec("INSERT INTO control (n) VALUES (1)"))
			const control = yield* watched(
				controlState,
				insertControl.pipe(Effect.andThen(Effect.promise(() => new Promise((resolve) => setImmediate(resolve)))), Effect.andThen(insertControl))
			)
			expect(control.seen).toContain("1")

			yield* Effect.scoped(
				Effect.gen(function* () {
					const services: Services = yield* Layer.build(storeOver(sqlLayer({ storage: rec.storage })))
					yield* Effect.gen(function* () {
						const store = yield* EventStore

						// An append of 3 events, with a subscriber: it hears each event after the commit has returned.
						const heard: Array<{ readonly depth: number; readonly log: string }> = []
						const three = yield* Deferred.make<void>()
						const appended = yield* Effect.scoped(
							Effect.gen(function* () {
								const stream = yield* store.subscribe(everything)
								yield* Stream.runForEach(stream, () =>
									Effect.sync(() => {
										heard.push({ depth: rec.depth(), log: rec.log.join(",") })
										if (heard.length === 3) Deferred.doneUnsafe(three, Exit.void)
									})
								).pipe(Effect.forkScoped)
								const result = yield* alone("an append of 3 events", store.append(projectWith("Bridge", ["cables", "piers"], 0)))
								yield* Deferred.await(three).pipe(Effect.timeout("5 seconds"))
								return result
							})
						)
						expect(heard).toEqual([
							{ depth: 0, log: "start,end" },
							{ depth: 0, log: "start,end" },
							{ depth: 0, log: "start,end" },
						])
						const project = String(appended.ids.project)

						// An append of one event checked against a context.
						const context = yield* store.captureContext({ notes: allNotes })
						yield* alone("an append with a context", store.append(noteOn(project, "deck", 10), { validatedAgainst: context }))

						// 5 events from the hub.
						const fromHub = remoteChain("Tunnel", ["bore", "lining", "drains", "vents"], 20)
						yield* alone("insertReplicatedEvents with 5", Effect.flatMap(SyncInbox, (inbox) => inbox.insertReplicatedEvents(fromHub)))

						// A replicated leaf deleted.
						const deleted = yield* alone(
							"deleteEvents",
							Effect.flatMap(Prunable, (prunable) => prunable.deleteEvents([String(fromHub[4]!.id)]))
						)
						expect(deleted).toBe(1)

						// The hub's answer to what was sent.
						yield* alone(
							"recordSyncOutcome",
							Effect.flatMap(SyncQueue, (queue) => queue.recordSyncOutcome(appended.all.map(String), { _tag: "Synced" }))
						)

						// A rewrite swapped in, with its aliases.
						const plan = yield* Rewrite.plan(services, shout)
						const swapped = yield* alone("an alias swap", Rewrite.swap(services, plan, { id: "rewrite-1", appliedAt: 1_000 }))
						expect(swapped.applied).toBe(true)
					}).pipe(Effect.provideContext(services))
				})
			)
			shim.close()
		})
	)

	it.live("#215: an asynchronous step inside a commit aborts it", () =>
		Effect.gen(function* () {
			const sqlLayer: SqlLayer = Do.DurableObjectSql.layer
			const shim = DurableObjectStorage.make()
			const rec = recording(shim)

			yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const store = yield* EventStore
				yield* sql`CREATE TABLE marks (ref TEXT NOT NULL)`
				const insert = (ref: string) => sql`INSERT INTO marks (ref) VALUES (${ref})`
				const marks = sql<{ readonly ref: string }>`SELECT ref FROM marks ORDER BY ref`.pipe(
					Effect.map((rows) => rows.map((row) => row.ref))
				)
				let appends = 0
				const appendAfter = (name: string) =>
					Effect.gen(function* () {
						appends += 1
						const result = yield* store.append(projectWith(`after ${name}`, [], 100 + appends))
						expect(result.appended, `an append right after ${name}`).toHaveLength(1)
					})

				// A step that waits on a promise: the commit dies, and no row stays, then or after the promise settles.
				const gate = new Promise<void>((resolve) => setTimeout(resolve, 50))
				const onPromise = yield* Effect.exit(
					sql.withTransaction(insert("a1").pipe(Effect.andThen(Effect.promise(() => gate)), Effect.andThen(insert("a2"))))
				)
				expect(saysCommitCannotWait(defectMessage(onPromise)), String(defectMessage(onPromise))).toBe(true)
				expect(yield* marks).toEqual([])
				yield* Effect.promise(() => gate)
				yield* Effect.sleep("20 millis")
				expect(yield* marks).toEqual([])
				yield* appendAfter("a wait on a promise")

				// A step that sleeps 1 ms.
				const onSleep = yield* Effect.exit(
					sql.withTransaction(insert("b1").pipe(Effect.andThen(Effect.sleep("1 millis")), Effect.andThen(insert("b2"))))
				)
				expect(saysCommitCannotWait(defectMessage(onSleep)), String(defectMessage(onSleep))).toBe(true)
				yield* Effect.sleep("20 millis")
				expect(yield* marks).toEqual([])
				yield* appendAfter("a sleep")

				// A wait inside a nested transaction: the outer rows go too.
				const nested = yield* Effect.exit(
					sql.withTransaction(
						Effect.gen(function* () {
							yield* insert("c1")
							yield* sql.withTransaction(insert("c2").pipe(Effect.andThen(Effect.sleep("1 millis")), Effect.andThen(insert("c3"))))
							yield* insert("c4")
						})
					)
				)
				expect(saysCommitCannotWait(defectMessage(nested)), String(defectMessage(nested))).toBe(true)
				yield* Effect.sleep("20 millis")
				expect(yield* marks).toEqual([])
				yield* appendAfter("a wait in a nested transaction")

				// A nested transaction that fails and is caught loses only its own rows; the outer one commits the rest.
				const inner = new Boom({ step: "inside" })
				yield* sql.withTransaction(
					Effect.gen(function* () {
						yield* insert("d1")
						const caught = yield* Effect.flip(sql.withTransaction(insert("d2").pipe(Effect.andThen(Effect.fail(inner)))))
						expect(caught).toBe(inner)
						yield* insert("d3")
					})
				).pipe(Effect.timeout("2 seconds"))
				expect(yield* marks).toEqual(["d1", "d3"])

				expect(rec.asyncTransactions()).toBe(0)
			}).pipe(Effect.provide(storeOver(sqlLayer({ storage: rec.storage }))))
			shim.close()
		})
	)

	it.effect("#215: a commit that fails leaves nothing and fails as it does on Node", () =>
		Effect.gen(function* () {
			const sqlLayer: SqlLayer = Do.DurableObjectSql.layer

			// The object's database is a file, so a second connection can add the trigger the shim would not take.
			const directory = mkdtempSync(join(tmpdir(), "causalog-sync-commit-"))
			const filename = join(directory, "object.db")
			const shim = DurableObjectStorage.make({ filename })
			const rec = recording(shim)
			const trigger = `
				CREATE TRIGGER refuse_marked BEFORE INSERT ON events
				WHEN NEW.payload LIKE '%refused%'
				BEGIN SELECT RAISE(ABORT, 'the database refuses this row'); END`

			/** The four failing calls on one store, each followed by an append; what each call failed with, what was stored after it, and whether the next append took the next sequence number. */
			const run = (onObject: boolean) =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const seeded = yield* store.append(projectWith("Bridge", ["cables"], 0))
					const project = String(seeded.ids.project)
					let probes = 0
					const steps: Array<{ readonly failure: string; readonly ids: ReadonlyArray<string>; readonly nextIsNext: boolean }> = []

					const failing = (name: string, call: Effect.Effect<unknown, { readonly _tag: string }>) =>
						Effect.gen(function* () {
							rec.reset()
							const failure = yield* Effect.flip(call)
							if (onObject) {
								expect(rec.commits(), `${name}: top-level transactionSync calls`).toBe(1)
								expect(rec.asyncTransactions(), `${name}: transaction calls`).toBe(0)
							}
							const ids = yield* storedIds
							const last = yield* highestSequence
							probes += 1
							const probe = yield* store.append(noteOn(project, `probe ${probes}`, 1_000 + probes))
							const next = yield* sequenceOf(String(probe.all[0]))
							steps.push({ failure: failure._tag, ids, nextIsNext: next === last + 1 })
						})

					// A stale context.
					const context = yield* store.captureContext({ notes: allNotes })
					yield* store.append(noteOn(project, "piers", 10))
					yield* failing("an append with a stale context", store.append(noteOn(project, "deck", 11), { validatedAgainst: context }))

					// A parent the store does not hold.
					const unheld = hashEvent({ tag: "ProjectOpened", payload: { name: "Nowhere" }, occurredAt: at(12), backlinks: {} })
					yield* failing("an append with a missing parent", store.append(noteOn(unheld, "lost", 13)))

					// A replicated chain whose third event is refused (its id is not its content address).
					const chain = remoteChain("Tunnel", ["bore", "lining", "drains"], 20)
					const refused = [chain[0]!, chain[1]!, { ...chain[2]!, payload: { text: "tampered" } }, chain[3]!]
					yield* failing("a replicated chain refused at its third event", inbox.insertReplicatedEvents(refused))

					// An append whose last insert the database refuses.
					if (onObject) {
						const second = new DatabaseSync(filename)
						second.exec(trigger)
						second.close()
					}
					else yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(trigger))
					yield* failing(
						"an append whose insert the database refuses",
						store.append(projectWith("Viaduct", ["spans", "refused here"], 30))
					)
					return steps
				})

			const [onObject, onNode] = yield* Effect.all([
				run(true).pipe(Effect.provide(storeOver(sqlLayer({ storage: rec.storage })))),
				run(false).pipe(Effect.provide(storeOver(SqliteClient.layer({ filename: ":memory:" })))),
			]).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						shim.close()
						rmSync(directory, { recursive: true, force: true })
					})
				)
			)

			expect(onObject).toHaveLength(4)
			expect(onObject).toEqual(onNode)
			onObject.forEach((step) => expect(step.nextIsNext).toBe(true))
		})
	)

	it.effect("#215: of two appends on one context exactly one wins", () =>
		Effect.gen(function* () {
			const sqlLayer: SqlLayer = Do.DurableObjectSql.layer
			const shim = DurableObjectStorage.make()
			const rec = recording(shim)

			yield* Effect.gen(function* () {
				const store = yield* EventStore
				const seeded = yield* store.append(projectWith("Bridge", [], 0))
				const project = String(seeded.ids.project)
				let ms = 1

				/** `fibers` appends of a note each, at once, against one context: how many won and how many conflicted. */
				const race = (round: number, fibers: number) =>
					Effect.gen(function* () {
						const context = yield* store.captureContext({ notes: allNotes })
						const outcomes = yield* Effect.all(
							Array.from({ length: fibers }, (_, fiber) =>
								store.append(noteOn(project, `round ${round} fiber ${fiber}`, ms++), { validatedAgainst: context }).pipe(
									Effect.as("won" as const),
									Effect.catchTag("ContextChanged", () => Effect.succeed("conflicted" as const))
								)
							),
							{ concurrency: "unbounded" }
						)
						return {
							won: outcomes.filter((outcome) => outcome === "won").length,
							conflicted: outcomes.filter((outcome) => outcome === "conflicted").length,
						}
					})

				for (let round = 0; round < 50; round++) {
					expect(yield* race(round, 2), `round ${round}`).toEqual({ won: 1, conflicted: 1 })
				}
				expect(yield* store.count(allNotes)).toBe(50)

				expect(yield* race(50, 20)).toEqual({ won: 1, conflicted: 19 })
				expect(yield* store.count(allNotes)).toBe(51)
				expect(rec.asyncTransactions()).toBe(0)
			}).pipe(Effect.provide(storeOver(sqlLayer({ storage: rec.storage }))))
			shim.close()
		})
	)
})

describe("DurableObjectSql: what else the synchronous commit does", () => {
	/** A client over a fresh shim, with a `marks` table, and the recording around the shim. */
	const withMarks = <A, E>(body: (sql: SqlClient.SqlClient, rec: Recording, marks: Effect.Effect<ReadonlyArray<string>, unknown>) => Effect.Effect<A, E, never>) =>
		Effect.gen(function* () {
			const shim = DurableObjectStorage.make()
			const rec = recording(shim)
			const result = yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`CREATE TABLE marks (ref TEXT NOT NULL)`
				const marks = sql<{ readonly ref: string }>`SELECT ref FROM marks ORDER BY ref`.pipe(Effect.map((rows) => rows.map((row) => row.ref)))
				return yield* body(sql, rec, marks)
			}).pipe(Effect.provide(Do.DurableObjectSql.layer({ storage: rec.storage })), Effect.ensuring(Effect.sync(() => shim.close())))
			return result
		})

	it.live("sql.afterCommit runs once the commit has returned, and not after a rollback", () =>
		withMarks((sql, rec) =>
			Effect.gen(function* () {
				const depths: Array<number> = []
				yield* sql.withTransaction(
					sql`INSERT INTO marks (ref) VALUES ('a')`.pipe(Effect.andThen(sql.afterCommit(Effect.sync(() => depths.push(rec.depth())))))
				)
				expect(depths).toEqual([0])
				yield* Effect.flip(
					sql.withTransaction(sql.afterCommit(Effect.sync(() => depths.push(rec.depth()))).pipe(Effect.andThen(Effect.fail(new Boom({ step: "after" })))))
				)
				expect(depths).toEqual([0])
			})
		)
	)

	it.live("fibres forked inside a commit run inside it, all of it in one transactionSync", () =>
		withMarks((sql, rec, marks) =>
			Effect.gen(function* () {
				rec.reset()
				yield* sql.withTransaction(
					Effect.all(
						["x", "y", "z"].map((ref) => Effect.yieldNow.pipe(Effect.andThen(sql`INSERT INTO marks (ref) VALUES (${ref})`))),
						{ concurrency: "unbounded" }
					)
				)
				expect(rec.commits()).toBe(1)
				expect(rec.log).toEqual(["start", "end"])
				expect(yield* marks).toEqual(["x", "y", "z"])
			})
		)
	)

	it.live("two appends inside one sql.withTransaction commit together, or neither does", () =>
		Effect.gen(function* () {
			const shim = DurableObjectStorage.make()
			const rec = recording(shim)
			yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const store = yield* EventStore
				rec.reset()
				yield* sql.withTransaction(Effect.andThen(store.append(projectWith("Bridge", [], 0)), store.append(projectWith("Tunnel", [], 1))))
				expect(rec.commits()).toBe(1)
				expect(yield* storedIds).toHaveLength(2)
				const failed = yield* Effect.exit(
					sql.withTransaction(
						Effect.andThen(store.append(projectWith("Viaduct", [], 2)), Effect.andThen(store.append(projectWith("Pier", [], 3)), Effect.fail(new Boom({ step: "after both" }))))
					)
				)
				expect(Exit.isFailure(failed)).toBe(true)
				expect(yield* storedIds).toHaveLength(2)
				expect(rec.asyncTransactions()).toBe(0)
			}).pipe(Effect.provide(storeOver(Do.DurableObjectSql.layer({ storage: rec.storage }))))
			shim.close()
		})
	)

	it.live("an interrupt that reaches the caller during a kept commit reports it kept, and runs afterCommit once", () =>
		withMarks((sql, _rec, marks) =>
			Effect.gen(function* () {
				// The body interrupts its own caller, as a fibre it wakes would.
				let afterCommits = 0
				let direct: Exit.Exit<unknown, unknown> | undefined
				yield* Effect.withFiber((caller) =>
					sql
						.withTransaction(
							sql`INSERT INTO marks (ref) VALUES ('a')`.pipe(
								Effect.andThen(sql.afterCommit(Effect.sync(() => (afterCommits += 1)))),
								Effect.andThen(Effect.sync(() => caller.interruptUnsafe()))
							)
						)
						.pipe(Effect.onExit((exit) => Effect.sync(() => (direct = exit))))
				).pipe(Effect.forkChild, Effect.flatMap(Fiber.await))
				expect(yield* marks).toEqual(["a"])
				// The commit ran to its end, afterCommit included; the caller's interrupt is delivered only once
				// withTransaction has returned, as it is after any uninterruptible effect.
				expect(afterCommits).toBe(1)
				expect(direct !== undefined && (Exit.isSuccess(direct) || Cause.hasInterruptsOnly(direct.cause)), String(direct)).toBe(true)
			})
		)
	)

	it.live("a race whose other side the commit wakes keeps the commit, reports it, and runs afterCommit once", () =>
		withMarks((sql, _rec, marks) =>
			Effect.gen(function* () {
				let afterCommits = 0
				const woken = yield* Deferred.make<void>()
				const raced = yield* Effect.exit(
					Effect.race(
						sql.withTransaction(
							sql`INSERT INTO marks (ref) VALUES ('b')`.pipe(
								Effect.andThen(sql.afterCommit(Effect.sync(() => (afterCommits += 1)))),
								Effect.andThen(Deferred.succeed(woken, undefined))
							)
						),
						Deferred.await(woken)
					)
				)
				expect(Exit.isSuccess(raced), String(raced)).toBe(true)
				expect(yield* marks).toEqual(["b"])
				expect(afterCommits).toBe(1)
			})
		)
	)

	it.live("a wait inside an uninterruptible region still ends the commit, and no statement after it lands", () =>
		withMarks((sql, _rec, marks) =>
			Effect.gen(function* () {
				const gate = new Promise<void>((resolve) => setTimeout(resolve, 20))
				const exit = yield* Effect.exit(
					sql.withTransaction(
						sql`INSERT INTO marks (ref) VALUES ('a1')`.pipe(
							Effect.andThen(Effect.uninterruptible(Effect.promise(() => gate))),
							Effect.andThen(sql`INSERT INTO marks (ref) VALUES ('a2')`)
						)
					)
				)
				expect(saysCommitCannotWait(defectMessage(exit)), String(defectMessage(exit))).toBe(true)
				yield* Effect.promise(() => gate)
				yield* Effect.sleep("20 millis")
				expect(yield* marks).toEqual([])
			})
		)
	)

	it.live("a detached fibre that waits is not part of the commit: its later steps never run", () =>
		withMarks((sql, _rec, marks) =>
			Effect.gen(function* () {
				yield* sql.withTransaction(
					sql`INSERT INTO marks (ref) VALUES ('x')`.pipe(
						Effect.andThen(Effect.forkDetach(Effect.sleep("1 millis").pipe(Effect.andThen(sql`INSERT INTO marks (ref) VALUES ('y')`))))
					)
				)
				yield* Effect.sleep("30 millis")
				expect(yield* marks).toEqual(["x"])
			})
		)
	)

	it.live("a commit the storage refuses fails with a SqlError", () =>
		Effect.gen(function* () {
			const shim = DurableObjectStorage.make()
			const refusing: ObjectStorage = {
				...shim,
				sql: shim.sql,
				transactionSync: (closure) => {
					shim.transactionSync(closure)
					throw new Error("the object could not commit")
				},
			}
			const failure = yield* Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				return yield* Effect.flip(sql.withTransaction(sql`SELECT 1`))
			}).pipe(Effect.provide(Do.DurableObjectSql.layer({ storage: refusing })))
			expect(SqlError.isSqlError(failure)).toBe(true)
			shim.close()
		})
	)

	it.live("a transaction of another object's client inside one of this client's fails with a SqlError", () =>
		withMarks((sql, _rec, marks) =>
			Effect.gen(function* () {
				const other = DurableObjectStorage.make()
				const otherLayer = Do.DurableObjectSql.layer({ storage: other })
				const failure = yield* Effect.flip(
					sql.withTransaction(
						sql`INSERT INTO marks (ref) VALUES ('a')`.pipe(
							Effect.andThen(Effect.flatMap(SqlClient.SqlClient, (inner) => inner.withTransaction(inner`SELECT 1`)).pipe(Effect.provide(otherLayer)))
						)
					)
				)
				expect(SqlError.isSqlError(failure)).toBe(true)
				expect(failure.message).toMatch(/different SQLite client/)
				expect(yield* marks).toEqual([])
				other.close()
			})
		)
	)
})
