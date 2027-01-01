/**
 * #231 (RX02a): reactions over `subscribe`, with a durable cursor (`docs/architecture/queries.md` §8, DR-33).
 * A reaction's events take their time and their seed from the event that set it off (`docs/spec/event-id.md`
 * §4.1, §5), so a second delivery, a retry or a second replica stores nothing new. A new reaction starts with the
 * next event; a refused command is an answer and the reaction goes on; a run that dies stops its reaction at that
 * event; one event runs at most one command.
 *
 * The fixture is the library: an overdue loan (`LoanOverdue`) sets off a reminder (`ReminderSent`), an
 * `occurrence` tag whose `$nonce` the test derives with the vectors' reference functions.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Clock, Context, DateTime, Effect, Exit, Layer, Logger, Queue, References, Schema as S, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import type { Duration } from "effect"

import { deriveNonce, nonceValue, reactionSeed } from "../../test-vectors/reference.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import * as Causalog from "../index.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"
import { StorageUnreachable } from "../StoreErrors.js"
import { StorageBusy } from "../StoreErrors.js"
import { AppendConflicted } from "../CommandBuilder.js"
import { BOOK, libraryDomains, MARY } from "./libraryFixture.js"
import { storedFormOf } from "./storedForm.js"

const registry = Registry.define({
	...libraryDomains,
	Reminders: {
		LoanOverdue: { payload: { day: S.String }, backlinks: { loan: "BookLoaned" }, oneFactPer: "occurrence" },
		ReminderSent: { payload: { note: S.String }, backlinks: { overdue: "LoanOverdue" }, oneFactPer: "occurrence" },
		ReminderLogged: { payload: { note: S.String }, backlinks: { overdue: "LoanOverdue" }, oneFactPer: "occurrence" },
	},
})

const { Command, Query, Filter, Id, Requirement, refuse } = Model.kit(registry)
const { Commands } = Causalog

const RemindersOf = Query.make("RemindersOf", {
	description: "The reminders sent for an overdue loan.",
	params: { overdue: Id("LoanOverdue") },
	sources: ({ overdue }) => Filter.tag("ReminderSent").tracesTo(overdue, { via: "overdue" }),
	fold: (f) => f.count(),
})

const NotRemindedYet = Requirement.make("NotRemindedYet", {
	over: RemindersOf,
	holds: (reminders) => reminders === 0,
	otherwise: refuse("AlreadyReminded", "A reminder was already sent for this overdue loan."),
})

const SendReminder = Command.make("SendReminder", {
	description: "Sends a reminder for an overdue loan, once.",
	offline: false,
	input: { overdue: Id.existing("LoanOverdue"), note: S.String },
	requires: (input) => [NotRemindedYet.for({ overdue: input.overdue })],
	emits: ["ReminderSent"],
	handle: (input, chain) =>
		chain.add("reminder", { tag: "ReminderSent", payload: { note: input.note }, backlinks: { overdue: input.overdue } }),
})

/** Records a reminder, with no requirement: only the event's id keeps a second delivery from storing another. */
const RecordReminder = Command.make("RecordReminder", {
	description: "Records a reminder for an overdue loan.",
	offline: false,
	input: { overdue: Id.existing("LoanOverdue"), note: S.String },
	emits: ["ReminderSent"],
	handle: (input, chain) =>
		chain.add("reminder", { tag: "ReminderSent", payload: { note: input.note }, backlinks: { overdue: input.overdue } }),
})

/** The time `SendReminderAtNine`'s handler gives its event itself. */
const NINE = DateTime.makeUnsafe("2026-12-31T09:00:00Z")

const SendReminderAtNine = Command.make("SendReminderAtNine", {
	description: "Sends a reminder dated nine o'clock on the last day of the year.",
	offline: false,
	input: { overdue: Id.existing("LoanOverdue"), note: S.String },
	emits: ["ReminderSent"],
	handle: (input, chain) =>
		chain.add("reminder", {
			tag: "ReminderSent",
			payload: { note: input.note },
			backlinks: { overdue: input.overdue },
			occurredAt: NINE,
		}),
})

const SendAndLogReminder = Command.make("SendAndLogReminder", {
	description: "Sends a reminder and logs it: one command, a chain of two events.",
	offline: false,
	input: { overdue: Id.existing("LoanOverdue"), note: S.String },
	emits: ["ReminderSent", "ReminderLogged"],
	handle: (input, chain) =>
		chain
			.add("reminder", { tag: "ReminderSent", payload: { note: input.note }, backlinks: { overdue: input.overdue } })
			.add("logged", { tag: "ReminderLogged", payload: { note: input.note }, backlinks: { overdue: input.overdue } }),
})

/** The reaction key: 32 bytes, 0x40 … 0x5f (the vectors' test reaction key). */
const KEY = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i)
/** Another reaction key: 48 bytes, more than the 32 required. */
const OTHER_KEY = Uint8Array.from({ length: 48 }, (_, i) => 0xa0 + (i % 0x40))
/** A fixed seed for appending one overdue loan with the same id to two stores. */
const OVERDUE_SEED = Uint8Array.from({ length: 32 }, (_, i) => 0x10 + i)

type Ctx = Context.Context<any>

/** A new, empty memory store, built in the test's scope. */
const openStore: Effect.Effect<Ctx, never, Scope.Scope> = Layer.build(Memory.layer(registry))

/** Opens `layer` over `context` in a scope of its own: `close` closes it (its reactions stop). */
const open = (layer: Layer.Layer<any, any, any>, context: Ctx, options?: { readonly logs?: Array<string> }) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const logs = options?.logs
		const built = yield* Layer.buildWithScope(layer, scope).pipe(
			Effect.provide(context),
			logs === undefined ? (effect) => effect : Effect.provide(Logger.layer([capture(logs)]))
		)
		return { context: Context.merge(context, built), close: Scope.close(scope, Exit.void) }
	})

/** A logger that keeps each line as text: its message, its annotations and its cause. */
const capture = (lines: Array<string>) =>
	Logger.make(({ message, cause, fiber }) => {
		const annotations = fiber.getRef(References.CurrentLogAnnotations)
		const text = (value: unknown): string =>
			typeof value === "string"
				? value
				: value instanceof Error
					? `${value.name}: ${value.message}`
					: JSON.stringify(value, (_, v) => (v instanceof Error ? `${v.name}: ${v.message}` : v))
		const parts = Array.isArray(message) ? message : [message]
		lines.push(
			[...parts.map(text), text(annotations), Cause.hasFails(cause) || Cause.hasDies(cause) ? Cause.pretty(cause) : ""].join(" ")
		)
	})

/** When the loan was made: fixed, so two stores hold it with one id. */
const LENT = DateTime.makeUnsafe("2026-12-01T10:00:00Z")

/** A book, a member and a loan of it: the loan's id. */
const seedLoan = Effect.gen(function* () {
	const store = yield* EventStore
	const { ids } = yield* store.append(
		DraftEventChain.make(registry)
			.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {}, occurredAt: LENT })
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {}, occurredAt: LENT })
			.add("loan", (ctx) => ({
				tag: "BookLoaned",
				payload: {},
				backlinks: { book: ctx.refs.book, member: ctx.refs.member },
				occurredAt: LENT,
			}))
	)
	return ids.loan
})

/** Appends one overdue loan: its id. */
const appendOverdue = (
	loan: string,
	day: string,
	options?: { readonly occurredAt?: DateTime.Utc; readonly seed?: Uint8Array }
) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const { ids } = yield* store.append(
			DraftEventChain.make(registry).add("overdue", {
				tag: "LoanOverdue",
				payload: { day },
				backlinks: { loan: loan as Causalog.EventId<"BookLoaned"> },
				...(options?.occurredAt === undefined ? {} : { occurredAt: options.occurredAt }),
			}),
			options?.seed === undefined ? {} : { seed: options.seed }
		)
		return ids.overdue as string
	})

/** The stored events of `tag`, in the store's order. */
const eventsOf = (tag: "LoanOverdue" | "ReminderSent" | "ReminderLogged") =>
	Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(Filter.tag(tag)))).pipe(
		Effect.map((events) => Array.from(events) as ReadonlyArray<any>)
	)

/** The reminders that backlink each overdue loan, by its id. */
const remindersByOverdue = Effect.map(eventsOf("ReminderSent"), (reminders) => {
	const counts: Record<string, number> = {}
	for (const reminder of reminders) counts[reminder.backlinks.overdue] = (counts[reminder.backlinks.overdue] ?? 0) + 1
	return counts
})

/** Takes `n` items from `queue` in order, failing after `within` on the live clock. */
const takeN = <A>(queue: Queue.Queue<A>, n: number, within: string = "5 seconds") =>
	Effect.forEach(Array.from({ length: n }), () => Queue.take(queue)).pipe(
		Effect.timeoutOrElse({
			duration: within as Duration.Input,
			orElse: () => Effect.die(new Error(`fewer than ${n} items within ${within}`)),
		})
	)

/**
 * Runs `check` until it holds, moving time on between tries by `advance` (a live sleep, or the TestClock), at most
 * `tries` times.
 */
const eventually = <A>(
	check: Effect.Effect<A, unknown, any>,
	holds: (a: A) => boolean,
	options: { readonly advance: Effect.Effect<void>; readonly tries: number; readonly what: string }
) =>
	Effect.gen(function* () {
		for (let i = 0; i < options.tries; i++) {
			const value = yield* check
			if (holds(value)) return value
			yield* options.advance
		}
		return yield* Effect.die(new Error(`never held: ${options.what}`))
	})

const live = { advance: Effect.sleep("10 millis"), tries: 500 } as const
const test = { advance: Effect.andThen(TestClock.adjust("10 millis"), Effect.yieldNow), tries: 2_000 } as const

describe("#231: reactions over subscribe, with a durable cursor", () => {
	it.live(
		"#231: a reaction's event takes its time and its nonce from the event that set it off",
		() =>
			Effect.gen(function* () {
				const nonces: Array<string> = []
				const triggers: Array<string> = []
				// An hour ago, with a fixed seed: the same overdue loan, with one id, in both stores.
				const anHourAgo = DateTime.subtract(yield* DateTime.now, { hours: 1 })
				for (const [key, name] of [
					[KEY, "RemindOverdue"],
					[OTHER_KEY, "RemindLender"],
				] as const) {
					const store = yield* openStore
					const loan = yield* seedLoan.pipe(Effect.provide(store))
					const slept: Array<boolean> = []
					const remind = Causalog.Reaction.make(name, {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event: any) =>
							Effect.gen(function* () {
								// The clock is not frozen inside a run: a sleep returns.
								yield* Effect.sleep("20 millis")
								slept.push(true)
								return yield* Commands.run(RecordReminder, { overdue: event.id, note: "Please bring the book back." })
							}),
					})
					const reactions = Causalog.Reaction.layer([remind], { key }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
					const opened = yield* open(reactions, store)

					const overdue = yield* appendOverdue(loan, "2026-12-30", { occurredAt: anHourAgo, seed: OVERDUE_SEED }).pipe(
						Effect.provide(store)
					)
					const reminder = yield* eventually(Effect.map(eventsOf("ReminderSent"), (all) => all[0]).pipe(Effect.provide(store)), (r) => r !== undefined, {
						...live,
						what: "a reminder is stored",
					})
					expect(slept).toEqual([true])
					expect(DateTime.toEpochMillis(reminder.occurredAt)).toBe(DateTime.toEpochMillis(anHourAgo))
					expect(reminder.backlinks.overdue).toBe(overdue)

					const stored = yield* storedFormOf(reminder.id).pipe(Effect.provide(store))
					const expected = nonceValue(deriveNonce(reactionSeed(key, overdue, name), "ReminderSent", 0))
					expect((stored.encodedPayload as { $nonce: string }).$nonce).toBe(expected)
					nonces.push(expected)
					triggers.push(overdue)
					yield* opened.close
				}
				// Two sets of key and name, one overdue loan: two nonces.
				expect(triggers[0]).toBe(triggers[1])
				expect(new Set(nonces).size).toBe(2)

				// An occurredAt the handler sets itself is kept.
				{
					const store = yield* openStore
					const loan = yield* seedLoan.pipe(Effect.provide(store))
					const atNine = Causalog.Reaction.make("RemindAtNine", {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event: any) => Commands.run(SendReminderAtNine, { overdue: event.id, note: "Dated nine o'clock." }),
					})
					const reactions = Causalog.Reaction.layer([atNine], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
					const opened = yield* open(reactions, store)
					yield* appendOverdue(loan, "2026-12-30", { occurredAt: DateTime.subtract(yield* DateTime.now, { hours: 1 }) }).pipe(
						Effect.provide(store)
					)
					const reminder = yield* eventually(Effect.map(eventsOf("ReminderSent"), (all) => all[0]).pipe(Effect.provide(store)), (r) => r !== undefined, {
						...live,
						what: "the nine o'clock reminder is stored",
					})
					expect(DateTime.toEpochMillis(reminder.occurredAt)).toBe(DateTime.toEpochMillis(NINE))
					yield* opened.close
				}

				// A key shorter than 32 bytes fails the layer.
				{
					const store = yield* openStore
					const remind = Causalog.Reaction.make("RemindOverdue", {
						on: Filter.tag("LoanOverdue"),
						run: (event: any) => Commands.run(RecordReminder, { overdue: event.id, note: "Too short a key." }),
					})
					const short = Uint8Array.from({ length: 31 }, (_, i) => i)
					const reactions = Causalog.Reaction.layer([remind], { key: short }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
					const exit = yield* Effect.exit(Effect.scoped(Layer.build(reactions as Layer.Layer<any, any, any>).pipe(Effect.provide(store))))
					expect(Exit.isFailure(exit)).toBe(true)
					expect(Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "").toContain("32")
				}
			}).pipe(Effect.scoped) as Effect.Effect<void, unknown>,
		15_000
	)

	it.live(
		"#231: a second delivery of an event stores nothing new",
		() =>
			Effect.gen(function* () {
				// A cursor whose save fails once, after the reminder was appended; kept across the layer's close.
				{
					const store = yield* openStore
					const loan = yield* seedLoan.pipe(Effect.provide(store))
					const runs = yield* Queue.unbounded<string>()
					const memoryCursor = Causalog.Reaction.layerCursorMemory
					const Cursor: any = Causalog.Reaction.Cursor
					const failingOnce = Layer.effect(
						Cursor,
						Effect.gen(function* () {
							const inner: any = yield* Cursor
							let failed = false
							return {
								...inner,
								save: (...args: ReadonlyArray<unknown>) =>
									failed
										? inner.save(...args)
										: Effect.suspend(() => {
												failed = true
												return Effect.die(new Error("the cursor's disk is full"))
											}),
							}
						})
					).pipe(Layer.provide(memoryCursor))
					const cursor = yield* Layer.build(failingOnce as Layer.Layer<any, any, any>)
					const remind = Causalog.Reaction.make("RemindOverdue", {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event: any) =>
							Effect.andThen(Queue.offer(runs, event.id), Commands.run(RecordReminder, { overdue: event.id, note: "Once." })),
					})
					const reactions = Causalog.Reaction.layer([remind], { key: KEY })
					const context = Context.merge(store, cursor)

					const first = yield* open(reactions, context)
					const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
					expect(yield* takeN(runs, 1)).toEqual([overdue])
					const reminder = yield* eventually(Effect.map(eventsOf("ReminderSent"), (all) => all[0]).pipe(Effect.provide(store)), (r) => r !== undefined, {
						...live,
						what: "a reminder is stored",
					})
					yield* first.close

					// Opened again, the event is delivered again: the run runs twice, the store holds one reminder.
					const second = yield* open(reactions, context)
					expect(yield* takeN(runs, 1)).toEqual([overdue])
					const reminders = yield* eventsOf("ReminderSent").pipe(Effect.provide(store))
					expect(reminders.map((r) => r.id)).toEqual([reminder.id])
					yield* second.close
				}

				// Second set: two layers with a cursor each, on one store, both handle the event: one reminder.
				{
					const store = yield* openStore
					const loan = yield* seedLoan.pipe(Effect.provide(store))
					const runs = yield* Queue.unbounded<string>()
					const opened: Array<{ readonly close: Effect.Effect<void> }> = []
					for (let i = 0; i < 2; i++) {
						const remind = Causalog.Reaction.make("RemindOverdue", {
							on: Filter.tag("LoanOverdue"),
							from: "beginning",
							run: (event: any) =>
								Effect.andThen(Queue.offer(runs, event.id), Commands.run(RecordReminder, { overdue: event.id, note: "Once." })),
						})
						const reactions = Causalog.Reaction.layer([remind], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
						opened.push(yield* open(reactions, store))
					}
					const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
					expect(yield* takeN(runs, 2)).toEqual([overdue, overdue])
					const reminders = yield* eventually(eventsOf("ReminderSent").pipe(Effect.provide(store)), (all) => all.length > 0, {
						...live,
						what: "a reminder is stored",
					})
					expect(reminders).toHaveLength(1)
					expect(reminders[0].backlinks.overdue).toBe(overdue)
					for (const layer of opened) yield* layer.close
				}
			}).pipe(Effect.scoped) as Effect.Effect<void, unknown>,
		15_000
	)

	it.live(
		"#231: a new reaction starts with the next event, unless told to read from the beginning",
		() =>
			Effect.gen(function* () {
				const store = yield* openStore
				const loan = yield* seedLoan.pipe(Effect.provide(store))
				const old: Array<string> = []
				for (const day of ["2026-12-27", "2026-12-28", "2026-12-29"]) old.push(yield* appendOverdue(loan, day).pipe(Effect.provide(store)))

				const fresh = yield* Queue.unbounded<string>()
				const everything = yield* Queue.unbounded<string>()
				const fromNext = Causalog.Reaction.make("CountOverdue", {
					on: Filter.tag("LoanOverdue"),
					run: (event: any) => Queue.offer(fresh, event.id),
				})
				const fromBeginning = Causalog.Reaction.make("CountEveryOverdue", {
					on: Filter.tag("LoanOverdue"),
					from: "beginning",
					run: (event: any) => Queue.offer(everything, event.id),
				})
				const cursor = yield* Layer.build(Causalog.Reaction.layerCursorMemory as Layer.Layer<any, any, any>)
				const context = Context.merge(store, cursor)
				const reactions = Causalog.Reaction.layer([fromNext, fromBeginning], { key: KEY })

				const first = yield* open(reactions, context)
				const fourth = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
				// The new reaction handles none of the three held before it started, then the fourth.
				expect(yield* takeN(fresh, 1)).toEqual([fourth])
				// From the beginning: all four, in the store's order.
				const order = (yield* eventsOf("LoanOverdue").pipe(Effect.provide(store))).map((e) => e.id)
				expect(order).toEqual([...old, fourth])
				expect(yield* takeN(everything, 4)).toEqual(order)
				expect(yield* Queue.size(fresh)).toBe(0)
				yield* first.close

				// Opened a second time on the same cursor: neither handles any again, and one appended meanwhile is handled.
				const fifth = yield* appendOverdue(loan, "2026-12-31").pipe(Effect.provide(store))
				const second = yield* open(reactions, context)
				expect(yield* takeN(fresh, 1)).toEqual([fifth])
				expect(yield* takeN(everything, 1)).toEqual([fifth])
				const sixth = yield* appendOverdue(loan, "2027-01-01").pipe(Effect.provide(store))
				expect(yield* takeN(fresh, 1)).toEqual([sixth])
				expect(yield* takeN(everything, 1)).toEqual([sixth])
				yield* second.close
			}).pipe(Effect.scoped) as Effect.Effect<void, unknown>,
		15_000
	)

	it.live(
		"#231: a refused command is an answer, and the reaction goes on",
		() =>
			Effect.gen(function* () {
				const store = yield* openStore
				const loan = yield* seedLoan.pipe(Effect.provide(store))
				const overdues: Array<string> = []
				for (const day of ["2026-12-28", "2026-12-29", "2026-12-30"]) overdues.push(yield* appendOverdue(loan, day).pipe(Effect.provide(store)))
				// The second already has its reminder, sent by hand: the command refuses it (AlreadyReminded).
				yield* Effect.flatMap(EventStore, (s) =>
					s.append(
						DraftEventChain.make(registry).add("reminder", {
							tag: "ReminderSent",
							payload: { note: "Sent by hand." },
							backlinks: { overdue: overdues[1] as Causalog.EventId<"LoanOverdue"> },
						})
					)
				).pipe(Effect.provide(store))

				const runs = yield* Queue.unbounded<string>()
				const remind = Causalog.Reaction.make("RemindOverdue", {
					on: Filter.tag("LoanOverdue"),
					from: "beginning",
					run: (event: any) =>
						Effect.andThen(Queue.offer(runs, event.id), Commands.run(SendReminder, { overdue: event.id, note: "Please bring the book back." })),
				})
				const cursor = yield* Layer.build(Causalog.Reaction.layerCursorMemory as Layer.Layer<any, any, any>)
				const context = Context.merge(store, cursor)
				const reactions = Causalog.Reaction.layer([remind], { key: KEY })
				const logs: Array<string> = []

				const first = yield* open(reactions, context, { logs })
				// The run was called once per event.
				expect(yield* takeN(runs, 3)).toEqual(overdues)
				const counts = yield* eventually(remindersByOverdue.pipe(Effect.provide(store)), (c) => c[overdues[2]!] === 1, {
					...live,
					what: "the third has its reminder",
				})
				// The first and the third have their reminder; the second only the one sent by hand.
				expect(counts).toEqual({ [overdues[0]!]: 1, [overdues[1]!]: 1, [overdues[2]!]: 1 })
				// One log line names the reaction, the event and the refusal.
				const refused = logs.filter((line) => line.includes("AlreadyReminded"))
				expect(refused).toHaveLength(1)
				expect(refused[0]).toContain("RemindOverdue")
				expect(refused[0]).toContain(overdues[1])
				const status = yield* Causalog.Reaction.status(remind).pipe(Effect.provide(first.context))
				expect(status).toMatchObject({ _tag: "Running" })
				yield* first.close

				// The cursor is past the third: opened again, only a fourth is handled.
				const second = yield* open(reactions, context)
				const fourth = yield* appendOverdue(loan, "2026-12-31").pipe(Effect.provide(store))
				expect(yield* takeN(runs, 1)).toEqual([fourth])
				expect(yield* Queue.size(runs)).toBe(0)
				yield* second.close
			}).pipe(Effect.scoped) as Effect.Effect<void, unknown>,
		15_000
	)

	it.effect(
		"#231: a reaction that cannot handle an event stops there, and the others go on",
		() =>
			Effect.gen(function* () {
				{
					const store = yield* openStore
					const loan = yield* seedLoan.pipe(Effect.provide(store))
					const overdues: Array<string> = []
					for (const day of ["2026-12-28", "2026-12-29", "2026-12-30"]) overdues.push(yield* appendOverdue(loan, day).pipe(Effect.provide(store)))

					const given: Array<string> = []
					const others: Array<string> = []
					const dies = Causalog.Reaction.make("RemindOverdue", {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event: any) =>
							Effect.suspend(() => {
								given.push(event.id)
								return event.id === overdues[1]
									? Effect.die(new Error("the reminder template is missing"))
									: Commands.run(RecordReminder, { overdue: event.id, note: "Please bring the book back." })
							}),
					})
					const counts = Causalog.Reaction.make("CountOverdue", {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event: any) => Effect.sync(() => others.push(event.id)),
					})
					const cursor = yield* Layer.build(Causalog.Reaction.layerCursorMemory as Layer.Layer<any, any, any>)
					const context = Context.merge(store, cursor)

					const first = yield* open(Causalog.Reaction.layer([dies, counts], { key: KEY }), context)
					const stopped = yield* eventually(Causalog.Reaction.status(dies).pipe(Effect.provide(first.context)), (s: any) => s._tag === "Stopped", {
						...test,
						what: "the reaction stops",
					})
					expect(stopped).toMatchObject({ _tag: "Stopped", event: { id: overdues[1], tag: "LoanOverdue" } })
					expect((stopped as { message: string }).message).toContain("the reminder template is missing")
					// The others go on: another reaction handled all three.
					yield* eventually(Effect.sync(() => others.length), (n) => n === 3, { ...test, what: "the other reaction handles all three" })
					expect(others).toEqual(overdues)
					expect(yield* Causalog.Reaction.status(counts).pipe(Effect.provide(first.context))).toMatchObject({ _tag: "Running" })
					// The third was never given to the one that stopped, however long it waits.
					yield* TestClock.adjust("10 minutes")
					expect(given).toEqual([overdues[0], overdues[1]])
					yield* first.close

					// Opened again with a run that works: it handles the second and the third.
					const fixed: Array<string> = []
					const works = Causalog.Reaction.make("RemindOverdue", {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event: any) =>
							Effect.andThen(
								Effect.sync(() => fixed.push(event.id)),
								Commands.run(RecordReminder, { overdue: event.id, note: "Please bring the book back." })
							),
					})
					const second = yield* open(Causalog.Reaction.layer([works], { key: KEY }), context)
					yield* eventually(Effect.sync(() => fixed.length), (n) => n === 2, { ...test, what: "the second and the third are handled" })
					expect(fixed).toEqual([overdues[1], overdues[2]])
					const reminders = yield* eventually(remindersByOverdue.pipe(Effect.provide(store)), (c) => Object.keys(c).length === 3, {
						...test,
						what: "every overdue loan has its reminder",
					})
					expect(reminders).toEqual({ [overdues[0]!]: 1, [overdues[1]!]: 1, [overdues[2]!]: 1 })
					yield* second.close
				}

				// Second set: a run that fails twice with StorageUnreachable, then succeeds, is retried with a growing
				// delay, and never shows as stopped.
				{
					const store = yield* openStore
					const loan = yield* seedLoan.pipe(Effect.provide(store))
					const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
					const attempts: Array<number> = []
					const flaky = Causalog.Reaction.make("RemindOverdue", {
						on: Filter.tag("LoanOverdue"),
						from: "beginning",
						run: (event: any) =>
							Effect.gen(function* () {
								attempts.push(yield* Clock.currentTimeMillis)
								if (attempts.length <= 2) return yield* Effect.fail(new StorageUnreachable({ message: "the store is restarting" }))
								return yield* Commands.run(RecordReminder, { overdue: event.id, note: "Please bring the book back." })
							}),
					})
					const reactions = Causalog.Reaction.layer([flaky], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
					const opened = yield* open(reactions, store)
					const statuses: Array<string> = []
					yield* eventually(
						Effect.gen(function* () {
							const status: any = yield* Causalog.Reaction.status(flaky).pipe(Effect.provide(opened.context))
							statuses.push(status._tag)
							return attempts.length
						}),
						(n) => n === 3,
						{ advance: Effect.andThen(TestClock.adjust("5 millis"), Effect.yieldNow), tries: 60_000, what: "the third attempt" }
					)
					expect(statuses).not.toContain("Stopped")
					const [t1, t2, t3] = attempts as [number, number, number]
					expect(t2 - t1).toBeGreaterThan(0)
					expect(t3 - t2).toBeGreaterThan(t2 - t1)
					const reminders = yield* eventually(eventsOf("ReminderSent").pipe(Effect.provide(store)), (all) => all.length === 1, {
						...test,
						what: "the reminder is stored",
					})
					expect(reminders[0].backlinks.overdue).toBe(overdue)
					expect(yield* Causalog.Reaction.status(flaky).pipe(Effect.provide(opened.context))).toMatchObject({ _tag: "Running" })
					yield* opened.close
				}
			}).pipe(Effect.scoped) as Effect.Effect<void, unknown>,
		30_000
	)

	it.live(
		"#231: one event, one command: a run that starts a second one stops",
		() =>
			Effect.gen(function* () {
				const store = yield* openStore
				const loan = yield* seedLoan.pipe(Effect.provide(store))
				const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))

				// A run that calls Commands.run twice stops at that event.
				const twice = Causalog.Reaction.make("RemindTwice", {
					on: Filter.tag("LoanOverdue"),
					from: "beginning",
					run: (event: any) =>
						Effect.andThen(
							Commands.run(SendReminderAtNine, { overdue: event.id, note: "First." }),
							Commands.run(SendReminderAtNine, { overdue: event.id, note: "Second." })
						),
				})
				// A run that calls no command passes the event.
				const seen: Array<string> = []
				const none = Causalog.Reaction.make("NoteOverdue", {
					on: Filter.tag("LoanOverdue"),
					from: "beginning",
					run: (event: any) => Effect.sync(() => seen.push(event.id)),
				})
				// One command whose chain has two events passes it too, and both events are stored.
				const chained: Array<string> = []
				const chain = Causalog.Reaction.make("RemindAndLog", {
					on: Filter.tag("LoanOverdue"),
					from: "beginning",
					run: (event: any) =>
						Effect.andThen(
							Effect.sync(() => chained.push(event.id)),
							Commands.run(SendAndLogReminder, { overdue: event.id, note: "Sent and logged." })
						),
				})
				const reactions = Causalog.Reaction.layer([twice, none, chain], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
				const opened = yield* open(reactions, store)

				const stopped: any = yield* eventually(Causalog.Reaction.status(twice).pipe(Effect.provide(opened.context)), (s: any) => s._tag === "Stopped", {
					...live,
					what: "the reaction that ran two commands stops",
				})
				expect(stopped).toMatchObject({ _tag: "Stopped", event: { id: overdue, tag: "LoanOverdue" } })
				expect(stopped.message).toContain("RemindTwice")
				expect(stopped.message).toContain("second reaction")
				expect(stopped.message).toContain("one command")

				// The others passed the event: each handles the next one too.
				const next = yield* appendOverdue(loan, "2026-12-31").pipe(Effect.provide(store))
				yield* eventually(Effect.sync(() => [seen.length, chained.length]), ([a, b]) => a === 2 && b === 2, {
					...live,
					what: "the two other reactions handle both events",
				})
				expect(seen).toEqual([overdue, next])
				expect(chained).toEqual([overdue, next])
				const logged = yield* eventually(eventsOf("ReminderLogged").pipe(Effect.provide(store)), (all) => all.length === 2, {
					...live,
					what: "both logs are stored",
				})
				expect(logged.map((e) => e.backlinks.overdue)).toEqual([overdue, next])
				// The chained command's reminder for each event (the stopped reaction never saw the next one).
				const counts = yield* remindersByOverdue.pipe(Effect.provide(store))
				expect(counts[next]).toBe(1)
				expect(counts[overdue]).toBeGreaterThanOrEqual(1)
				expect(yield* Causalog.Reaction.status(none).pipe(Effect.provide(opened.context))).toMatchObject({ _tag: "Running" })
				expect(yield* Causalog.Reaction.status(chain).pipe(Effect.provide(opened.context))).toMatchObject({ _tag: "Running" })
				yield* opened.close
			}).pipe(Effect.scoped) as Effect.Effect<void, unknown>,
		15_000
	)
})

describe("reactions: the paths the criteria do not reach", () => {
	const quiet = (name: string, run: (event: any) => Effect.Effect<unknown, any, any> = () => Effect.void) =>
		Causalog.Reaction.make(name, { on: Filter.tag("LoanOverdue"), from: "beginning", run })

	/** Whether building `layer` over a new store dies, and its defect's text. */
	const buildFails = (layer: Layer.Layer<any, any, any>) =>
		Effect.gen(function* () {
			const store = yield* openStore
			const exit = yield* Effect.exit(Effect.scoped(Layer.build(layer).pipe(Effect.provide(store))))
			return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : undefined
		})

	it.live("a missing key fails the layer, and so does a key that is not bytes", () =>
		Effect.gen(function* () {
			const missing = Causalog.Reaction.layer([quiet("Quiet")], {} as { key: Uint8Array }).pipe(
				Layer.provide(Causalog.Reaction.layerCursorMemory)
			)
			expect(yield* buildFails(missing)).toContain("missing")
			const text = Causalog.Reaction.layer([quiet("Quiet")], { key: "0".repeat(64) as unknown as Uint8Array }).pipe(
				Layer.provide(Causalog.Reaction.layerCursorMemory)
			)
			expect(yield* buildFails(text)).toContain("32")
		}).pipe(Effect.scoped)
	)

	it.live("two reactions with one name fail the layer: a name is its cursor's", () =>
		Effect.gen(function* () {
			const twice = Causalog.Reaction.layer([quiet("Quiet"), quiet("Quiet")], { key: KEY }).pipe(
				Layer.provide(Causalog.Reaction.layerCursorMemory)
			)
			expect(yield* buildFails(twice)).toContain("two reactions are named Quiet")
		}).pipe(Effect.scoped)
	)

	it.live("the status of a reaction no layer runs dies, naming it", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const opened = yield* open(
				Causalog.Reaction.layer([quiet("Quiet")], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory)),
				store
			)
			const exit = yield* Effect.exit(Causalog.Reaction.status(quiet("Elsewhere")).pipe(Effect.provide(opened.context)))
			expect(Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "").toContain("Elsewhere")
			yield* opened.close
		}).pipe(Effect.scoped)
	)

	it.live("a run acts as the system actor reaction/<name>, unless the context gives an actor", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const loan = yield* seedLoan.pipe(Effect.provide(store))
			const actors: Array<string> = []
			const who = (name: string) =>
				quiet(name, () =>
					Effect.map(Effect.service(Causalog.Actor.Host.Any), (actor) => {
						actors.push(`${name}: ${actor.kind} ${"name" in actor ? actor.name : ""}`)
					})
				)
			const cursor = Causalog.Reaction.layerCursorMemory
			const own = yield* open(Causalog.Reaction.layer([who("Own")], { key: KEY }).pipe(Layer.provide(cursor)), store)
			const given = yield* open(
				Causalog.Reaction.layer([who("Given")], { key: KEY }).pipe(
					Layer.provide(cursor),
					Layer.provide(Causalog.Actor.layer(Causalog.Actor.system("night-shift")))
				),
				store
			)
			yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
			yield* eventually(Effect.sync(() => actors.length), (n) => n === 2, { ...live, what: "both runs ran" })
			expect(actors.sort()).toEqual(["Given: SYSTEM night-shift", "Own: SYSTEM reaction/Own"])
			yield* own.close
			yield* given.close
		}).pipe(Effect.scoped)
	)

	it.live("a run that fails with an error that is neither a refusal nor the store's stops its reaction", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const loan = yield* seedLoan.pipe(Effect.provide(store))
			const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
			class TemplateMissing extends S.TaggedError<TemplateMissing>()("TemplateMissing", {}) {
				override get message() {
					return "no reminder template"
				}
			}
			const fails = quiet("Fails", () => Effect.fail(new TemplateMissing()))
			const opened = yield* open(
				Causalog.Reaction.layer([fails], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory)),
				store
			)
			const stopped: any = yield* eventually(Causalog.Reaction.status(fails).pipe(Effect.provide(opened.context)), (s: any) => s._tag === "Stopped", {
				...live,
				what: "the reaction stops",
			})
			expect(stopped).toMatchObject({ _tag: "Stopped", event: { id: overdue, tag: "LoanOverdue" }, message: "no reminder template" })
			yield* opened.close
		}).pipe(Effect.scoped)
	)

	it.live("a cursor that cannot be read starts the reaction over, and it handles the event", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const loan = yield* seedLoan.pipe(Effect.provide(store))
			const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
			const Cursor = Causalog.Reaction.Cursor
			let loads = 0
			const flaky = Layer.effect(
				Cursor,
				Effect.map(Effect.service(Cursor), (inner) => ({
					...inner,
					load: (name: string) =>
						++loads === 1 ? Effect.fail(new StorageUnreachable({ message: "the cursor's database restarts" })) : inner.load(name),
				}))
			).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
			const seen: Array<string> = []
			const opened = yield* open(
				Causalog.Reaction.layer([quiet("Quiet", (event) => Effect.sync(() => seen.push(event.id)))], { key: KEY }).pipe(
					Layer.provide(flaky)
				),
				store
			)
			yield* eventually(Effect.sync(() => seen.length), (n) => n === 1, { ...live, what: "the event is handled" })
			expect(seen).toEqual([overdue])
			expect(loads).toBe(2)
			yield* opened.close
		}).pipe(Effect.scoped)
	)

	it.live("a run that plans and runs its plan appends with the reaction's seed and time, once however often it is given the event", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const loan = yield* seedLoan.pipe(Effect.provide(store))
			const runs = yield* Queue.unbounded<string>()
			const plans = (name: string) =>
				quiet(name, (event) =>
					Effect.gen(function* () {
						yield* Queue.offer(runs, event.id)
						const input = { overdue: event.id, note: "Planned." }
						const plan = yield* Commands.plan(RecordReminder, input)
						return yield* Commands.runPlan(RecordReminder, input, plan)
					})
				)
			// Two layers with a cursor each: the event is given twice.
			const opened = [
				yield* open(Causalog.Reaction.layer([plans("PlanReminder")], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory)), store),
				yield* open(Causalog.Reaction.layer([plans("PlanReminder")], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory)), store),
			]
			const anHourAgo = DateTime.subtract(yield* DateTime.now, { hours: 1 })
			const overdue = yield* appendOverdue(loan, "2026-12-30", { occurredAt: anHourAgo }).pipe(Effect.provide(store))
			expect(yield* takeN(runs, 2)).toEqual([overdue, overdue])
			const reminders = yield* eventually(eventsOf("ReminderSent").pipe(Effect.provide(store)), (all) => all.length > 0, {
				...live,
				what: "a reminder is stored",
			})
			yield* Effect.sleep("50 millis")
			const all = yield* eventsOf("ReminderSent").pipe(Effect.provide(store))
			expect(all).toHaveLength(1)
			expect(DateTime.toEpochMillis(reminders[0].occurredAt)).toBe(DateTime.toEpochMillis(anHourAgo))
			const stored = yield* storedFormOf(reminders[0].id).pipe(Effect.provide(store))
			expect((stored.encodedPayload as { $nonce: string }).$nonce).toBe(
				nonceValue(deriveNonce(reactionSeed(KEY, overdue, "PlanReminder"), "ReminderSent", 0))
			)
			for (const layer of opened) yield* layer.close
		}).pipe(Effect.scoped)
	)

	it.live("runPlan is the run's one command: a command after it stops the reaction", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const loan = yield* seedLoan.pipe(Effect.provide(store))
			const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
			const both = quiet("PlanThenRun", (event) =>
				Effect.gen(function* () {
					const input = { overdue: event.id, note: "Planned." }
					yield* Commands.runPlan(RecordReminder, input, yield* Commands.plan(RecordReminder, input))
					return yield* Commands.run(SendReminderAtNine, { overdue: event.id, note: "And again." })
				})
			)
			const opened = yield* open(
				Causalog.Reaction.layer([both], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory)),
				store
			)
			const stopped: any = yield* eventually(Causalog.Reaction.status(both).pipe(Effect.provide(opened.context)), (s: any) => s._tag === "Stopped", {
				...live,
				what: "the reaction stops",
			})
			expect(stopped).toMatchObject({ event: { id: overdue, tag: "LoanOverdue" } })
			expect(stopped.message).toContain("one command")
			yield* opened.close
		}).pipe(Effect.scoped)
	)

	for (const [what, error] of [
		["a busy store", () => new StorageBusy({ message: "too many connections" })],
		["an append conflict", () => new AppendConflicted({ command: "RecordReminder", attempts: 1, reads: ["reminders"] })],
		["a transient database error", () => Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" })],
	] as const) {
		it.live(`a run that fails once with ${what} is retried, and never shows as stopped`, () =>
			Effect.gen(function* () {
				const store = yield* openStore
				const loan = yield* seedLoan.pipe(Effect.provide(store))
				const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
				let attempts = 0
				const flaky = quiet("Flaky", (event) =>
					++attempts === 1
						? Effect.fail(error())
						: Commands.run(RecordReminder, { overdue: event.id, note: "Please bring the book back." })
				)
				const opened = yield* open(
					Causalog.Reaction.layer([flaky], { key: KEY }).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory)),
					store
				)
				const statuses: Array<string> = []
				const reminders = yield* eventually(
					Effect.gen(function* () {
						statuses.push((yield* Causalog.Reaction.status(flaky).pipe(Effect.provide(opened.context)))._tag)
						return yield* eventsOf("ReminderSent").pipe(Effect.provide(store))
					}),
					(all) => all.length === 1,
					{ ...live, what: "the reminder is stored" }
				)
				expect(attempts).toBe(2)
				expect(statuses).not.toContain("Stopped")
				expect(reminders[0].backlinks.overdue).toBe(overdue)
				yield* opened.close
			}).pipe(Effect.scoped)
		)
	}

	it.live("a cursor save that dies stops the reaction at that event, with the save's message", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const loan = yield* seedLoan.pipe(Effect.provide(store))
			const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
			const Cursor = Causalog.Reaction.Cursor
			const broken = Layer.effect(
				Cursor,
				Effect.map(Effect.service(Cursor), (inner) => ({
					...inner,
					save: () => Effect.die(new Error("the cursor's disk is full")),
				}))
			).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
			const reaction = quiet("Quiet")
			const opened = yield* open(Causalog.Reaction.layer([reaction], { key: KEY }).pipe(Layer.provide(broken)), store)
			const stopped: any = yield* eventually(Causalog.Reaction.status(reaction).pipe(Effect.provide(opened.context)), (s: any) => s._tag === "Stopped", {
				...live,
				what: "the reaction stops",
			})
			expect(stopped).toMatchObject({ event: { id: overdue, tag: "LoanOverdue" }, message: "the cursor's disk is full" })
			yield* opened.close
		}).pipe(Effect.scoped)
	)

	it.live("a reaction whose turn dies stops with no event, and the others go on", () =>
		Effect.gen(function* () {
			const store = yield* openStore
			const loan = yield* seedLoan.pipe(Effect.provide(store))
			const Cursor = Causalog.Reaction.Cursor
			const refusing = Layer.effect(
				Cursor,
				Effect.map(Effect.service(Cursor), (inner) => ({
					...inner,
					hold: (name: string, body: Effect.Effect<any, any, any>, options: { readonly onStandby: Effect.Effect<void> }) =>
						name === "Refused" ? Effect.die(new Error("no turn for Refused")) : inner.hold(name, body, options),
				}))
			).pipe(Layer.provide(Causalog.Reaction.layerCursorMemory))
			const seen: Array<string> = []
			const refused = quiet("Refused")
			const other = quiet("Other", (event) => Effect.sync(() => seen.push(event.id)))
			const opened = yield* open(Causalog.Reaction.layer([refused, other], { key: KEY }).pipe(Layer.provide(refusing)), store)
			const stopped: any = yield* eventually(Causalog.Reaction.status(refused).pipe(Effect.provide(opened.context)), (s: any) => s._tag === "Stopped", {
				...live,
				what: "the reaction stops",
			})
			expect(stopped).toEqual({ _tag: "Stopped", message: "no turn for Refused" })
			const overdue = yield* appendOverdue(loan, "2026-12-30").pipe(Effect.provide(store))
			yield* eventually(Effect.sync(() => seen.length), (n) => n === 1, { ...live, what: "the other reaction handles the event" })
			expect(seen).toEqual([overdue])
			yield* opened.close
		}).pipe(Effect.scoped)
	)
})
