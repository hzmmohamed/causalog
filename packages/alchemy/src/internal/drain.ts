/**
 * The body both hosts' drains run (`CausalogCloudflare.drain`, `CausalogAws.drain`): read a batch's wake signals,
 * step the declared projectors of the consumer's classes that the signals name, in one `Drain.run`, and say which
 * messages reached the head. The hosts differ only in how they answer: a Worker acks or retries each message, a
 * Lambda function names the failed ones in its batch response.
 */
import { Duration, Effect, HashMap, Option, Schema as S } from "effect"
import type { SqlClient } from "effect/sql"
import { Wake } from "causalog/store"
import type { Budget, EventStoreReader, Sequenced } from "causalog/store"
import { Drain } from "@causalog/projection-hosting"

/** A declared projector as a drain steps it: its catch-up unit. */
export interface Projector {
	readonly catchUp: Drain.DrainOptions["units"][number]
}

/** A freshness class, as a projector's `Freshness` names its tier. */
export type FreshnessClass = "INTERACTIVE" | "NEAR" | "ANALYTIC"

/** What a drain's consumer is told: its classes, its budget, its projectors. */
export interface Options {
	readonly classes: ReadonlyArray<FreshnessClass>
	readonly budget?: Duration.Input
	readonly projectors?: ReadonlyArray<Projector>
}

/** What a drain run needs from the handler: the store and a client on the projectors' database. */
export type Services = SqlClient.SqlClient | EventStoreReader | Sequenced

/** A message of a batch: its id, and its body (a signal's JSON text, or the value a JSON message decoded to). */
export interface Received {
	readonly id: string
	readonly body: unknown
}

const decodeSignalText = S.decodeUnknownEffect(S.fromJsonString(Wake.Signal))
const decodeSignalValue = S.decodeUnknownEffect(Wake.Signal)

const classOf = (projector: Projector): Option.Option<FreshnessClass> =>
	Option.map(projector.catchUp.freshness, (freshness) => freshness.tier)

/**
 * The batch's messages read as signals; each that is not one is logged once, naming its id and what the host does with
 * it (`disposition`: "acked", "deleted"), and left out.
 */
export const signalsOf = <M extends Received>(
	messages: Iterable<M>,
	disposition: string
): Effect.Effect<{
	readonly signals: ReadonlyArray<{ readonly message: M; readonly signal: Wake.Signal }>
	readonly unreadable: ReadonlyArray<M>
}> =>
	Effect.gen(function* () {
		const signals: Array<{ readonly message: M; readonly signal: Wake.Signal }> = []
		const unreadable: Array<M> = []
		for (const message of messages) {
			const decoded = yield* Effect.exit(
				typeof message.body === "string" ? decodeSignalText(message.body) : decodeSignalValue(message.body)
			)
			if (decoded._tag === "Success") signals.push({ message, signal: decoded.value })
			else {
				yield* Effect.logWarning(`@causalog/alchemy: a queue message is not a wake signal; ${disposition}`).pipe(
					Effect.annotateLogs({ message_id: message.id })
				)
				unreadable.push(message)
			}
		}
		return { signals, unreadable }
	})

/**
 * The step of a consumer of `options.classes`: given a batch's signals, one drain run of the projectors they name,
 * answering for each signal whether every projector of the consumer's classes that reads its tags reached the head.
 * A batch whose signals no such projector reads runs nothing and answers `true` for each.
 */
export const stepper = (options: Options) => {
	const classes = new Set(options.classes)
	const units = (options.projectors ?? [])
		.filter((projector) => Option.exists(classOf(projector), (c) => classes.has(c)))
		.map((projector) => projector.catchUp)
	const budget = options.budget === undefined ? undefined : Duration.fromInputUnsafe(options.budget)
	const readers = (signal: Wake.Signal) => units.filter((unit) => unit.tags.some((tag) => signal.tags.includes(tag)))
	return (signals: ReadonlyArray<Wake.Signal>): Effect.Effect<ReadonlyArray<boolean>, never, Services | Budget> =>
		Effect.gen(function* () {
			const woken = units.filter((unit) => signals.some((signal) => readers(signal).includes(unit)))
			if (woken.length === 0) return signals.map(() => true)
			// One at a time: each step holds a connection, and a function host has few.
			const run = { units: woken, concurrency: 1 }
			const report = yield* budget === undefined ? Drain.run(run) : Drain.run({ ...run, budget })
			const reached = (unit: (typeof units)[number]) =>
				Option.exists(HashMap.get(report.byUnit, unit.id), Drain.reachedHead)
			return signals.map((signal) => readers(signal).every(reached))
		})
}
