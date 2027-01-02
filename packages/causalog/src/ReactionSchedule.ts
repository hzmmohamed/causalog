/**
 * Schedules: one time-bucket event per period (`docs/architecture/queries.md` §8, DR-33), re-exported as
 * `Reaction.schedule` and `Reaction.layerSchedules`.
 *
 * A schedule's tag is one fact per bucket (`oneFactPer: ["bucket"]`, `docs/spec/event-id.md` §5), and each event is
 * stamped with its bucket's start as its `occurredAt`. So every replica that records a period drafts the same id,
 * and the store holds one event per period, whichever replica appends it first.
 */
import { Cause, Clock, Cron, DateTime, Duration, Effect, Layer, Option, Predicate, Schedule, Schema as S, Stream } from "effect"

import { DraftEventChain } from "./DraftEventChain.js"
import { isOptionalBacklink, isRequiredFromNow } from "./EventRegistry.js"
import { EventStore } from "./EventStore.js"
import * as Filter from "./Filter.js"
import { isTransientError } from "./TransientError.js"

import type { AnyRegistry } from "./EventRegistry.js"

/**
 * A schedule, made by {@link schedule} and run by {@link layerSchedules}: the tag it records, its registry, its
 * period, and what it does with the periods it missed.
 *
 * @since 0.1.0
 * @public
 */
export interface Scheduled<out Tag extends string = string> {
	readonly _tag: "Scheduled"
	/** The tag of its events: one fact per bucket, with the payload `{ bucket: S.String }`. */
	readonly tag: Tag
	/** The registry the tag is declared in. */
	readonly events: AnyRegistry
	/** Its period: a fixed length, counted from 1970-01-01T00:00:00Z, or the instants a cron matches. */
	readonly every: Duration.Duration | Cron.Cron
	/** The periods it records after a stop: `"all"`, each one oldest first, or `"latest"`, the current one only. */
	readonly missed: "all" | "latest"
}

/** What a schedule's tag declares, said by every refusal. */
const DECLARE = 'a schedule\'s tag has the payload { bucket: S.String }, no required backlink, and oneFactPer: ["bucket"]'

/** Why `tag` of `registry` cannot be a schedule's, or undefined when it can. */
const refusalOf = (registry: AnyRegistry, tag: string): string | undefined => {
	const definition = registry.events[tag]
	if (definition === undefined) return `the registry has no tag "${tag}"`
	const fields: Readonly<Record<string, unknown>> = (definition.payload as { readonly fields?: Record<string, unknown> }).fields ?? {}
	const bucket = fields["bucket"]
	if (bucket === undefined) return `"${tag}" has no bucket field`
	if (!S.is(bucket as S.Top)(new Date(0).toISOString())) return `"${tag}"'s bucket field is not a string`
	const others = Object.keys(fields).filter((name) => name !== "bucket")
	if (others.length > 0) return `"${tag}" has payload fields beside its bucket (${others.join(", ")}), which a schedule has nothing to fill with`
	const required = Object.entries(definition.backlinks as Record<string, unknown>).filter(
		([, link]) => !isOptionalBacklink(link) || isRequiredFromNow(link)
	)
	if (required.length > 0)
		return `"${tag}" has a required backlink (${required.map(([key]) => key).join(", ")}), which a schedule has nothing to fill with`
	const identity = definition.identity
	const keyed = typeof identity === "object" && identity.key.length === 1 && identity.key[0] === "bucket"
	if (!keyed)
		return `"${tag}" is one fact per ${typeof identity === "object" ? JSON.stringify(identity.key) : `"${identity}"`}, so two replicas recording one period would make two events`
	return undefined
}

/**
 * Makes the schedule of `tag`: one event per period, its payload `{ bucket }`, the period's start as an ISO instant in
 * UTC, and its `occurredAt` that start. `every` is a duration, whose periods are counted from
 * 1970-01-01T00:00:00Z (so `"1 day"` starts at midnight UTC), or a `Cron` with a time zone. Run it with
 * {@link layerSchedules}, on every replica: they record each period once between them.
 *
 * The tag declares the payload `{ bucket: S.String }`, no required backlink and `oneFactPer: ["bucket"]`; another
 * tag, a tag the registry does not have, an `every` that is not a positive duration or a cron, or a cron with no time zone (each host would read it in
 * its own) throws here.
 *
 * After a stop, the periods since the latest bucket the store holds are recorded, oldest first; with
 * `missed: "latest"`, only the current one (for a frequent schedule, where a day's stop is 1,440 minutes). A store
 * with no bucket of the tag yet gets the current period's.
 *
 * **Example** (The library's day, and its week from Monday 09:00 in Cairo)
 *
 * ```ts
 * import { Cron, Schema as S } from "effect"
 * import { Reaction, Registry } from "causalog"
 *
 * export const opening = Registry.define({
 *   Opening: {
 *     DayStarted: { payload: { bucket: S.String }, oneFactPer: ["bucket"] },
 *     WeekStarted: { payload: { bucket: S.String }, oneFactPer: ["bucket"] },
 *   },
 * })
 *
 * export const daily = Reaction.schedule("DayStarted", { events: opening, every: "1 day" })
 * export const weekly = Reaction.schedule("WeekStarted", {
 *   events: opening,
 *   every: Cron.parseUnsafe("0 9 * * 1", "Africa/Cairo"),
 *   missed: "latest",
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const schedule = <Reg extends AnyRegistry, const Tag extends keyof Reg["events"] & string>(
	tag: Tag,
	options: {
		readonly events: Reg
		readonly every: Duration.Input | Cron.Cron
		readonly missed?: "all" | "latest"
	}
): Scheduled<Tag> => {
	const refusal = refusalOf(options.events, tag)
	if (refusal !== undefined) throw new Error(`Reaction.schedule: ${refusal}; ${DECLARE}`)
	const every = options.every
	let period: Duration.Duration | Cron.Cron
	if (Cron.isCron(every)) {
		// A cron with no zone is read in each host's own: replicas in two zones would record two periods.
		if (Option.isNone(every.tz))
			throw new Error(
				`Reaction.schedule: the schedule of "${tag}" has a Cron with no time zone, which each host would read in its own; give the Cron a time zone, UTC for instance (Cron.parseUnsafe("0 9 * * 1", "UTC"))`
			)
		period = every
	} else {
		const duration = Duration.fromInput(every as Duration.Input)
		if (Option.isNone(duration) || !Duration.isFinite(duration.value) || Duration.toMillis(duration.value) < 1)
			throw new Error(
				`Reaction.schedule: the schedule of "${tag}" has every ${JSON.stringify(String(every))}; every is a duration of at least 1 millisecond, or a Cron`
			)
		period = duration.value
	}
	const missed = options.missed ?? "all"
	if (missed !== "all" && missed !== "latest")
		throw new Error(`Reaction.schedule: the schedule of "${tag}" has missed ${JSON.stringify(missed)}; missed is "all" or "latest"`)
	return { _tag: "Scheduled", tag, events: options.events, every: period, missed }
}

/** A period's bounds, in epoch milliseconds: the start of the period holding `now`, and the start after `start`. */
interface Periods {
	readonly startOf: (now: number) => number
	readonly after: (start: number) => number
}

const periodsOf = (every: Duration.Duration | Cron.Cron): Periods => {
	if (Cron.isCron(every))
		return {
			// `prev` is strictly before its instant: a millisecond on, it is the match at or before `now`.
			startOf: (now) => Cron.prev(every, now + 1).getTime(),
			after: (start) => Cron.next(every, start).getTime(),
		}
	const length = Duration.toMillis(every)
	return { startOf: (now) => Math.floor(now / length) * length, after: (start) => start + length }
}

/** What a schedule retries, with a growing delay: a store that cannot be reached or is busy, a conflict. */
const isTransient = (error: unknown): boolean =>
	Predicate.isTagged(error, "StorageUnreachable") ||
	Predicate.isTagged(error, "StorageBusy") ||
	Predicate.isTagged(error, "AppendConflicted") ||
	isTransientError(error)

/** 100 ms, doubling, at most 30 s. */
const backoff = Schedule.exponential("100 millis").pipe(
	Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(30))))
)

/** A cause's message, for a log. */
const messageOf = (cause: Cause.Cause<unknown>): string => {
	const error = Cause.squash(cause)
	return Predicate.hasProperty(error, "message") && typeof error.message === "string" && error.message !== ""
		? error.message
		: String(error)
}

/** One schedule, for as long as its fiber lives: it records each period, and sleeps until the next one starts. */
const runSchedule = (scheduled: Scheduled, store: EventStore["Service"], clock: Clock.Clock) => {
	const { tag, events: registry, missed } = scheduled
	const periods = periodsOf(scheduled.every)

	/** Appends the bucket starting at `start`; a bucket the store already holds is skipped by its id. */
	const record = (start: number) =>
		store
			.append(
				DraftEventChain.make(registry).add("bucket", {
					tag,
					payload: { bucket: new Date(start).toISOString() },
					backlinks: {},
					occurredAt: DateTime.makeUnsafe(start),
				} as never) as never
			)
			.pipe(Effect.retry({ while: isTransient, schedule: backoff }))

	/** The start of the latest bucket of the tag the store holds, if any. */
	const latestHeld = Stream.runFold(
		store.query(Filter.tag(registry, tag as never)),
		() => undefined as number | undefined,
		(latest, event: { readonly payload: unknown }) => {
			const start = Date.parse((event.payload as { readonly bucket: string }).bucket)
			return Number.isNaN(start) || (latest !== undefined && latest >= start) ? latest : start
		}
	)

	/** The periods to record, oldest first, when `last` is the latest recorded and `current` holds now. */
	const due = (last: number | undefined, current: number): ReadonlyArray<number> => {
		if (last === undefined) return [current]
		if (last >= current) return []
		if (missed === "latest") return [current]
		const starts: Array<number> = []
		for (let start = periods.after(last); start <= current; start = periods.after(start)) starts.push(start)
		return starts
	}

	const body = Effect.gen(function* () {
		let last = yield* latestHeld
		while (true) {
			const current = periods.startOf(yield* clock.currentTimeMillis)
			for (const start of due(last, current)) {
				yield* record(start)
				last = start
			}
			const next = periods.after(current)
			yield* clock.sleep(Duration.millis(Math.max(0, next - (yield* clock.currentTimeMillis))))
		}
	})

	return body.pipe(
		Effect.tapCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.void
				: Effect.logWarning(`Reaction.schedule ${tag}: ${messageOf(cause)}; it starts again from the store's latest bucket`)
		),
		Effect.retry({ schedule: backoff }),
		Effect.annotateLogs("schedule", tag)
	)
}

/**
 * Runs `schedules` for as long as the layer is open, each on its own fiber, on the context's `Clock`. Each reads the
 * latest bucket of its tag from the store, records the periods due since (see {@link schedule}), and then each period
 * as it starts. An append that fails is retried, with a growing delay, from the store's latest bucket, so no period
 * is missed. Two schedules of one tag in one layer are refused, as the layer is built.
 *
 * Run the same schedules on every replica: each tries every period, and the store keeps one event per period. A
 * reaction on the tag (`Reaction.make`) then runs once per period.
 *
 * **Example** (Opening the library each day)
 *
 * ```ts
 * import { Layer, Schema as S } from "effect"
 * import { Reaction, Registry } from "causalog"
 * import { Memory } from "causalog/memory"
 *
 * const opening = Registry.define({
 *   Opening: { DayStarted: { payload: { bucket: S.String }, oneFactPer: ["bucket"] } },
 * })
 *
 * const daily = Reaction.schedule("DayStarted", { events: opening, every: "1 day" })
 *
 * export const schedules = Reaction.layerSchedules([daily]).pipe(Layer.provideMerge(Memory.layer(opening)))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerSchedules = (schedules: ReadonlyArray<Scheduled>): Layer.Layer<never, never, EventStore> =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const tags = schedules.map((scheduled) => scheduled.tag)
			const twice = tags.find((tag, i) => tags.indexOf(tag) !== i)
			if (twice !== undefined) {
				return yield* Effect.die(
					new Error(`Reaction.layerSchedules: two schedules record ${twice}; a tag has one schedule, one event per period`)
				)
			}
			const store = yield* EventStore
			const clock = yield* Clock.Clock
			for (const scheduled of schedules) yield* Effect.forkScoped(runSchedule(scheduled, store, clock))
		})
	)
