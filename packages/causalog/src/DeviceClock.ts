/**
 * A device's `Clock`, corrected by a measured offset
 * (`docs/architecture/threat-model.md` §5).
 *
 * Commands read time from Effect's `Clock` (`DateTime.now`,
 * `Clock.currentTimeMillis`), never the global `Date` directly. A device whose wall clock
 * drifts provides one of these layers so that the `occurredAt` it claims stays
 * close to the hub's time:
 *
 * - {@link layer}: a fixed offset added to the host clock.
 * - {@link ntp}: an offset kept fresh by an NTP-like query the application
 *   supplies. The core has no network code: the query is any Effect that
 *   returns the server's time and the round trip it took.
 * - {@link offset}: the current estimate, for diagnostics.
 *
 * **The estimate.** Each sample is read at its midpoint: the server answered
 * about half a round trip before the device received the answer, so the
 * server's time "now" is `serverTime + roundTrip / 2` and the sample's offset is
 * that minus the host clock at receipt. Samples whose round trip exceeds
 * `maxRoundTrip` are dropped (the midpoint guess is too loose). The offset is
 * the median of the last `samples` accepted samples, so one late or wild answer
 * does not move it.
 *
 * Both layers wrap the `Clock` in scope when they are built, so a `TestClock`
 * underneath them is still in control.
 *
 * @module
 * @since 0.1.0
 * @public
 */
import { Clock, Context, Duration, Effect, Layer, Schedule } from "effect"

/**
 * One answer of an NTP-like query: the server's time and how long the query took.
 *
 * @since 0.1.0
 * @public
 */
export interface NtpSample {
	/** The server's time, in epoch milliseconds, when it answered. */
	readonly serverTime: number
	/** How long the query took, from sending to receiving the answer. */
	readonly roundTrip: Duration.Input
}

/**
 * The current offset of the device clock, added to the host clock.
 *
 * @since 0.1.0
 * @public
 */
export class DeviceClockOffset extends Context.Service<
	DeviceClockOffset,
	{
		/** The offset now in use (zero until an `ntp` layer has an accepted sample). */
		readonly current: Effect.Effect<Duration.Duration>
	}
>()("causalog/DeviceClock/DeviceClockOffset") {}

/**
 * The offset the device clock adds to the host clock now, for diagnostics.
 *
 * @since 0.1.0
 * @public
 */
export const offset: Effect.Effect<Duration.Duration, never, DeviceClockOffset> = Effect.gen(function* () {
	const service = yield* DeviceClockOffset
	return yield* service.current
})

/** A mutable offset cell, read synchronously by the clock. */
interface OffsetCell {
	millis: number
}

const NANOS_PER_MILLI = BigInt(1_000_000)

const correctedClock = (host: Clock.Clock, cell: OffsetCell): Clock.Clock => {
	const millis = () => host.currentTimeMillisUnsafe() + cell.millis
	const nanos = () => host.currentTimeNanosUnsafe() + BigInt(Math.round(cell.millis)) * NANOS_PER_MILLI
	return {
		currentTimeMillisUnsafe: millis,
		currentTimeMillis: Effect.sync(millis),
		currentTimeNanosUnsafe: nanos,
		currentTimeNanos: Effect.sync(nanos),
		// Monotonic time and sleeping are not wall-clock time: the host's.
		monotonicTimeNanosUnsafe: () => host.monotonicTimeNanosUnsafe(),
		monotonicTimeNanos: host.monotonicTimeNanos,
		sleep: (duration) => host.sleep(duration),
	}
}

const provideCell = (host: Clock.Clock, cell: OffsetCell) =>
	Context.make(Clock.Clock, correctedClock(host, cell)).pipe(
		Context.add(DeviceClockOffset, { current: Effect.sync(() => Duration.millis(cell.millis)) })
	)

/**
 * A `Clock` that adds a fixed offset to the host clock (the `Clock` in scope
 * when the layer is built), and the {@link DeviceClockOffset} that reports it.
 *
 * **Example** (A device clock five seconds ahead of the host)
 *
 * ```ts
 * import { DateTime, Effect } from "effect"
 * import { DeviceClock } from "causalog/store"
 *
 * const ahead = DeviceClock.layer({ offset: "5 seconds" })
 *
 * export const offset = DeviceClock.offset.pipe(Effect.provide(ahead)) // 5 seconds
 * export const now = DateTime.now.pipe(Effect.provide(ahead)) // the host's time plus five seconds
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const layer = (options: { readonly offset: Duration.Input }): Layer.Layer<DeviceClockOffset> =>
	Layer.effectContext(
		Effect.map(Clock.clockWith(Effect.succeed), (host) =>
			provideCell(host, { millis: Duration.toMillis(Duration.fromInputUnsafe(options.offset)) })
		)
	)

/**
 * The offset one sample measures: the server's time at the midpoint of the round
 * trip minus the host time at receipt.
 *
 * **Example** (The offset one answer measures)
 *
 * ```ts
 * import { DeviceClock } from "causalog/store"
 *
 * // The server said 1,000,000; its answer took 200 ms and arrived at 999,000 on the host.
 * export const offset = DeviceClock.sampleOffset({ serverTime: 1_000_000, roundTrip: "200 millis" }, 999_000) // 1100
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const sampleOffset = (sample: NtpSample, receivedAt: number): number =>
	sample.serverTime + Duration.toMillis(Duration.fromInputUnsafe(sample.roundTrip)) / 2 - receivedAt

/**
 * The median of the offsets (zero for none).
 *
 * **Example** (One wild answer does not move the estimate)
 *
 * ```ts
 * import { DeviceClock } from "causalog/store"
 *
 * export const offset = DeviceClock.medianOffset([1_100, 950, 40_000]) // 1100
 * export const none = DeviceClock.medianOffset([]) // 0
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const medianOffset = (offsets: ReadonlyArray<number>): number => {
	if (offsets.length === 0) return 0
	const sorted = [...offsets].sort((a, b) => a - b)
	const middle = Math.floor(sorted.length / 2)
	return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * Options of {@link ntp}.
 *
 * @since 0.1.0
 * @public
 */
export interface NtpOptions<E, R> {
	/** One NTP-like query, supplied by the application (the core has no network code). */
	readonly query: Effect.Effect<NtpSample, E, R>
	/** How often to sample. */
	readonly every: Duration.Input
	/** Samples with a longer round trip are ignored. */
	readonly maxRoundTrip: Duration.Input
	/** How many accepted samples the median is taken over (default 8). */
	readonly samples?: number
}

/**
 * A `Clock` whose offset is kept fresh by `query`: it samples once while the
 * layer is built and then every `every` for the layer's lifetime. Until a
 * sample is accepted the offset is zero. A failed query is logged and skipped;
 * the clock keeps the last estimate.
 *
 * **Example** (A clock kept fresh by the application's own query)
 *
 * ```ts
 * import { Clock, Duration, Effect } from "effect"
 * import { DeviceClock } from "causalog/store"
 *
 * // A stand-in for a request to a time server one second ahead of the host, answering in 100 ms.
 * const query = Effect.map(Clock.currentTimeMillis, (now) => ({ serverTime: now + 1_000, roundTrip: Duration.millis(100) }))
 *
 * export const offset = DeviceClock.offset.pipe(
 *   Effect.provide(DeviceClock.ntp({ query, every: "10 minutes", maxRoundTrip: "2 seconds" }))
 * ) // about 1050 ms: the server's time at the round trip's midpoint
 * ```
 *
 * @since 0.1.0
 * @public
 */
export const ntp = <E, R>(options: NtpOptions<E, R>): Layer.Layer<DeviceClockOffset, never, R> =>
	Layer.effectContext(
		Effect.gen(function* () {
			const host = yield* Clock.clockWith(Effect.succeed)
			const cell: OffsetCell = { millis: 0 }
			const keep = Math.max(1, options.samples ?? 8)
			const maxRoundTrip = Duration.toMillis(Duration.fromInputUnsafe(options.maxRoundTrip))
			const accepted: Array<number> = []

			const sampleOnce = options.query.pipe(
				Effect.flatMap((sample) =>
					Effect.sync(() => {
						const receivedAt = host.currentTimeMillisUnsafe()
						if (Duration.toMillis(Duration.fromInputUnsafe(sample.roundTrip)) > maxRoundTrip) return
						accepted.push(sampleOffset(sample, receivedAt))
						if (accepted.length > keep) accepted.shift()
						cell.millis = medianOffset(accepted)
					})
				),
				Effect.catchCause((cause) => Effect.logWarning("causalog device clock: NTP query failed", cause))
			)

			yield* sampleOnce
			yield* sampleOnce.pipe(
				Effect.delay(options.every),
				Effect.repeat(Schedule.spaced(options.every)),
				Effect.provideService(Clock.Clock, host),
				Effect.forkScoped
			)
			return provideCell(host, cell)
		})
	)
