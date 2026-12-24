/**
 * The process-wide batch permits (freshness SLA §3.3): a bound on handler
 * transactions in flight, taken by priority, re-entrant per fiber. Without
 * them in context a batch runs as is.
 *
 * Not exported by any published entry point (DR-15): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Context, Effect, Layer, Metric, Option, Ref } from "effect"

import type { Priority } from "./Freshness.js"
import * as TieredSemaphore from "./TieredSemaphore.js"


const permitHeld = Context.Reference<boolean>("causalog/projector/BatchPermits/permitHeld", {
	defaultValue: () => false,
})

export const batchWaitingGauge = Metric.gauge("projector_batch_waiting", {
	description:
		"Lanes waiting on the batch semaphore (the process's batch permits): the target pool's pressure",
})

export const batchInUseGauge = Metric.gauge("projector_batch_in_use", {
	description: "Lanes holding a batch permit (a handler transaction in flight)",
})

/**
 * The process-wide bound on handler transactions in flight (the runner's
 * `permits`, 8 in its examples, freshness SLA D5: `[2, 2, 1]` reserved per
 * priority + 3 shared): the number that sizes the target pool.
 */
export class BatchPermits extends Context.Service<
	BatchPermits,
	{
		readonly withPermit: <A, E, R>(
			effect: Effect.Effect<A, E, R>,
			priority?: Priority
		) => Effect.Effect<A, E, R>
		readonly waiting: Effect.Effect<number>
		readonly inUse: Effect.Effect<number>
	}
>()("causalog/BatchPermits") {}

/** `permits` in all, of which `reserved[p]` only priorities ≤ p take; the rest shared. */
export const make = (
	permits: number,
	reserved: readonly [number, number, number] = [2, 2, 1]
): Effect.Effect<Context.Service.Shape<typeof BatchPermits>> =>
	Effect.gen(function* () {
		const reservedTotal = reserved[0] + reserved[1] + reserved[2]
		const tiered = yield* TieredSemaphore.make(reserved, Math.max(1, permits - reservedTotal))
		const waiting = yield* Ref.make(0)
		const inUse = yield* Ref.make(0)
		const bump = (ref: Ref.Ref<number>, gauge: Metric.Gauge<number>, by: number) =>
			Effect.flatMap(
				Ref.updateAndGet(ref, (n) => n + by),
				(n) => Metric.update(gauge, n)
			)

		// Re-entrant per fiber: a holder that nests (a free handler's transaction
		// inside its commit) never waits on itself.
		const withPermit = <A, E, R>(
			effect: Effect.Effect<A, E, R>,
			priority: Priority = 2
		): Effect.Effect<A, E, R> =>
			Effect.flatMap(Effect.service(permitHeld), (held) =>
				held
					? effect
					: Effect.gen(function* () {
							const acquired = yield* Ref.make(false)
							yield* bump(waiting, batchWaitingGauge, 1)
							const leaveQueue = Effect.flatMap(Ref.getAndSet(acquired, true), (was) =>
								was ? Effect.void : bump(waiting, batchWaitingGauge, -1)
							)
							return yield* tiered
								.withPermit(
									priority,
									leaveQueue.pipe(
										Effect.andThen(bump(inUse, batchInUseGauge, 1)),
										Effect.andThen(Effect.provideService(effect, permitHeld, true)),
										Effect.ensuring(bump(inUse, batchInUseGauge, -1))
									)
								)
								.pipe(Effect.ensuring(leaveQueue))
						})
			)

		return { withPermit, waiting: Ref.get(waiting), inUse: Ref.get(inUse) }
	})

export const layer = (
	permits: number,
	reserved: readonly [number, number, number] = [2, 2, 1]
): Layer.Layer<BatchPermits> => Layer.effect(BatchPermits, make(permits, reserved))

/** Runs `effect` under a batch permit when the process has the semaphore, as is otherwise. */
export const withBatchPermit = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	priority: Priority = 2
): Effect.Effect<A, E, R> =>
	Effect.flatMap(Effect.serviceOption(BatchPermits), (permits) =>
		Option.match(permits, {
			onNone: () => effect,
			onSome: (p) => p.withPermit(effect, priority),
		})
	)
