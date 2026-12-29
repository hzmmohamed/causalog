/**
 * The `Budget` port (L03): how long the current invocation has left. A drain
 * run without its own `budget` (`Drain.run`) reads it when it starts, so a
 * host provides its invocation's time once: a fixed duration
 * ({@link Budget.layerFixed}), or a deadline such as a function's timeout
 * ({@link Budget.layerUntil}). There is no default: a host that forgot its
 * time is a type error, not a guess.
 *
 * @module
 */
import { Context, DateTime, Duration, Effect, Layer } from "effect"

/**
 * The time the current invocation has left.
 *
 * @since 0.1.0
 * @public
 */
export class Budget extends Context.Service<
	Budget,
	{
		/** The time left now; never below zero. */
		readonly remaining: Effect.Effect<Duration.Duration>
	}
>()("causalog/Budget") {
	/** The same budget at every read: `duration`. */
	static layerFixed(duration: Duration.Input): Layer.Layer<Budget> {
		const remaining = Effect.succeed(Duration.fromInputUnsafe(duration))
		return Layer.succeed(Budget, { remaining })
	}

	/** The time from now to `deadline` at each read; zero once it has passed. */
	static layerUntil(deadline: DateTime.DateTime): Layer.Layer<Budget> {
		const remaining = Effect.map(DateTime.now, (now) =>
			Duration.millis(Math.max(0, DateTime.toEpochMillis(deadline) - DateTime.toEpochMillis(now)))
		)
		return Layer.succeed(Budget, { remaining })
	}
}
