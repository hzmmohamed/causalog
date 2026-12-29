/**
 * PushWorker pushes a device's pending events through the hub:
 * {@link pushOnce} sends one batch the {@link PushScheduler} picks and records
 * the hub's verdicts, {@link drainPending} repeats it until nothing is eligible
 * or an optional deadline passes, and {@link layer} runs it as a background
 * worker whose {@link SyncHealth} a UI can follow.
 *
 * ```ts
 * import { DateTime, Duration, Effect } from "effect"
 * import { PushWorker } from "@causalog/sync/device"
 *
 * // Push until nothing is eligible, the link fails, or 25 seconds from now.
 * export const drain = Effect.gen(function* () {
 *   const deadline = DateTime.add(yield* DateTime.now, { seconds: 25 })
 *   const drained = yield* PushWorker.drainPending({ batchSize: 100, maxEventsPerBatch: 500, deadline })
 *   return drained.stoppedBy // "DONE", "UNREACHABLE", "STORAGE_FAILED", "RETRY_LATER" or "DEADLINE"
 * })
 *
 * // The same push as a worker, which backs off while the hub does not answer.
 * export const worker = PushWorker.layer({ ...PushWorker.defaultConfig, idleInterval: Duration.seconds(10) })
 * ```
 *
 * Both send through the {@link Hub} port (`causalog/sync-ports`), so the
 * stores need not load this module. A drain never fails: a hub that does not
 * answer and a store that fails end it, and its `stoppedBy` says which; the
 * worker records them in its health's `failureKind` in the same words. The
 * byte-capped batching a hub implementation's `submit` uses,
 * `submitWithinBytes`, is `HubClient.ts`'s.
 *
 * @module
 *
 * @since 0.1.0
 * @experimental
 */
import { Cause, Clock, Context, DateTime, Duration, Effect, Fiber, Layer, Option, Ref, SubscriptionRef } from "effect"

import { PushScheduler } from "./PushScheduler.js"
import { isRetryable } from "../protocol/SyncProtocol.js"
import { Hub, SyncQueue, SyncWatermark } from "causalog/sync-ports"
import { isStorageFailure } from "causalog/internal"
import type {
	ChainBudgets,
	ChainReply,
	EventChain,
	HandshakeRequest,
	HandshakeResponse,
	HubCallError,
	HubWatermark,
	SyncError,
	SyncOutcome,
} from "causalog/sync-ports"
import type { StorageFailure } from "causalog"

import type { PushBatch } from "./PushScheduler.js"

// ============================================================================
// PushWorker Service
// ============================================================================

/**
 * Configuration for the sync worker loop.
 *
 * @since 0.1.0
 * @experimental
 */
export interface WorkerConfig {
	/**
	 * Max chains to submit per cycle.
	 *
	 * **A latency knob, not a throughput one.** The worker re-arbitrates with
	 * the {@link PushScheduler} once per iteration, so this is the longest a
	 * newly-produced event a selector ranks first can wait behind a backlog
	 * drain.
	 *
	 * Latency is really bounded by the submit's size, which is why
	 * {@link maxEventsPerBatch} caps it in events.
	 */
	readonly batchSize: number
	/**
	 * Max events per submit. The first chain is sent whole whatever its size;
	 * a chain cannot be split.
	 */
	readonly maxEventsPerBatch: number
	/** Sleep duration when no pending work is found */
	readonly idleInterval: Duration.Duration
	/**
	 * The handshake to open each session with (`handshakeRequest(registry,
	 * origin)`): when set, the worker sends it before its first cycle and
	 * again after each outage ({@link handshake}), so the device records the
	 * hub's backup-safe watermark and sees a restored hub (a new instance)
	 * even with nothing to send, and splits its chains by the chain
	 * budgets the answer announces (version 9, #350). Without it, the device
	 * learns the watermark from `SubmitBatch` answers only, and splits by
	 * DR-22's defaults.
	 */
	readonly handshake?: HandshakeRequest | undefined
}

/**
 * Default worker configuration.
 *
 * @since 0.1.0
 * @experimental
 */
export const defaultConfig: WorkerConfig = {
	batchSize: 100,
	maxEventsPerBatch: 500,
	idleInterval: Duration.seconds(5),
}

/**
 * Whether the outbound link is working, as the worker or the device's drain
 * last saw it (`Sync.health`).
 *
 * The only honest source for "is sync working": the worker is the thing
 * actually reading the queue and talking to the hub, so a second probe would
 * be free to disagree with it. Times are instants of the Effect clock; this
 * is device-local bookkeeping about attempts, never compared with event
 * `occurredAt`.
 *
 * @since 0.1.0
 * @experimental
 */
export interface SyncHealth {
	/** Last time the hub gave any answer, ack or rejection. */
	readonly lastContactAt: Option.Option<DateTime.Utc>
	/** First failure of the current unbroken run; none once a cycle succeeds. */
	readonly failingSince: Option.Option<DateTime.Utc>
	/** The most recent failure's message. */
	readonly lastFailure: Option.Option<string>
	/**
	 * What failed: `UNREACHABLE` (no answer from the hub) or `STORAGE_FAILED`
	 * (the device's own store could not be read or written, so nothing is known
	 * about what is pending: never reported as idle), the words a drain's
	 * {@link DrainStop} uses for the same two conditions. `undefined` while
	 * healthy: a plain union, so a check reads
	 * `health.failureKind === "UNREACHABLE"`;
	 * the times and the message are `Option`s, like every value the record
	 * may not have yet.
	 */
	readonly failureKind: SyncFailureKind | undefined
}

/**
 * What {@link SyncHealth.failureKind} names.
 *
 * @since 0.1.0
 * @experimental
 */
export type SyncFailureKind = "UNREACHABLE" | "STORAGE_FAILED"

/**
 * The health of a device that has not tried the hub yet: no contact, no failure.
 *
 * @since 0.1.0
 * @experimental
 */
export const initialSyncHealth: SyncHealth = {
	lastContactAt: Option.none(),
	failingSince: Option.none(),
	lastFailure: Option.none(),
	failureKind: undefined,
}

/** `health` after a failure of `kind` at `now`: the run's start is kept. */
const healthFailed = (health: SyncHealth, kind: SyncFailureKind, message: string, now: DateTime.Utc): SyncHealth => ({
	...health,
	failingSince: Option.isSome(health.failingSince) ? health.failingSince : Option.some(now),
	lastFailure: Option.some(message),
	failureKind: kind,
})

/** `health` after the hub answered at `now`: the failure, if any, is over. */
const healthContacted = (now: DateTime.Utc): SyncHealth => ({
	lastContactAt: Option.some(now),
	failingSince: Option.none(),
	lastFailure: Option.none(),
	failureKind: undefined,
})

/**
 * Sync worker service interface.
 * The worker runs automatically; only config updates are exposed.
 *
 * @since 0.1.0
 * @experimental
 */
export interface PushWorkerService {
	/**
	 * Outbound link health. A `SubscriptionRef`, so a UI can follow `changes`
	 * rather than poll.
	 */
	readonly health: SubscriptionRef.SubscriptionRef<SyncHealth>

	/**
	 * Update worker configuration. Takes effect on the next cycle.
	 */
	readonly updateConfig: (config: Partial<WorkerConfig>) => Effect.Effect<void>

	/**
	 * Read current worker configuration.
	 */
	readonly getConfig: () => Effect.Effect<WorkerConfig>
}

/**
 * Context tag for the sync worker service.
 *
 * @since 0.1.0
 * @experimental
 */
export class PushWorker extends Context.Service<PushWorker, PushWorkerService>()(
	"causalog/SyncWorker"
) {}

/**
 * How fresh `lastContactAt` is kept while the link is healthy. Coarser than a
 * submit, finer than anything that reads it (the post-sync pull trigger
 * throttles to 30 s).
 */
const CONTACT_RESOLUTION_MS = 10_000

/**
 * 2 s, doubling, capped at 30 s: reconnects promptly, idles cheaply. The
 * schedule of every failure the worker waits out: no answer, a storage
 * failure, and a cycle whose every chain the hub asked to retry without
 * saying when.
 *
 * **Example** (The waits after consecutive failures)
 *
 * ```ts
 * import { Duration } from "effect"
 * import { PushWorker } from "@causalog/sync/device"
 *
 * export const waits = [1, 2, 3, 6].map((failures) => Duration.toSeconds(PushWorker.backoffFor(failures)))
 * // [2, 4, 8, 30]
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const backoffFor = (failures: number): Duration.Duration =>
	Duration.millis(Math.min(30_000, 2_000 * 2 ** Math.min(Math.max(failures, 1) - 1, 4)))

// ============================================================================
// One push cycle, and a bounded drain
// ============================================================================

/**
 * What one push cycle did.
 *
 * @since 0.1.0
 * @experimental
 */
export type PushCycle =
	/** Nothing anywhere is eligible right now. */
	| { readonly _tag: "Idle" }
	/** The hub settled at least one chain: admitted, refused or quarantined events. */
	| {
			readonly _tag: "Sent"
			readonly tier: PushBatch["tier"]
			readonly chains: number
			/** Events admitted (recorded `Synced`). */
			readonly acked: number
			/** Events refused (recorded `Refused`). */
			readonly refused: number
			/** Events quarantined (recorded `Quarantined`). */
			readonly quarantined: number
			/** Chains with a final verdict against them (refused or quarantined events). */
			readonly rejectedChains: number
			/** Chains the hub asked to send again later, or did not answer for. */
			readonly retryableChains: number
	  }
	/**
	 * The hub answered, but settled nothing: every chain is to be sent again
	 * later. `retryAfter` is the hub's own wait when it gave one (the longest
	 * of its `retryAfterMs`), else none and the caller backs off on its own
	 * schedule ({@link backoffFor}).
	 */
	| {
			readonly _tag: "Retry"
			readonly chains: number
			readonly retryAfter: Option.Option<Duration.Duration>
	  }
	/** No answer from the hub. Counts against no event. */
	| { readonly _tag: "Unreachable"; readonly message: string }
	/**
	 * The device's own store failed: the pending chains could not be read, or
	 * an outcome could not be recorded. Not idle: nothing is known about what
	 * is pending. Counts against no event.
	 */
	| { readonly _tag: "StorageFailed"; readonly message: string }

const idle: PushCycle = { _tag: "Idle" }

/** A handshake failure's message: the error's own, or its tag. */
const failureMessage = (error: HubCallError | StorageFailure): string =>
	"message" in error && typeof error.message === "string" && error.message.length > 0 ? error.message : error._tag

/**
 * How much one cycle may send, and the hub's chain budgets when the device
 * learned them from its handshake (version 9, #350; DR-22's defaults when
 * absent).
 *
 * @since 0.1.0
 * @experimental
 */
export type PushBudget = Pick<WorkerConfig, "batchSize" | "maxEventsPerBatch"> & {
	readonly chainBudgets?: ChainBudgets | undefined
}

/** The outcomes one chain's reply records, grouped so each is one atomic call. */
interface ChainOutcomes {
	readonly outcomes: ReadonlyArray<{ readonly ids: ReadonlyArray<string>; readonly outcome: SyncOutcome }>
	readonly acked: number
	readonly refused: number
	readonly quarantined: number
	/** The chain is to be sent again: a retryable error, or no reply. */
	readonly retry: boolean
	/** The hub's wait for a retryable error, when it gave one. */
	readonly retryAfterMs: number | undefined
}

const retryAfterOf = (error: SyncError): number | undefined =>
	error._tag === "DependencyPending" && error.retryAfterMs !== undefined && error.retryAfterMs > 0
		? error.retryAfterMs
		: undefined

/**
 * What a reply records. The hub's per-event verdicts decide: `admitted`
 * events are `Synced` with the chain's token (and the hub's flag on them, when
 * it gave one), `refused` and `quarantined`
 * ones are recorded with their reason (the verdict's own, else the chain
 * error's tag). A chain-level error with no verdicts is retryable (the events
 * are neither admitted nor refused: nothing is recorded, they are sent again)
 * or final, when every event of the chain is `Refused` for the error's tag (a
 * chain too large to send).
 */
const outcomesOf = (chain: EventChain, reply: ChainReply | undefined): ChainOutcomes => {
	// No reply for a chain: not evidence against it; it is offered again.
	if (reply === undefined) {
		return { outcomes: [], acked: 0, refused: 0, quarantined: 0, retry: true, retryAfterMs: undefined }
	}
	const error = reply.error
	if (reply.verdicts.length === 0 && error !== undefined) {
		// A retryable error (the hub's own transient failure, a dependency
		// still in flight) is not evidence against the events. Striking it
		// would park good data during a hub incident.
		if (isRetryable(error)) {
			return { outcomes: [], acked: 0, refused: 0, quarantined: 0, retry: true, retryAfterMs: retryAfterOf(error) }
		}
		const ids = chain.events.map((e) => String(e.id))
		return {
			outcomes: [{ ids, outcome: { _tag: "Refused", reason: error._tag } }],
			acked: 0,
			refused: ids.length,
			quarantined: 0,
			retry: false,
			retryAfterMs: undefined,
		}
	}
	const fallback = error?._tag ?? "unspecified"
	const groups = new Map<string, { ids: Array<string>; outcome: SyncOutcome }>()
	let acked = 0
	let refused = 0
	let quarantined = 0
	for (const v of reply.verdicts) {
		const outcome: SyncOutcome =
			v.verdict === "admitted"
				? { _tag: "Synced", token: reply.token, ...(v.flag === undefined ? {} : { flag: v.flag }) }
				: { _tag: v.verdict === "refused" ? "Refused" : "Quarantined", reason: v.reason ?? fallback }
		if (v.verdict === "admitted") acked += 1
		else if (v.verdict === "refused") refused += 1
		else quarantined += 1
		const key = outcome._tag === "Synced" ? `Synced\u0000${outcome.flag ?? ""}` : `${outcome._tag}\u0000${outcome.reason}`
		const group = groups.get(key) ?? { ids: [], outcome }
		group.ids.push(String(v.eventId))
		groups.set(key, group)
	}
	return { outcomes: [...groups.values()], acked, refused, quarantined, retry: false, retryAfterMs: undefined }
}

/**
 * Ask the scheduler for the next batch, send it, and record the verdicts.
 *
 * The one cycle both the in-app worker and the background drain run, so the
 * two cannot disagree about what "sent" means: which events get marked, and
 * which verdicts count against them.
 *
 * **Example** (One push cycle)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { PushWorker } from "@causalog/sync/device"
 *
 * // The scheduler's next batch, sent to the hub, its verdicts recorded on the device's store.
 * export const once = Effect.gen(function* () {
 *   const cycle = yield* PushWorker.pushOnce({ batchSize: 50, maxEventsPerBatch: 200 })
 *   if (cycle._tag === "Sent") yield* Effect.logInfo(`${cycle.acked} acknowledged from the ${cycle.tier} rung`)
 *   return cycle._tag // "Idle", "Sent", "Retry", "Unreachable" or "StorageFailed"
 * }) // Effect<…, never, SyncQueue | Hub | PushScheduler>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const pushOnce = (
	budget: PushBudget
): Effect.Effect<PushCycle, never, SyncQueue | Hub | PushScheduler> =>
	Effect.gen(function* () {
		const queue = yield* SyncQueue
		const hub = yield* Hub
		const scheduler = yield* PushScheduler

		// Ask the ladder what goes next: re-arbitrated every cycle, which is
		// what bounds preemption latency to one submit. A storage failure here
		// is a failure, not "nothing to send".
		const next = yield* scheduler
			.nextBatch(budget.batchSize, budget.maxEventsPerBatch, budget.chainBudgets)
			.pipe(Effect.result)
		if (next._tag === "Failure") {
			yield* Effect.logWarning(`[PushWorker] reading the pending chains failed: ${next.failure.message}`)
			return { _tag: "StorageFailed", message: next.failure.message } satisfies PushCycle
		}
		if (Option.isNone(next.success)) return idle

		const batch = next.success.value.chains

		yield* Effect.logDebug(
			`[PushWorker] submitting ${batch.length} chains from ${next.success.value.tier} (${next.success.value.source})`
		)
		const outcome = yield* hub.submit(batch).pipe(Effect.result)

		if (outcome._tag === "Failure") {
			return {
				_tag: "Unreachable",
				message: outcome.failure.message,
			} satisfies PushCycle
		}

		// The hub's watermark first (T51): on a new instance (a restore) it
		// offers events again, and the tokens below are that instance's.
		if (outcome.success.watermark !== undefined) {
			const noted = yield* recordWatermark(outcome.success.watermark).pipe(Effect.result)
			if (noted._tag === "Failure") {
				yield* Effect.logWarning(`[PushWorker] recording the hub's watermark failed: ${noted.failure.message}`)
				return { _tag: "StorageFailed", message: noted.failure.message } satisfies PushCycle
			}
		}

		// Pair the replies with the chains sent by `chainId`, never by position.
		const replies = new Map(outcome.success.results.map((reply) => [reply.chainId, reply] as const))
		const perChain = batch.map((chain) => outcomesOf(chain, replies.get(chain.chainId)))

		// Each outcome atomically; a failure to record is a storage failure,
		// and the events stay pending (they are sent again: the hub's answer
		// to a resent chain is the same).
		const recorded = yield* Effect.forEach(
			perChain.flatMap((c) => c.outcomes),
			({ ids, outcome }) => queue.recordSyncOutcome(ids, outcome),
			{ discard: true }
		).pipe(Effect.result)
		if (recorded._tag === "Failure") {
			yield* Effect.logWarning(`[PushWorker] recording sync outcomes failed: ${recorded.failure.message}`)
			return { _tag: "StorageFailed", message: recorded.failure.message } satisfies PushCycle
		}

		const sum = (f: (c: ChainOutcomes) => number) => perChain.reduce((n, c) => n + f(c), 0)
		const acked = sum((c) => c.acked)
		const refused = sum((c) => c.refused)
		const quarantined = sum((c) => c.quarantined)
		const retryableChains = perChain.filter((c) => c.retry).length
		const rejectedChains = perChain.filter((c) => c.refused + c.quarantined > 0).length

		yield* Effect.logDebug(
			`[PushWorker] batch result: ${acked} admitted, ${refused} refused, ${quarantined} quarantined, ${retryableChains} of ${batch.length} chains to retry`
		)

		// Nothing settled: sending the same chains straight back would spin.
		if (retryableChains === batch.length) {
			const waits = perChain.flatMap((c) => (c.retryAfterMs === undefined ? [] : [c.retryAfterMs]))
			return {
				_tag: "Retry",
				chains: batch.length,
				retryAfter: waits.length === 0 ? Option.none() : Option.some(Duration.millis(Math.max(...waits))),
			} satisfies PushCycle
		}

		return {
			_tag: "Sent",
			tier: next.success.value.tier,
			chains: batch.length,
			acked,
			refused,
			quarantined,
			rejectedChains,
			retryableChains,
		} satisfies PushCycle
	})

/**
 * Records a watermark the hub declared on the device's store, when the store
 * records watermarks (`SyncWatermark`: memory, key-value, SQLite); else
 * nothing. Returns how many events are pending again (a restore).
 */
const recordWatermark = (watermark: HubWatermark): Effect.Effect<number, StorageFailure> =>
	Effect.flatMap(Effect.serviceOption(SyncWatermark), (store) =>
		Option.isSome(store) ? store.value.recordWatermark(watermark) : Effect.succeed(0)
	)

/**
 * What {@link handshake} learned: the hub's answer, and how many events are pending again.
 *
 * @since 0.1.0
 * @experimental
 */
export interface HandshakeResult {
	readonly response: HandshakeResponse
	/** Synced events offered again because the hub is a new instance (a restore). */
	readonly reoffered: number
}

/**
 * Opens a session with the hub (`Handshake`) and records the hub's backup-safe
 * watermark on the device's store: a new hub instance (the hub was
 * restored from a backup) makes every synced event above the watermark last
 * recorded pending again, so the next push offers it and the hub takes what
 * it lacks. A hub that declares no watermark (protocol version 3) records
 * nothing.
 *
 * **Example** (Opening a session)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { SyncProtocol } from "@causalog/sync"
 * import { PushWorker } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * export const open = Effect.gen(function* () {
 *   const opened = yield* PushWorker.handshake(SyncProtocol.handshakeRequest(library, "front-desk-tablet"))
 *   // reoffered > 0: the hub was restored from a backup and is offered those events again
 *   return { hub: opened.response.hubInstance, reoffered: opened.reoffered }
 * }) // Effect<…, HubCallError | StorageFailure, Hub>
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const handshake = (
	request: HandshakeRequest
): Effect.Effect<HandshakeResult, HubCallError | StorageFailure, Hub> =>
	Effect.gen(function* () {
		const hub = yield* Hub
		const response = yield* hub.handshake(request)
		const reoffered =
			response.backupSafe === undefined
				? 0
				: yield* recordWatermark({ hubInstance: response.hubInstance, backupSafe: response.backupSafe })
		if (reoffered > 0)
			yield* Effect.logInfo(`[sync] hub ${response.hubInstance} is a new instance: offering ${reoffered} events again`)
		return { response, reoffered }
	})

/**
 * Why a drain stopped: nothing eligible (`DONE`), no answer from the hub,
 * the device's store failed, the hub asked for every chain to be sent again
 * later (`RETRY_LATER`), or the deadline passed.
 *
 * @since 0.1.0
 * @experimental
 */
export type DrainStop = "DONE" | "UNREACHABLE" | "STORAGE_FAILED" | "RETRY_LATER" | "DEADLINE"

/**
 * What {@link drainPending} did: its cycles, the chains the hub acknowledged, and why it stopped.
 *
 * @since 0.1.0
 * @experimental
 */
export interface DrainResult {
	readonly cycles: number
	readonly acked: number
	readonly stoppedBy: DrainStop
	/** The failure's message, for `UNREACHABLE` and `STORAGE_FAILED`. */
	readonly failure?: string
	/** The hub's wait, for `RETRY_LATER` when it gave one. */
	readonly retryAfter?: Duration.Duration
}

/**
 * Push cycles back to back until nothing is eligible, the hub stops answering,
 * the store fails, the hub defers everything, or the deadline passes: for a
 * caller with a fixed window, like an OS background task, rather than a
 * lifetime. `deadline` is an instant on the Effect clock; without one the
 * drain runs until one of the others stops it.
 *
 * The deadline is checked BEFORE each cycle, so a drain overruns it by at most
 * one submit: size the budget to what fits in the margin.
 *
 * **Example** (Pushing everything pending, after a handshake)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { SyncProtocol } from "@causalog/sync"
 * import { PushWorker } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * // The handshake first, so chains are split by the budgets this hub announces.
 * export const pushAll = PushWorker.drainPending({
 *   ...PushWorker.defaultConfig,
 *   handshake: SyncProtocol.handshakeRequest(library, "front-desk-tablet"),
 * }).pipe(Effect.map((drained) => `${drained.acked} acknowledged in ${drained.cycles} cycles: ${drained.stoppedBy}`))
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const drainPending = (
	options: PushBudget & {
		readonly deadline?: DateTime.Utc | undefined
		/**
		 * The handshake to send first ({@link handshake}); none when absent.
		 * The chain budgets its answer announces (version 9) replace
		 * `chainBudgets`; an answer without them leaves DR-22's defaults.
		 */
		readonly handshake?: HandshakeRequest | undefined
	}
): Effect.Effect<DrainResult, never, SyncQueue | Hub | PushScheduler> =>
	Effect.gen(function* () {
		let cycles = 0
		let acked = 0
		// The hub's chain budgets, when its handshake announces them (version 9, #350).
		let chainBudgets = options.chainBudgets
		if (options.handshake !== undefined) {
			const opened = yield* handshake(options.handshake).pipe(Effect.result)
			if (opened._tag === "Failure") {
				const failure = opened.failure
				return {
					cycles,
					acked,
					stoppedBy: isStorageFailure(failure) ? "STORAGE_FAILED" : "UNREACHABLE",
					failure: failureMessage(failure),
				} satisfies DrainResult
			}
			chainBudgets = opened.success.response.budgets
		}
		for (;;) {
			if (
				options.deadline !== undefined &&
				(yield* Clock.currentTimeMillis) >= DateTime.toEpochMillis(options.deadline)
			) {
				return { cycles, acked, stoppedBy: "DEADLINE" } satisfies DrainResult
			}
			const cycle = yield* pushOnce({ ...options, chainBudgets })
			cycles += 1
			switch (cycle._tag) {
				case "Idle":
					return { cycles, acked, stoppedBy: "DONE" } satisfies DrainResult
				case "Unreachable":
					return { cycles, acked, stoppedBy: "UNREACHABLE", failure: cycle.message } satisfies DrainResult
				case "StorageFailed":
					return { cycles, acked, stoppedBy: "STORAGE_FAILED", failure: cycle.message } satisfies DrainResult
				case "Retry":
					return {
						cycles,
						acked,
						stoppedBy: "RETRY_LATER",
						...(Option.isSome(cycle.retryAfter) ? { retryAfter: cycle.retryAfter.value } : {}),
					} satisfies DrainResult
				case "Sent":
					acked += cycle.acked
			}
		}
	})

/**
 * Layer that starts the sync worker on acquire and stops it on release.
 *
 * The worker is deliberately dumb: it asks the {@link PushScheduler} what to
 * send next, sends it, and marks the results. **All of the "what goes first"
 * judgement lives in the scheduler**, so "this delivery's scans, now" is a
 * request to the scheduler, never a change to the loop.
 *
 * `None` from the scheduler means nothing anywhere is eligible right now — not
 * that nothing is pending. With background backlog sync off, a device can idle
 * with work in hand until the deadline window opens.
 *
 * **Example** (A worker and the sync screen that follows it)
 *
 * ```ts
 * import { Effect, Layer, Stream, SubscriptionRef } from "effect"
 * import { SyncProtocol } from "@causalog/sync"
 * import { PushScheduler, PushWorker } from "@causalog/sync/device"
 * import { library } from "./library.js"
 *
 * export const worker = PushWorker.layer({
 *   ...PushWorker.defaultConfig,
 *   handshake: SyncProtocol.handshakeRequest(library, "front-desk-tablet"),
 * }).pipe(Layer.provide(PushScheduler.layer("front-desk-tablet"))) // Layer<PushWorker, never, SyncQueue | Hub>
 *
 * export const screen = Effect.flatMap(PushWorker.PushWorker, (pushes) =>
 *   Stream.runForEach(SubscriptionRef.changes(pushes.health), (h) => Effect.logInfo(h.failureKind ?? "in sync"))
 * )
 * ```
 *
 * @since 0.1.0
 * @experimental
 */
export const layer = (
	initialConfig: WorkerConfig = defaultConfig
): Layer.Layer<PushWorker, never, SyncQueue | Hub | PushScheduler> =>
	Layer.effect(
		PushWorker,
		Effect.gen(function* () {
			const configRef = yield* Ref.make<WorkerConfig>(initialConfig)
			const health = yield* SubscriptionRef.make(initialSyncHealth)
			// Consecutive cycles that failed or settled nothing, for backoff only.
			// Not in `health`: the UI cares when the outage started, not how many
			// times we knocked.
			const failures = yield* Ref.make(0)

			/** A failure: remember when the run began, and back off. */
			const failed = (kind: SyncFailureKind, message: string) =>
				Effect.gen(function* () {
					const now = yield* DateTime.now
					const n = yield* Ref.updateAndGet(failures, (k) => k + 1)
					yield* SubscriptionRef.update(health, (h) => healthFailed(h, kind, message, now))
					yield* Effect.logWarning(`[PushWorker] ${kind === "STORAGE_FAILED" ? "storage" : "submission"} failed (${n} in a row): ${message}`)
					yield* Effect.sleep(backoffFor(n))
				})

			/** The hub answered: the link works, whatever it said. */
			const contacted = Effect.gen(function* () {
				// Published on a transition, or when the contact stamp is stale,
				// not on every ack: each publish re-renders every sync token on
				// screen, and during a drain that was once per batch.
				const contactAt = yield* DateTime.now
				const previous = yield* SubscriptionRef.get(health)
				if (
					previous.failureKind !== undefined ||
					Option.isSome(previous.failingSince) ||
					Option.isSome(previous.lastFailure) ||
					Option.match(previous.lastContactAt, {
						onNone: () => true,
						onSome: (last) => Duration.toMillis(DateTime.distance(last, contactAt)) >= CONTACT_RESOLUTION_MS,
					})
				) {
					yield* SubscriptionRef.set(health, healthContacted(contactAt))
				}
			})

			// A session is opened (the handshake sent) before the first cycle and
			// after each outage, when the config names a handshake (T51).
			const sessionOpen = yield* Ref.make(false)
			// The chain budgets the session's handshake announced (version 9, #350); none: DR-22's defaults.
			const chainBudgets = yield* Ref.make<ChainBudgets | undefined>(undefined)

			const workerFiber = yield* Effect.gen(function* () {
				yield* Effect.logDebug("[PushWorker] started")

				return yield* Effect.forever(
					Effect.gen(function* () {
						const cfg = yield* Ref.get(configRef)
						if (cfg.handshake !== undefined && !(yield* Ref.get(sessionOpen))) {
							const opened = yield* handshake(cfg.handshake).pipe(Effect.result)
							if (opened._tag === "Failure") {
								const failure = opened.failure
								return yield* failed(
									isStorageFailure(failure) ? "STORAGE_FAILED" : "UNREACHABLE",
									failureMessage(failure)
								)
							}
							yield* Ref.set(chainBudgets, opened.success.response.budgets)
							yield* Ref.set(sessionOpen, true)
						}
						const cycle = yield* pushOnce({ ...cfg, chainBudgets: yield* Ref.get(chainBudgets) })

						switch (cycle._tag) {
							case "Idle": {
								yield* Ref.set(failures, 0)
								yield* Effect.sleep(cfg.idleInterval)
								return
							}
							// No answer from the hub, or the store failed: count against
							// nothing, remember when it began, and back off. Retrying
							// every 100 ms is a battery drain that tells nobody anything.
							case "Unreachable":
								yield* Ref.set(sessionOpen, false)
								return yield* failed("UNREACHABLE", cycle.message)
							case "StorageFailed":
								return yield* failed("STORAGE_FAILED", cycle.message)
							// The hub answered and deferred every chain: wait as long as
							// it asked, else back off, rather than resend at once.
							case "Retry": {
								yield* contacted
								const n = yield* Ref.updateAndGet(failures, (k) => k + 1)
								const wait = Option.getOrElse(cycle.retryAfter, () => backoffFor(n))
								yield* Effect.logDebug(
									`[PushWorker] hub deferred all ${cycle.chains} chains; retrying in ${Duration.format(wait)}`
								)
								yield* Effect.sleep(wait)
								return
							}
							case "Sent": {
								yield* Ref.set(failures, 0)
								yield* contacted
								// After a productive cycle, wait briefly then check for more
								yield* Effect.sleep(Duration.millis(100))
								return
							}
						}
					})
				)
			}).pipe(
				Effect.onExit((exit) => {
					if (exit._tag === "Success") {
						return Effect.logInfo(
							"[PushWorker] stopped (success — should not happen with Effect.forever)"
						)
					}
					const isInterrupted = Cause.hasInterruptsOnly(exit.cause)
					const pretty = Cause.pretty(exit.cause)
					return isInterrupted
						? Effect.logDebug(`[PushWorker] stopped (interrupted): ${pretty}`)
						: Effect.logWarning(`[PushWorker] stopped (error/defect): ${pretty}`)
				}),
				Effect.forkScoped
			)

			// Teardown is routine: every swap of the application's runtime does it,
			// and the swap is already told by the runtime's own log line. Debug.
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => workerFiber.pollUnsafe()).pipe(
					Effect.tap((exit) =>
						Effect.logDebug(
							`[PushWorker] finalizer: fiber status before interrupt = ${exit === undefined ? "running" : JSON.stringify(exit)}`
						)
					),
					Effect.flatMap(() => Fiber.interrupt(workerFiber)),
					Effect.tap(() => Effect.logDebug("[PushWorker] fiber interrupted via layer teardown"))
				)
			)

			return {
				health,
				updateConfig: (partial: Partial<WorkerConfig>) =>
					Ref.update(configRef, (current) => ({
						...current,
						...partial,
					})),

				getConfig: () => Ref.get(configRef),
			}
		})
	)
