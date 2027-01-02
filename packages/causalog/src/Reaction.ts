/**
 * Reactions: "when X happens, do Y" (`docs/architecture/queries.md` §8, DR-33).
 *
 * A reaction is a name, a filter (`on`) and a `run` that is given each matching event as the store holds it. It runs
 * over `subscribe`, with a cursor saved after each event, so a process that restarts goes on where it stopped.
 *
 * Its events are appended exactly once. A command its run starts takes its seed from the event that set it off and
 * the reaction's name, `HMAC-SHA256(key, eventId ‖ name)` (`docs/spec/event-id.md` §4.1), and an event its handler
 * leaves undated takes the trigger's `occurredAt`. So a second delivery, a retry or a second replica drafts the same
 * events, with the same ids, and the store holds them once. A run starts at most one command per event: one command
 * can emit a chain of several events, all or nothing. What the run does outside the store (an email, an HTTP call)
 * is at least once.
 *
 * A new reaction starts with the next event; `from: "beginning"` gives it the events already held. A command's
 * refusal is an answer: it is logged and the reaction goes on. A run that fails otherwise stops its reaction at that
 * event ({@link status} names it), and the next start tries that event again. A store that cannot be reached is
 * retried, with a growing delay.
 *
 * @module
 *
 * @since 0.1.0
 * @public
 */
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { Cause, Context, Duration, Effect, Exit, Layer, Option, Predicate, Ref, Schedule, Stream } from "effect"

import * as Actor from "./Actor.js"
import { ReactionRun, type ReactionRunShape } from "./CommandBuilder.js"
import { EventStore } from "./EventStore.js"
import { isRefusal } from "./Requirement.js"
import { isTransientError } from "./TransientError.js"

import type { StoredEvent } from "./Event.js"
import type { FilterExpr, RegistryOfFilter, TagsOfFilter } from "./LineageEventFilter.js"
import type { Position, SubscribeFrom } from "./Position.js"

export { layerSchedules, schedule, type Scheduled } from "./ReactionSchedule.js"

/**
 * A reaction, made by {@link make} and run by {@link layer}: its name, its filter, where a first start begins, and
 * its run. `E` and `R` are its run's failures and services.
 *
 * @since 0.1.0
 * @public
 */
export interface Reaction<out E = unknown, out R = never> {
	readonly _tag: "Reaction"
	/** The reaction's name: its cursor's, and part of its seed. Renaming a reaction makes it a new one. */
	readonly name: string
	/** The events it is given. */
	readonly on: FilterExpr<any>
	/** Where its first start begins: `"next"`, the next event stored (the default), or `"beginning"`. */
	readonly from: "next" | "beginning"
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the event's type is the filter's, kept by `make`
	readonly run: (event: any) => Effect.Effect<unknown, E, R>
}

/**
 * The events of the filter `F`, as a reaction's `run` is given them.
 *
 * @since 0.1.0
 * @public
 */
export type EventOf<F> = StoredEvent<RegistryOfFilter<F>, TagsOfFilter<F>>

/**
 * Makes the reaction `name`: `run` is given each event `on` matches, in the store's order. A reaction with no
 * cursor yet starts with the next event stored, unless `from` is `"beginning"`.
 *
 * Give the events its command emits a backlink to the trigger (`event.id`): the registry declares it, and it is what
 * a reader follows from the reminder to the loan. A reaction whose run emits the events it reacts to sets itself
 * off again, event after event: nothing stops it.
 *
 * Work forked from a run is still the run: a fiber it starts (`Effect.forkDaemon`, a queue's worker) keeps the
 * trigger's seed and time, and a command it runs counts as the run's one command. `Commands.plan` in a run drafts
 * with that seed and time; `Commands.runPlan` appends with them and is the run's command.
 *
 * **Example** (Noting each loan as it is made)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Reaction } from "causalog"
 * import { Filter } from "./library.js"
 *
 * export const NoteLoan = Reaction.make("NoteLoan", {
 *   on: Filter.tag("BookLoaned"),
 *   run: (loan) => Effect.logInfo(`lent on ${loan.payload.day}`, loan.backlinks.book),
 * })
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const make = <const F extends FilterExpr<any>, E = never, R = never>(
	name: string,
	options: {
		readonly on: F
		readonly from?: "next" | "beginning"
		readonly run: (event: EventOf<F>) => Effect.Effect<unknown, E, R>
	}
): Reaction<E, R> => ({
	_tag: "Reaction",
	name,
	on: options.on,
	from: options.from ?? "next",
	run: options.run,
})

/**
 * Where a reaction is in its events: `Standby` while it waits for its turn (another replica runs it), `Running`, or
 * `Stopped` at the event its run could not handle, with the error's message. A stopped reaction tries that event
 * again when it starts again.
 *
 * @since 0.1.0
 * @public
 */
export type Status =
	| { readonly _tag: "Standby" }
	| { readonly _tag: "Running" }
	| {
			readonly _tag: "Stopped"
			/** The event it stopped at; absent when it stopped between events (its subscription failed for good). */
			readonly event?: { readonly id: string; readonly tag: string }
			readonly message: string
	  }

/**
 * A reaction's cursor: where each reaction is in the store, by its name. `hold` runs a reaction while this process
 * has its turn (over Postgres, a lease: one replica runs it, the others stand by and run `onStandby`); `load` answers
 * the position saved last, if any; `save` saves the position after an event handled. The memory cursor
 * ({@link layerCursorMemory}) lives as long as its process; `@causalog/projection-postgres`'s `ReactionCursor.layer`
 * keeps it in the database.
 *
 * **Example** (A cursor that logs each save)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Reaction } from "causalog"
 *
 * export const loggedCursor = Layer.effect(
 *   Reaction.Cursor,
 *   Effect.map(Reaction.Cursor, (inner) => ({
 *     ...inner,
 *     save: (reaction, position) => Effect.andThen(Effect.logDebug(`${reaction} at ${position}`), inner.save(reaction, position)),
 *   }))
 * ).pipe(Layer.provide(Reaction.layerCursorMemory))
 * ```
 *
 * @since 0.1.0
 * @public
 */
export class Cursor extends Context.Service<
	Cursor,
	{
		readonly hold: <A, E, R>(
			reaction: string,
			body: Effect.Effect<A, E, R>,
			options: { readonly onStandby: Effect.Effect<void> }
		) => Effect.Effect<A, unknown, R>
		readonly load: (reaction: string) => Effect.Effect<Option.Option<Position>, unknown>
		readonly save: (reaction: string, position: Position) => Effect.Effect<void, unknown>
	}
>()("causalog/Reaction/Cursor") {}

/**
 * A cursor in memory, for tests and a single process: it lives as long as the layer that built it, and every
 * `Reaction.layer` it is given to runs its reactions (there is no lease).
 *
 * **Example** (Running reactions over the memory store)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Reaction } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Filter, library } from "./library.js"
 *
 * const NoteLoan = Reaction.make("NoteLoan", { on: Filter.tag("BookLoaned"), run: () => Effect.logInfo("a loan") })
 *
 * export const reactions = Reaction.layer([NoteLoan], { key: crypto.getRandomValues(new Uint8Array(32)) }).pipe(
 *   Layer.provide(Reaction.layerCursorMemory),
 *   Layer.provideMerge(Memory.layer(library))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layerCursorMemory: Layer.Layer<Cursor> = Layer.sync(Cursor, () => {
	const saved = new Map<string, Position>()
	return {
		hold: (_reaction, body) => body,
		load: (reaction) => Effect.sync(() => Option.fromNullishOr(saved.get(reaction))),
		save: (reaction, position) =>
			Effect.sync(() => {
				saved.set(reaction, position)
			}),
	}
})

/**
 * The reactions a {@link layer} runs: each one's {@link Status}. {@link status} reads it.
 *
 * @since 0.1.0
 * @public
 */
export class Reactions extends Context.Service<
	Reactions,
	{ readonly status: (reaction: string) => Effect.Effect<Status | undefined> }
>()("causalog/Reaction/Reactions") {}

/**
 * Where `reaction` is, as the {@link layer} running it sees it. Dies when no layer in the context runs it.
 *
 * **Example** (Reading a reaction's status)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Reaction } from "causalog"
 * import { Filter } from "./library.js"
 *
 * const NoteLoan = Reaction.make("NoteLoan", { on: Filter.tag("BookLoaned"), run: () => Effect.void })
 *
 * export const stopped = Effect.map(Reaction.status(NoteLoan), (status) =>
 *   status._tag === "Stopped" ? `${status.event?.tag} ${status.event?.id}: ${status.message}` : undefined
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const status = (reaction: Reaction<any, any>): Effect.Effect<Status, never, Reactions> =>
	Effect.flatMap(Effect.service(Reactions), (reactions) =>
		Effect.flatMap(reactions.status(reaction.name), (found) =>
			found === undefined
				? Effect.die(new Error(`Reaction.status: no Reaction.layer in this context runs the reaction ${reaction.name}`))
				: Effect.succeed(found)
		)
	)

/** The services a reaction's run needs besides the actor, which the layer provides when the context has none. */
type Services<Rs extends ReadonlyArray<Reaction<any, any>>> = Exclude<
	Rs[number] extends Reaction<any, infer R> ? R : never,
	Actor.Actor
>

/** The length a reaction key must have at least, in bytes. */
const KEY_BYTES = 32

/** A reaction's seed (`docs/spec/event-id.md` §4.1): `HMAC-SHA256(key, triggeringEventId ‖ reactionName)`. */
const seedOf = (key: Uint8Array, eventId: string, reaction: string): Uint8Array => {
	const id = new TextEncoder().encode(eventId)
	const name = new TextEncoder().encode(reaction)
	const message = new Uint8Array(id.length + name.length)
	message.set(id, 0)
	message.set(name, id.length)
	return hmac(sha256, key, message)
}

/** What a reaction retries, with a growing delay: a store that cannot be reached or is busy, a conflict. */
const isTransient = (error: unknown): boolean =>
	Predicate.isTagged(error, "StorageUnreachable") ||
	Predicate.isTagged(error, "StorageBusy") ||
	Predicate.isTagged(error, "AppendConflicted") ||
	isTransientError(error)

/** 100 ms, doubling, at most 30 s. */
const backoff = Schedule.exponential("100 millis").pipe(
	Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(30))))
)

/** The first typed failure of `cause`, if any. */
const failureOf = (cause: Cause.Cause<unknown>): Option.Option<unknown> => {
	for (const reason of cause.reasons) if (Cause.isFailReason(reason)) return Option.some(reason.error)
	return Option.none()
}

/** A cause's message, for a status: its error's `message` when it has one. */
const messageOf = (cause: Cause.Cause<unknown>): string => {
	const error = Cause.squash(cause)
	return Predicate.hasProperty(error, "message") && typeof error.message === "string" && error.message !== ""
		? error.message
		: String(error)
}

/**
 * Runs `reactions` for as long as the layer is open, each on its own: one that stops leaves the others going. Each
 * reads its cursor from {@link Cursor} and subscribes to the store from there.
 *
 * `key` is the secret every seed derives from: at least 32 random bytes, the same on every replica and for the
 * reaction's whole life, kept as a secret is (a new key makes every trigger's events new ones). A missing or shorter
 * key fails the layer. A run acts as the system actor `reaction/<name>`, unless the context gives an actor.
 *
 * **Example** (Returning each loan as soon as it is made)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Commands, Reaction } from "causalog"
 * import { Memory } from "causalog/memory"
 * import { Filter, library, ReturnBook } from "./library.js"
 *
 * // A loan is returned as soon as it is made: the return takes the loan's time, and its id is the same on a
 * // second delivery, so the store holds one return.
 * const ReturnAtOnce = Reaction.make("ReturnAtOnce", {
 *   on: Filter.tag("BookLoaned"),
 *   run: (loan) => Commands.run(ReturnBook, { loan: loan.id }),
 * })
 *
 * const key = crypto.getRandomValues(new Uint8Array(32)) // in production, a secret of the deployment
 *
 * export const reactions = Reaction.layer([ReturnAtOnce], { key }).pipe(
 *   Layer.provide(Reaction.layerCursorMemory),
 *   Layer.provideMerge(Memory.layer(library))
 * )
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = <const Rs extends ReadonlyArray<Reaction<any, any>>>(
	reactions: Rs,
	options: { readonly key: Uint8Array }
): Layer.Layer<Reactions, never, EventStore | Cursor | Services<Rs>> =>
	Layer.effect(
		Reactions,
		Effect.gen(function* () {
			const given: unknown = options?.key
			if (!(given instanceof Uint8Array) || given.length < KEY_BYTES) {
				return yield* Effect.die(
					new Error(
						`Reaction.layer: the key is ${given instanceof Uint8Array ? `${given.length} bytes` : "missing"}; a reaction key is at least ${KEY_BYTES} random bytes, the same on every replica`
					)
				)
			}
			const key = Uint8Array.from(given)
			const names = reactions.map((reaction) => reaction.name)
			const twice = names.find((name, i) => names.indexOf(name) !== i)
			if (twice !== undefined) {
				return yield* Effect.die(
					new Error(`Reaction.layer: two reactions are named ${twice}; a reaction's name is its cursor's, so each is unique`)
				)
			}
			const store = yield* EventStore
			const cursor = yield* Cursor
			const statuses = new Map<string, Ref.Ref<Status>>()
			for (const reaction of reactions) {
				const state = yield* Ref.make<Status>({ _tag: "Standby" })
				statuses.set(reaction.name, state)
				// Where a first start begins: the store's position as the layer opens, so an event stored once it is
				// open is the reaction's, however late its fiber subscribes.
				const next = reaction.from === "next" ? Option.some((yield* store.captureContext({})).at) : Option.none<Position>()
				yield* Effect.forkScoped(runReaction(reaction, { key, store, cursor, state, next }))
			}
			return { status: (name: string) => Effect.suspend(() => Option.match(Option.fromNullishOr(statuses.get(name)), { onNone: () => Effect.succeed(undefined), onSome: Ref.get })) }
		})
	) as Layer.Layer<Reactions, never, EventStore | Cursor | Services<Rs>>

interface Running {
	readonly key: Uint8Array
	readonly store: EventStore["Service"]
	readonly cursor: Cursor["Service"]
	readonly state: Ref.Ref<Status>
	/** Where a reaction with no cursor starts: the layer's opening position, or none for `from: "beginning"`. */
	readonly next: Option.Option<Position>
}

/** One reaction, for as long as its fiber lives: its turn, its cursor, its subscription, its events. */
const runReaction = (reaction: Reaction<any, any>, { key, store, cursor, state, next }: Running) => {
	const name = reaction.name
	const actor = Actor.system(`reaction/${name}`)

	/** `run` as the system actor, unless the context has an actor. */
	const asActor = <A, E, R>(run: Effect.Effect<A, E, R>) =>
		Effect.flatMap(Effect.serviceOption(Actor.Host.Any), (present) =>
			Option.isSome(present) ? run : Actor.provide(actor)(run)
		)

	/** Handles one event: whether the reaction goes on past it. */
	const handle = (event: { readonly id: string; readonly tag: string; readonly occurredAt: ReactionRunShape["occurredAt"] }) =>
		Effect.gen(function* () {
			const seed = seedOf(key, event.id, name)
			// Each attempt counts its commands afresh: a retry runs the whole run again.
			const attempt = Effect.suspend(() => {
				let started: string | undefined
				const run: ReactionRunShape = {
					seed,
					occurredAt: event.occurredAt,
					start: (command) =>
						started === undefined
							? Effect.sync(() => {
									started = command
								})
							: Effect.die(
									new Error(
										`Reaction ${name} started the command ${command} after ${started} for one event: a reaction runs one command per event (the events' ids derive from one seed). Write a second reaction, or one command that emits both events`
									)
								),
				}
				return asActor(reaction.run(event)).pipe(Effect.provideService(ReactionRun, run))
			})
			const exit = yield* attempt.pipe(
				Effect.retry({ while: isTransient, schedule: backoff }),
				Effect.exit
			)
			if (Exit.isSuccess(exit)) return true
			if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
			const failure = failureOf(exit.cause)
			if (Option.isSome(failure) && isRefusal(failure.value)) {
				const refusal = failure.value
				yield* Effect.logWarning(
					`Reaction ${name}: the command refused ${event.tag} ${event.id} with ${refusal._tag}: ${refusal.message}; the reaction goes on`
				)
				return true
			}
			const message = messageOf(exit.cause)
			yield* Ref.set(state, { _tag: "Stopped", event: { id: event.id, tag: event.tag }, message })
			yield* Effect.logError(`Reaction ${name} stopped at ${event.tag} ${event.id}: ${message}`, exit.cause)
			return false
		})

	const body = Effect.gen(function* () {
		yield* Ref.set(state, { _tag: "Running" })
		const saved = yield* cursor.load(name)
		let from: SubscribeFrom
		if (Option.isSome(saved)) from = saved.value
		else if (Option.isNone(next)) from = "beginning"
		else {
			// A first start: from the layer's opening position, saved, so an event stored while it is closed is not missed.
			yield* cursor.save(name, next.value)
			from = next.value
		}
		const events = yield* store.subscribe(reaction.on, { from })
		yield* Stream.runForEachWhile(events, (delivered) =>
			Effect.gen(function* () {
				const event = delivered.event as { readonly id: string; readonly tag: string; readonly occurredAt: ReactionRunShape["occurredAt"] }
				if (!(yield* handle(event))) return false
				const written = yield* Effect.exit(cursor.save(name, delivered.position))
				if (Exit.isSuccess(written) || Cause.hasInterruptsOnly(written.cause) || Option.isSome(failureOf(written.cause))) {
					// A typed failure (a lost connection, a lost lease) starts the reaction over from its cursor.
					yield* written
					return true
				}
				const message = messageOf(written.cause)
				yield* Ref.set(state, { _tag: "Stopped", event: { id: event.id, tag: event.tag }, message })
				yield* Effect.logError(`Reaction ${name} stopped at ${event.tag} ${event.id}: its cursor could not be saved: ${message}`, written.cause)
				return false
			})
		)
		// Stopped: it keeps its turn, so another replica does not take the event up, until it starts again.
		return yield* Effect.never
	}).pipe(Effect.scoped)

	return cursor.hold(name, body, { onStandby: Ref.set(state, { _tag: "Standby" }) }).pipe(
		Effect.tapError((error) =>
			Effect.logWarning(`Reaction ${name}: ${messageOf(Cause.fail(error))}; it starts again from its cursor`)
		),
		Effect.retry({ schedule: backoff }),
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.failCause(cause)
				: Effect.andThen(
						Ref.set(state, { _tag: "Stopped", message: messageOf(cause) }),
						Effect.logError(`Reaction ${name} stopped: ${messageOf(cause)}`, cause)
					)
		),
		Effect.annotateLogs("reaction", name)
	)
}
