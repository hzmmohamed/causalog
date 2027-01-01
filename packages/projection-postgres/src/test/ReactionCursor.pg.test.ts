/**
 * #231 (RX02a): a reaction's cursor over Postgres (`docs/architecture/queries.md` §8, DR-33). Two processes'
 * layers, each with its own client on one database, run `Reaction.layer` over `ReactionCursor.layer({ schema })`:
 * one replica runs the reaction and the other stands by on the lease, then takes over from the cursor the first
 * saved. The cursor is a row of the schema's `projection_checkpoints` under the reaction's name, beside a declared
 * projector's, which it leaves alone. Runs with `GES_PG_URL` set.
 */
import { expect, it } from "@effect/vitest"
import { Context, DateTime, Effect, Exit, Layer, Queue, Schema as S, Scope, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { Duration } from "effect"

import { describePg, pgUrl } from "../../../postgres/src/test/postgresFixtures.js"
import { libraryDomains } from "../../../causalog/examples/library/registry.js"
import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Causalog from "../../../causalog/src/index.js"
import * as Model from "../../../causalog/src/Model.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { stamp, upsert } from "../../../projection/src/Intent.js"
import * as Declaration from "../Declaration.js"
import * as ProjectionPostgres from "../index.js"
import type { RuntimeSpec } from "../Runtime.js"
import type { Intent } from "../SqlIntent.js"
import * as ProjectorTesting from "../testing.js"

const registry = Registry.define({
	...libraryDomains,
	Reminders: {
		LoanOverdue: { payload: { day: S.String }, backlinks: { loan: "BookLoaned" }, oneFactPer: "occurrence" },
		ReminderSent: { payload: { note: S.String }, backlinks: { overdue: "LoanOverdue" }, oneFactPer: "occurrence" },
	},
})

const { Command, Filter, Id } = Model.kit(registry)
const { Commands } = Causalog

const RecordReminder = Command.make("RecordReminder", {
	description: "Records a reminder for an overdue loan.",
	offline: false,
	input: { overdue: Id.existing("LoanOverdue"), note: S.String },
	emits: ["ReminderSent"],
	handle: (input, chain) =>
		chain.add("reminder", { tag: "ReminderSent", payload: { note: input.note }, backlinks: { overdue: input.overdue } }),
})

/** A declared projector in the same schema: one row per loan. Its checkpoint row must stay as it is. */
const loans: Omit<RuntimeSpec, "schema"> = {
	id: "loans",
	name: "Loans",
	registry,
	declaration: [
		Declaration.table("loans", ddl`CREATE TABLE loans (id TEXT PRIMARY KEY)`, {
			lww: ["row"],
		}),
	],
	handlers: {
		BookLoaned: {
			run: (e) => Effect.succeed<ReadonlyArray<Intent>>([upsert("loans", { id: e.id }, {}, stamp(e), { insert: {} })]),
		},
	},
}

/** The reaction key: 32 bytes. */
const KEY = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i)
const REACTION = "RemindOverdue"

type Ctx = Context.Context<any>

/** A book, a member and a loan of it: the loan's id. */
const seedLoan = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.make(registry)
			.add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.member } }))
	)
	return ids.loan
})

/** Appends `count` overdue loans, one append each: their ids, in order. */
const appendOverdues = (loan: Causalog.EventId<"BookLoaned">, count: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const start = DateTime.makeUnsafe("2026-12-01T00:00:00Z")
		const ids: Array<string> = []
		for (let i = 0; i < count; i++) {
			const { ids: appended } = yield* store.append(
				DraftEventChain.make(registry).add("overdue", {
					tag: "LoanOverdue",
					payload: { day: DateTime.formatIso(DateTime.add(start, { days: i })) },
					backlinks: { loan },
				})
			)
			ids.push(appended.overdue)
		}
		return ids
	})

const reminders = Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(Filter.tag("ReminderSent")))).pipe(
	Effect.map((events) => Array.from(events) as ReadonlyArray<any>)
)

/** Opens `layer` over `context` in a scope of its own: `close` closes it, its client and its lease with it. */
const open = (layer: Layer.Layer<any, any, any>, context: Ctx) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const built = yield* Layer.buildWithScope(layer, scope).pipe(Effect.provide(context))
		return { context: Context.merge(context, built), close: Scope.close(scope, Exit.void) }
	})

/** Takes `n` items from `queue` in order, failing after `within`. */
const takeN = <A>(queue: Queue.Queue<A>, n: number, within: string = "20 seconds") =>
	Effect.forEach(Array.from({ length: n }), () => Queue.take(queue)).pipe(
		Effect.timeoutOrElse({
			duration: within as Duration.Input,
			orElse: () => Effect.die(new Error(`fewer than ${n} items within ${within}`)),
		})
	)

/** Runs `check` until it holds, 20 ms apart, at most `tries` times. */
const eventually = <A>(check: Effect.Effect<A, unknown, any>, holds: (a: A) => boolean, what: string, tries = 1_000) =>
	Effect.gen(function* () {
		for (let i = 0; i < tries; i++) {
			const value = yield* check
			if (holds(value)) return value
			yield* Effect.sleep("20 millis")
		}
		return yield* Effect.die(new Error(`never held: ${what}`))
	})

describePg("reactions over Postgres", () => {
		it.live(
			"#231: over Postgres one replica runs a reaction, and another takes over from its cursor",
			() =>
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* ProjectorTesting.withStore(loans, store, (h) =>
						Effect.gen(function* () {
							const loan = yield* h.withStore(seedLoan)
							// The declared projector's row in the same schema.
							yield* h.withStore(h.projector.catchUp.setup)
							yield* h.run
							const checkpoints = h.rows("projection_checkpoints", { orderBy: ["projection_id"] })
							const projectorRow = (yield* checkpoints).find((row) => row["projection_id"] === "loans")
							expect(projectorRow).toBeDefined()

							const handled = yield* Queue.unbounded<{ readonly replica: string; readonly id: string }>()
							/** One process: its own client on the database, its reaction layer over the Postgres cursor. */
							const replica = (name: string) =>
								Effect.gen(function* () {
									const remind = Causalog.Reaction.make(REACTION, {
										on: Filter.tag("LoanOverdue"),
										from: "beginning",
										run: (event: any) =>
											Effect.andThen(
												Queue.offer(handled, { replica: name, id: event.id }),
												Commands.run(RecordReminder, { overdue: event.id, note: "Please bring the book back." })
											),
									})
									const cursor = ProjectionPostgres.ReactionCursor.layer({ schema: h.schema, pollInterval: "200 millis" })
									const reactions = Causalog.Reaction.layer([remind], { key: KEY }).pipe(
										Layer.provide(cursor),
										Layer.provide(ProjectorTesting.layerFor(pgUrl!))
									)
									const opened = yield* open(reactions, store)
									const status: Effect.Effect<any> = Causalog.Reaction.status(remind).pipe(Effect.provide(opened.context))
									return { name, status, close: opened.close }
								})

							// Two replicas: one runs the reaction, the other stands by.
							const a = yield* replica("a")
							const b = yield* replica("b")
							const phases = yield* eventually(
								Effect.all([a.status, b.status]),
								(s) => s.map((x: any) => x._tag).sort().join() === "Running,Standby",
								"one replica running, the other on standby"
							)
							const [running, standby] = phases[0]._tag === "Running" ? [a, b] : [b, a]

							// 20 events: 20 reminders, 20 calls of the run in all, every one on the running replica.
							const first = yield* h.withStore(appendOverdues(loan, 20))
							const calls = yield* takeN(handled, 20)
							expect(calls).toEqual(first.map((id) => ({ replica: running.name, id })))
							const stored = yield* eventually(h.withStore(reminders), (r) => r.length === 20, "20 reminders")
							expect(new Set(stored.map((r) => r.backlinks.overdue))).toEqual(new Set(first))
							expect(yield* standby.status).toMatchObject({ _tag: "Standby" })

							// The running one closes; 5 more: the other handles those 5 and none of the first 20.
							yield* running.close
							const more = yield* h.withStore(appendOverdues(loan, 5))
							const taken = yield* takeN(handled, 5)
							expect(taken).toEqual(more.map((id) => ({ replica: standby.name, id })))
							expect(yield* standby.status).toMatchObject({ _tag: "Running" })
							yield* eventually(h.withStore(reminders), (r) => r.length === 25, "25 reminders")
							yield* standby.close

							// Both closed, one appended meanwhile: a third replica handles it once, and then the next.
							const [meanwhile] = yield* h.withStore(appendOverdues(loan, 1))
							const c = yield* replica("c")
							expect(yield* takeN(handled, 1)).toEqual([{ replica: "c", id: meanwhile }])
							const [next] = yield* h.withStore(appendOverdues(loan, 1))
							expect(yield* takeN(handled, 1)).toEqual([{ replica: "c", id: next }])
							const all = yield* eventually(h.withStore(reminders), (r) => r.length === 27, "27 reminders")
							expect(new Set(all.map((r) => r.backlinks.overdue)).size).toBe(27)
							yield* c.close

							// The cursor is a row of the schema's projection_checkpoints under the reaction's name; the
							// declared projector's row is untouched.
							const rows = yield* checkpoints
							const cursorRow = rows.find((row) => row["projection_id"] === REACTION)
							expect(cursorRow).toBeDefined()
							expect(Number(cursorRow!["last_sequence_number"])).toBeGreaterThan(0)
							expect(rows.find((row) => row["projection_id"] === "loans")).toEqual(projectorRow)
						})
					)
				}).pipe(Effect.scoped, Effect.provide(ProjectorTesting.layer)) as Effect.Effect<void, unknown>,
			60_000
		)
})

describePg("a reaction's cursor in a schema of its own", () => {
	it.live(
		"the cursor's layer creates projection_checkpoints where there is none, and keeps the reaction's row there",
		() =>
			ProjectorTesting.withScratchSchema("reaction_cursor", (schema) =>
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					const loan = yield* seedLoan.pipe(Effect.provide(store))
					const handled = yield* Queue.unbounded<string>()
					const remind = Causalog.Reaction.make(REACTION, {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event) => Queue.offer(handled, event.id),
					})
					const reactions = Causalog.Reaction.layer([remind], { key: KEY }).pipe(
						Layer.provide(ProjectionPostgres.ReactionCursor.layer({ schema })),
						Layer.provide(ProjectorTesting.layerFor(pgUrl!))
					)
					const opened = yield* open(reactions, store)
					const [overdue] = yield* appendOverdues(loan, 1).pipe(Effect.provide(store))
					expect(yield* takeN(handled, 1)).toEqual([overdue])
					yield* opened.close
					const sql = yield* SqlClient.SqlClient
					const rows = yield* sql<{ projection_id: string; last_sequence_number: string }>`
						SELECT projection_id, last_sequence_number FROM ${sql(schema)}.projection_checkpoints
					`.withoutTransform
					expect(rows.map((row) => row.projection_id)).toEqual([REACTION])
					expect(Number(rows[0]!.last_sequence_number)).toBeGreaterThan(0)
				})
			).pipe(Effect.scoped, Effect.provide(ProjectorTesting.layer)) as Effect.Effect<void, unknown>,
		30_000
	)
})

describePg("a reaction named like a projector", () => {
	it.live(
		"a reaction with the name of a projector of its schema is refused before it takes that projector's row or lease",
		() =>
			Effect.gen(function* () {
				const store = yield* ProjectorTesting.memoryStore(registry)
				yield* ProjectorTesting.withStore(loans, store, (h) =>
					Effect.gen(function* () {
						yield* h.withStore(seedLoan)
						yield* h.withStore(h.projector.catchUp.setup)
						yield* h.run
						const checkpoints = h.rows("projection_checkpoints", { orderBy: ["projection_id"] })
						const before = yield* checkpoints
						const named = Causalog.Reaction.make("loans", {
							on: Filter.tag("LoanOverdue"),
							from: "beginning",
							run: () => Effect.void,
						})
						const reactions = Causalog.Reaction.layer([named], { key: KEY }).pipe(
							Layer.provide(ProjectionPostgres.ReactionCursor.layer({ schema: h.schema })),
							Layer.provide(ProjectorTesting.layerFor(pgUrl!))
						)
						const opened = yield* open(reactions, store)
						const stopped: any = yield* eventually(
							Causalog.Reaction.status(named).pipe(Effect.provide(opened.context)),
							(s: any) => s._tag === "Stopped",
							"the reaction is refused"
						)
						expect(stopped.event).toBeUndefined()
						expect(stopped.message).toContain("the name of a projector")
						yield* opened.close
						expect(yield* checkpoints).toEqual(before)
					})
				)
			}).pipe(Effect.scoped, Effect.provide(ProjectorTesting.layer)) as Effect.Effect<void, unknown>,
		30_000
	)
})
