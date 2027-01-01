/**
 * The `Wake` port (L03): how a host without a listener tells its drains that
 * an append committed. A Postgres store on a function host (`Postgres.layerServerless`)
 * hands each append's signal to `onAppended: wake.notify`; the wake sends it
 * on to a queue per class, and the queue's consumer runs the drain.
 *
 * {@link Wake.fromSinks} makes one from two sinks of messages (each message is
 * the JSON of a {@link Wake.Signal}):
 *
 * - a signal with an INTERACTIVE tag (`interactiveTags`, from
 *   `Freshness.interactiveTags`) is sent to `now` at once, and only there;
 * - any other signal is sent to `near`. The first one outside a window is
 *   sent at once and opens a window of `debounce`; the signals inside it are
 *   sent once more at its end, as one message with the latest position and
 *   every tag they stored, each once (the trailing send). The window is this
 *   instance's: two instances each send.
 *
 * `notify` never fails: a sink that fails or dies is logged and skipped, and
 * it is sent the next message it is due. An append therefore never fails
 * because of its wake.
 *
 * {@link Wake.layerNone} sends nothing: a host whose store LISTENs (`live:
 * true`) or whose drain polls needs no wake.
 *
 * @module
 */
import { Context, Duration, Effect, Layer, Schema as S, Sink, Stream } from "effect"

import { Position } from "./Position.js"

const SignalSchema = S.Struct({
	/**
	 * The append's last position, as `sequencePosition(n)` makes it: it names
	 * no store instance, so a reader cannot tell two stores' signals apart.
	 * Give each store its own `Wake` (its own sinks or queues).
	 */
	position: Position,
	/** The tags the append stored. */
	tags: S.Array(S.String),
})

// Typed by the published `Wake.Signal`, so the interface and the schema cannot drift apart.
const encodeMessage: (signal: Wake.Signal) => Effect.Effect<string, S.SchemaError> = S.encodeEffect(
	S.fromJsonString(SignalSchema)
)

/** Sends one message to a sink; never fails, a failure or a defect is logged. */
const send = <E, R>(sink: Sink.Sink<unknown, string, unknown, E, R>, signal: Wake.Signal, to: "near" | "now") =>
	encodeMessage(signal).pipe(
		Effect.flatMap((message) => Stream.run(Stream.make(message), sink)),
		Effect.exit,
		Effect.flatMap((exit) =>
			exit._tag === "Success"
				? Effect.void
				: Effect.logWarning("wake send failed", { to, position: signal.position, cause: exit.cause })
		)
	)

/**
 * The service a store's `onAppended` calls: `notify` never fails.
 *
 * @since 0.1.0
 * @public
 */
export class Wake extends Context.Service<
	Wake,
	{
		/** Tells the drains an append committed. Never fails. */
		readonly notify: (signal: Wake.Signal) => Effect.Effect<void>
	}
>()("causalog/Wake") {
	/**
	 * An append's signal: its last position and the tags it stored. A message is its JSON.
	 *
	 * @since 0.1.0
	 * @public
	 */
	static readonly Signal = SignalSchema

	/**
	 * A wake over two sinks of messages: `near` for NEAR signals (a leading
	 * send, then one trailing send per `debounce` window with the latest
	 * position and every tag stored inside the window), `now` for signals with an `interactiveTags` tag (each at
	 * once). Returns the service's value, for `Layer.succeed(Wake, …)` or a
	 * store's `onAppended`.
	 *
	 * **Example** (Interactive signals at once, the others debounced)
	 *
	 * ```ts
	 * import { Effect, Sink } from "effect"
	 * import { sequencePosition, Wake } from "causalog/store"
	 *
	 * const sent: Array<string> = []
	 * const to = (queue: string) =>
	 *   Sink.forEach((message: string) => Effect.sync(() => void sent.push(`${queue} ${message}`)))
	 *
	 * const wake = Wake.fromSinks({
	 *   near: to("near"),
	 *   now: to("now"),
	 *   debounce: "1 second",
	 *   interactiveTags: ["BookLoaned"],
	 * })
	 *
	 * export const notified = wake.notify({ position: sequencePosition(7), tags: ["BookLoaned"] }).pipe(Effect.as(sent))
	 * // one message, to `now`: the signal's JSON
	 * ```
	 *
	 * @since 0.1.0
	 * @public
	 */
	static fromSinks<E1, R1, E2, R2>(options: {
		readonly near: Sink.Sink<unknown, string, unknown, E1, R1>
		readonly now: Sink.Sink<unknown, string, unknown, E2, R2>
		readonly debounce: Duration.Input
		readonly interactiveTags: ReadonlyArray<string>
	}): { readonly notify: (signal: Wake.Signal) => Effect.Effect<void, never, R1 | R2> } {
		const debounce = Duration.fromInputUnsafe(options.debounce)
		const interactive = new Set(options.interactiveTags)
		// This instance's NEAR window: open from a leading send until its end; the signals that came inside it, as one:
		// the latest position, and every tag any of them stored (a drain woken by it steps each projector they name).
		// The window's end, and its trailing send, run on a detached fiber: they outlive the scope of the notify that
		// opened it (an append's, a request's), and on a function host frozen between invocations the trailing send
		// waits for the next thaw, or never comes if the instance is dropped. A drain woken later still reads the
		// store's head, so a lost trailing send delays work until the next wake or sweep; it loses none.
		let open = false
		let pending: Wake.Signal | undefined
		const closeWindow = Effect.sleep(debounce).pipe(
			Effect.flatMap(() =>
				Effect.suspend(() => {
					const trailing = pending
					pending = undefined
					open = false
					return trailing === undefined ? Effect.void : send(options.near, trailing, "near")
				})
			)
		)
		return {
			notify: (signal) =>
				Effect.suspend((): Effect.Effect<void, never, R1 | R2> => {
					if (signal.tags.some((tag) => interactive.has(tag))) return send(options.now, signal, "now")
					if (open) {
						pending =
							pending === undefined
								? { position: signal.position, tags: [...new Set(signal.tags)] }
								: { position: signal.position, tags: [...new Set([...pending.tags, ...signal.tags])] }
						return Effect.void
					}
					open = true
					return Effect.andThen(Effect.forkDetach(closeWindow), send(options.near, signal, "near"))
				}),
		}
	}

	/**
	 * A wake that sends nothing: for a store that LISTENs, or a drain that polls.
	 *
	 * @since 0.1.0
	 * @public
	 */
	static readonly layerNone: Layer.Layer<Wake> = Layer.succeed(Wake, { notify: () => Effect.void })
}

export declare namespace Wake {
	/**
	 * An append's signal: its last position (with no store instance in it: one
	 * `Wake` per store) and the tags it stored. `Wake.Signal`'s schema decodes it.
	 */
	export interface Signal {
		readonly position: Position
		readonly tags: ReadonlyArray<string>
	}
}
