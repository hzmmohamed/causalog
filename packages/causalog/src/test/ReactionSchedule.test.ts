/**
 * #674 (RX02b): schedules, one event per period (`docs/architecture/queries.md` §8, DR-33). `Reaction.schedule`
 * appends a time-bucket event for each period: a tag whose natural key is its `bucket` (`oneFactPer: ["bucket"]`,
 * `docs/spec/event-id.md` §5), stamped with the bucket's own start as its `occurredAt`. So two replicas that record
 * one bucket draft one id, and the store holds one event. After a stop, a schedule records the periods it missed.
 *
 * The fixture is the library: the library opens each day (`DayStarted`) and each week (`WeekStarted`). Time is the
 * TestClock's; a second replica's clock runs 400 ms ahead of it.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, Clock, Context, Cron, DateTime, Effect, Exit, Layer, Schema as S, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import * as Causalog from "../index.js"
import { Memory } from "../memory.js"
import * as Model from "../Model.js"
import * as Registry from "../Registry.js"
import { libraryDomains } from "./libraryFixture.js"

const registry = Registry.define({
	...libraryDomains,
	Opening: {
		/** The library's day: one event per day, whoever records it. */
		DayStarted: { payload: { bucket: S.String }, oneFactPer: ["bucket"] },
		/** The library's week, from Monday 09:00 in Cairo. */
		WeekStarted: { payload: { bucket: S.String }, oneFactPer: ["bucket"] },
		/** An occurrence: two recordings of one bucket would be two events. */
		NoticePosted: { payload: { bucket: S.String }, oneFactPer: "occurrence" },
		/** Keyed by another field than its bucket. */
		DeskOpened: { payload: { bucket: S.String, desk: S.String }, oneFactPer: ["desk"] },
		/** No bucket field. */
		HourStarted: { payload: { hour: S.String }, oneFactPer: ["hour"] },
		/** A required backlink, which a schedule has nothing to fill with. */
		LoanDayStarted: { payload: { bucket: S.String }, backlinks: { loan: "BookLoaned" }, oneFactPer: ["bucket"] },
	},
})

const { Filter } = Model.kit(registry)
const { Reaction } = Causalog

type Ctx = Context.Context<any>

/** A new, empty memory store, built in the test's scope. */
const openStore: Effect.Effect<Ctx, never, Scope.Scope> = Layer.build(Memory.layer(registry))

/** Opens `layer` over `context` in a scope of its own, on `clock` when given: `close` closes it. */
const open = <ROut, E, RIn>(layer: Layer.Layer<ROut, E, RIn>, context: Ctx, clock?: Clock.Clock) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const built: Ctx = yield* Layer.buildWithScope(layer as Layer.Layer<any, any, any>, scope).pipe(
			Effect.provide(context),
			clock === undefined ? (effect) => effect : Effect.provideService(Clock.Clock, clock)
		)
		return { context: Context.merge(context, built), close: Scope.close(scope, Exit.void) }
	})

/** `base`, `ms` milliseconds ahead: it reads later and sleeps on `base`. */
const ahead = (base: Clock.Clock, ms: number): Clock.Clock => ({
	currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + ms,
	currentTimeMillis: Effect.map(base.currentTimeMillis, (now) => now + ms),
	currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe() + BigInt(ms) * 1_000_000n,
	currentTimeNanos: Effect.map(base.currentTimeNanos, (now) => now + BigInt(ms) * 1_000_000n),
	monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
	monotonicTimeNanos: base.monotonicTimeNanos,
	sleep: (duration) => base.sleep(duration),
})

/** A bucket as a schedule writes it: the period's start as an ISO instant in UTC. */
const bucketOf = (iso: string): string => new Date(iso).toISOString()

/** The stored events of `tag`, in the store's order: each one's bucket, and its `occurredAt` as an ISO instant. */
const bucketsOf = (tag: "DayStarted" | "WeekStarted") =>
	Effect.flatMap(EventStore, (store) => Stream.runCollect(store.query(Filter.tag(tag)))).pipe(
		Effect.map((events) =>
			Array.from(events as Iterable<any>).map((event) => ({
				bucket: event.payload.bucket as string,
				occurredAt: DateTime.formatIso(event.occurredAt),
			}))
		)
	)

/** Lets the schedules' fibers run: a few turns of the scheduler, with no time passing. */
const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true })

/** Moves the TestClock on by `hours`, an hour at a time, letting the fibers run after each. */
const advanceHours = (hours: number) =>
	Effect.forEach(Array.from({ length: hours }), () => Effect.andThen(TestClock.adjust("1 hour"), settle), {
		discard: true,
	})

/** The weekday, hour and minute of `iso` on the clocks of Cairo. */
const cairo = (iso: string): string =>
	new Intl.DateTimeFormat("en-GB", {
		timeZone: "Africa/Cairo",
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(new Date(iso))

/** Appends the bucket of `iso`'s day for `DayStarted`, as a schedule would have: its time is the bucket's start. */
const appendDay = (iso: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.make(registry).add("day", {
				tag: "DayStarted",
				payload: { bucket: bucketOf(iso) },
				backlinks: {},
				occurredAt: DateTime.makeUnsafe(iso),
			})
		)
	)

describe("#674: schedules, one event per period", () => {
	it.effect("#674: two replicas' schedules record one event per period", () =>
		Effect.gen(function* () {
			// Daily: two layers on one store, one's clock 400 ms ahead of the other's.
			yield* TestClock.setTime(Date.parse("2027-01-01T12:00:00Z"))
			const store = yield* openStore
			const clock = yield* Clock.Clock
			const replicas = []
			for (const replicaClock of [undefined, ahead(clock, 400)]) {
				const daily = Reaction.schedule("DayStarted", { events: registry, every: "1 day" })
				replicas.push(yield* open(Reaction.layerSchedules([daily]), store, replicaClock))
			}
			yield* settle
			const start = yield* bucketsOf("DayStarted").pipe(Effect.provide(store))

			// Three day boundaries: three events more, one per day, whichever replica records it first.
			yield* advanceHours(3 * 24)
			const days = yield* bucketsOf("DayStarted").pipe(Effect.provide(store))
			expect(days.length - start.length).toBe(3)
			expect(days.slice(start.length).map((day) => day.bucket)).toEqual([
				bucketOf("2027-01-02T00:00:00Z"),
				bucketOf("2027-01-03T00:00:00Z"),
				bucketOf("2027-01-04T00:00:00Z"),
			])
			// Each bucket is its period's start as an ISO instant in UTC, and the event's time is that start.
			for (const day of days) {
				expect(day.bucket).toBe(bucketOf(`${day.bucket.slice(0, 10)}T00:00:00Z`))
				expect(day.occurredAt).toBe(day.bucket)
			}
			expect(new Set(days.map((day) => day.bucket)).size).toBe(days.length)
			for (const replica of replicas) yield* replica.close

			// Weekly, by a cron of Mondays at 09:00 in Cairo, over two weeks: two events, each at that local time.
			yield* TestClock.setTime(Date.parse("2027-01-04T10:00:00Z")) // a Monday, noon in Cairo
			const weekStore = yield* openStore
			const mondays = Cron.parseUnsafe("0 9 * * 1", "Africa/Cairo")
			const weekReplicas = []
			for (const replicaClock of [undefined, ahead(clock, 400)]) {
				const weekly = Reaction.schedule("WeekStarted", { events: registry, every: mondays })
				weekReplicas.push(yield* open(Reaction.layerSchedules([weekly]), weekStore, replicaClock))
			}
			yield* settle
			const weekStart = yield* bucketsOf("WeekStarted").pipe(Effect.provide(weekStore))
			yield* advanceHours(14 * 24)
			const weeks = yield* bucketsOf("WeekStarted").pipe(Effect.provide(weekStore))
			expect(weeks.slice(weekStart.length).map((week) => week.bucket)).toEqual([
				bucketOf("2027-01-11T07:00:00Z"),
				bucketOf("2027-01-18T07:00:00Z"),
			])
			for (const week of weeks) {
				expect(cairo(week.bucket)).toBe("Mon 09:00")
				expect(week.occurredAt).toBe(week.bucket)
			}
			for (const replica of weekReplicas) yield* replica.close
		})
	)

	it.effect("#674: after a stop, a schedule records the periods it missed", () =>
		Effect.gen(function* () {
			const recorded = (missed: "latest" | undefined, holdsFirst: boolean) =>
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse("2027-01-04T12:00:00Z"))
					const store = yield* openStore
					if (holdsFirst) yield* appendDay("2027-01-01T00:00:00Z").pipe(Effect.provide(store))
					const options = missed === undefined ? {} : { missed }
						const daily = Reaction.schedule("DayStarted", { events: registry, every: "1 day", ...options })
						const opened = yield* open(Reaction.layerSchedules([daily]), store)
					yield* settle
					// An hour on, short of the next day: nothing more is due.
					yield* advanceHours(1)
					const days = yield* bucketsOf("DayStarted").pipe(Effect.provide(store))
					yield* opened.close
					return days.map((day) => day.bucket)
				})

			// The store holds the 1st; the layer opens on the 4th at noon: the 2nd, the 3rd and the 4th, oldest first.
			expect(yield* recorded(undefined, true)).toEqual([
				bucketOf("2027-01-01T00:00:00Z"),
				bucketOf("2027-01-02T00:00:00Z"),
				bucketOf("2027-01-03T00:00:00Z"),
				bucketOf("2027-01-04T00:00:00Z"),
			])
			// With missed "latest", only the 4th's.
			expect(yield* recorded("latest", true)).toEqual([bucketOf("2027-01-01T00:00:00Z"), bucketOf("2027-01-04T00:00:00Z")])
			// On a store with no bucket yet, only the current period's, in both.
			expect(yield* recorded(undefined, false)).toEqual([bucketOf("2027-01-04T00:00:00Z")])
			expect(yield* recorded("latest", false)).toEqual([bucketOf("2027-01-04T00:00:00Z")])
		})
	)

	it("#674: a schedule refuses a tag that would not be one event per period", () => {
		const refusal = (make: () => unknown): string => {
			try {
				make()
			} catch (error) {
				return error instanceof Error ? error.message : String(error)
			}
			throw new Error("Reaction.schedule did not throw")
		}
		// Each refusal names the tag and what to declare.
		const occurrence = refusal(() => Reaction.schedule("NoticePosted", { events: registry, every: "1 day" }))
		expect(occurrence).toContain("NoticePosted")
		expect(occurrence).toContain('oneFactPer: ["bucket"]')

		const otherKey = refusal(() => Reaction.schedule("DeskOpened", { events: registry, every: "1 day" }))
		expect(otherKey).toContain("DeskOpened")
		expect(otherKey).toContain('oneFactPer: ["bucket"]')

		const noBucket = refusal(() => Reaction.schedule("HourStarted", { events: registry, every: "1 day" }))
		expect(noBucket).toContain("HourStarted")
		expect(noBucket).toContain("bucket")

		const backlink = refusal(() => Reaction.schedule("LoanDayStarted", { events: registry, every: "1 day" }))
		expect(backlink).toContain("LoanDayStarted")
		expect(backlink).toContain("backlink")

		const unknown = refusal(() => Reaction.schedule("MonthStarted" as never, { events: registry, every: "1 day" }))
		expect(unknown).toContain("MonthStarted")

		// An every of zero throws too.
		expect(() => Reaction.schedule("DayStarted", { events: registry, every: "0 millis" })).toThrow()
		expect(() => Reaction.schedule("DayStarted", { events: registry, every: "1 day" })).not.toThrow()
	})
})

describe("schedules: the paths beside the criteria", () => {
	const extra = Registry.define({
		Opening: {
			/** The rota a shift may follow. */
			RotaPublished: { payload: { name: S.String }, oneFactPer: ["name"] },
			/** A bucket and an optional backlink, which a schedule leaves out. */
			ShiftStarted: { payload: { bucket: S.String }, backlinks: { rota: Registry.optional("RotaPublished") }, oneFactPer: ["bucket"] },
			/** A bucket that is not a string. */
			TickCounted: { payload: { bucket: S.Number }, oneFactPer: ["bucket"] },
			/** A field beside the bucket, which a schedule has nothing to fill with. */
			RotaStarted: { payload: { bucket: S.String, note: S.String }, oneFactPer: ["bucket"] },
		},
	})
	const extraFilter = Model.kit(extra).Filter

	it("refuses a bucket that is not a string, a field beside the bucket, an unknown missed and a cron with no zone; allows an optional backlink", () => {
		expect(() => Reaction.schedule("TickCounted", { events: extra, every: "1 hour" })).toThrow(/TickCounted.*not a string/)
		expect(() => Reaction.schedule("RotaStarted", { events: extra, every: "1 hour" })).toThrow(/RotaStarted.*beside its bucket \(note\)/)
		expect(() => Reaction.schedule("ShiftStarted", { events: extra, every: "1 hour", missed: "some" as never })).toThrow(/missed/)
		expect(() => Reaction.schedule("ShiftStarted", { events: extra, every: "-1 hour" })).toThrow(/at least 1 millisecond/)
		// A cron with no zone is read in each host's own, so replicas in two zones would record two periods.
		expect(() => Reaction.schedule("ShiftStarted", { events: extra, every: Cron.parseUnsafe("0 9 * * 1") })).toThrow(
			/ShiftStarted.*no time zone.*UTC/
		)
		expect(() => Reaction.schedule("ShiftStarted", { events: extra, every: Cron.parseUnsafe("0 9 * * 1", "UTC") })).not.toThrow()
		expect(Reaction.schedule("ShiftStarted", { events: extra, every: "1 hour", missed: "all" }).missed).toBe("all")
	})

	it.effect("refuses two schedules of one tag in one layer", () =>
		Effect.gen(function* () {
			const store = yield* Layer.build(Memory.layer(extra))
			const hourly = Reaction.schedule("ShiftStarted", { events: extra, every: "1 hour" })
			const exit = yield* Effect.exit(open(Reaction.layerSchedules([hourly, hourly]), store))
			expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain("two schedules record ShiftStarted")
		})
	)

	it.effect("a schedule that wakes late records the periods it slept through, oldest first", () =>
		Effect.gen(function* () {
			const hours = (missed: "all" | "latest") =>
				Effect.gen(function* () {
					yield* TestClock.setTime(Date.parse("2027-01-01T00:30:00Z"))
					const store = yield* Layer.build(Memory.layer(extra))
					const hourly = Reaction.schedule("ShiftStarted", { events: extra, every: "1 hour", missed })
					// A host that is suspended: its clock reads `jump` later than the time its sleeps are counted in.
					const base = yield* Clock.Clock
					let jump = 0
					const suspended: Clock.Clock = {
						...ahead(base, 0),
						currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + jump,
						currentTimeMillis: Effect.map(base.currentTimeMillis, (now) => now + jump),
					}
					const opened = yield* open(Reaction.layerSchedules([hourly]), store, suspended)
					yield* settle
					// It sleeps until 01:00 and wakes at 04:00, past three starts.
					jump = 3 * 3_600_000
					yield* TestClock.adjust("30 minutes")
					yield* settle
					const shifts = yield* Effect.flatMap(EventStore, (s) => Stream.runCollect(s.query(extraFilter.tag("ShiftStarted")))).pipe(
						Effect.provide(store)
					)
					yield* opened.close
					return Array.from(shifts as Iterable<any>).map((event) => event.payload.bucket as string)
				})
			expect(yield* hours("all")).toEqual([
				bucketOf("2027-01-01T00:00:00Z"),
				bucketOf("2027-01-01T01:00:00Z"),
				bucketOf("2027-01-01T02:00:00Z"),
				bucketOf("2027-01-01T03:00:00Z"),
				bucketOf("2027-01-01T04:00:00Z"),
			])
			expect(yield* hours("latest")).toEqual([bucketOf("2027-01-01T00:00:00Z"), bucketOf("2027-01-01T04:00:00Z")])
		})
	)

	it.effect("a cron schedule opened on its instant records that period", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(Date.parse("2027-01-04T07:00:00Z")) // Monday, 09:00 in Cairo
			const store = yield* openStore
			const weekly = Reaction.schedule("WeekStarted", { events: registry, every: Cron.parseUnsafe("0 9 * * 1", "Africa/Cairo") })
			const opened = yield* open(Reaction.layerSchedules([weekly]), store)
			yield* settle
			const weeks = yield* bucketsOf("WeekStarted").pipe(Effect.provide(store))
			yield* opened.close
			expect(weeks.map((week) => week.bucket)).toEqual([bucketOf("2027-01-04T07:00:00Z")])
		})
	)
})
