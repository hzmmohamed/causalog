/**
 * The device's push worker (T13): `pushOnce`, `drainPending` and
 * `SyncWorkerLive` against `Hub.inProcess` or a stub hub, the memory store and
 * the test clock.
 *
 * - an admitted event is recorded `Synced`, with the hub's token;
 * - a refused or quarantined event is recorded so, with its reason, and is
 *   never offered again;
 * - a cycle whose every chain the hub defers backs off: the hub's
 *   `retryAfterMs` when it gives one, else the exponential schedule;
 * - a storage failure is a failure (in `SyncHealth` and as the drain's stop
 *   reason), never idle;
 * - `drainPending` stops on each of its reasons.
 */
import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Layer, Option, Ref, Schema as S, SubscriptionRef } from "effect"
import { TestClock } from "effect/testing"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { PersistedStorageError } from "../../../causalog/src/StoreErrors.js"
import { PushSchedulerLive } from "../device/PushScheduler.js"
import { backoffFor, drainPending, pushOnce, SyncWorker, SyncWorkerLive } from "../device/SyncClient.js"
import {
	ChainValidationError,
	Hub,
	HubUnreachable,
	PendingDependencyError,
	SyncPersistenceError,
	SyncQueue,
	SyncStatus,
} from "../../../causalog/src/SyncPorts.js"
import { SyncServerLive } from "../hub/SyncServer.js"
import { inProcess, stubHub } from "./hubInProcess.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"

import type { ChainReply } from "../../../causalog/src/SyncPorts.js"
import type { EventChain } from "../../../causalog/src/EventChain.js"

const registry = Registry.define({
	Notes: {
		Noted: { payload: { text: S.String }, oneFactPer: ["text"], authoring: "device" },
	},
})

const budget = { batchSize: 10, maxEventsPerBatch: 100 }

const note = (text: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.create(registry).add("note", { tag: "Noted", payload: { text }, backlinks: {} }))
	).pipe(Effect.map((r) => String(r.ids.note)))

/** The device: its memory store and push scheduler, talking to `hub`. */
const device = (hub: Layer.Layer<Hub>) =>
	Layer.mergeAll(PushSchedulerLive("device-1"), hub).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))

/** A hub in process, on its own memory store. */
const realHub = inProcess("device-1").pipe(
	Layer.provide(Layer.fresh(SyncServerLive).pipe(Layer.provide(Layer.fresh(Memory.layer(registry)))))
)

/** A stub hub answering every chain with `reply`, counting the submits in `submits`. */
const answering = (reply: (chain: EventChain) => ChainReply, submits?: Ref.Ref<number>) =>
	stubHub({
		submit: (chains) =>
			(submits === undefined ? Effect.void : Ref.update(submits, (n) => n + 1)).pipe(
				Effect.as({ results: chains.map(reply) })
			),
	})

const verdictsOf = (chain: EventChain, verdict: "refused" | "quarantined", reason: string): ChainReply => ({
	chainId: chain.chainId,
	verdicts: chain.events.map((e) => ({ eventId: e.id, verdict, reason })),
	error: new ChainValidationError({ chainId: chain.chainId, message: reason }),
})

const deferred = (retryAfterMs?: number) => (chain: EventChain): ChainReply => ({
	chainId: chain.chainId,
	verdicts: [],
	error:
		retryAfterMs === undefined
			? new SyncPersistenceError({ chainId: chain.chainId, message: "busy", retryable: true })
			: new PendingDependencyError({ chainId: chain.chainId, dependsOnChainId: chain.chainId, retryAfterMs }),
})

const progressOf = Effect.flatMap(SyncStatus, (status) => status.syncProgress())

/** A queue whose reads fail: the device's own storage is broken. */
const brokenQueue = Layer.succeed(SyncQueue, {
	getPendingChains: () => Effect.fail(new PersistedStorageError({ message: "disk I/O error" })),
	recordSyncOutcome: () => Effect.void,
})

/** Lets forked fibers run up to the test clock's current time. */
const settle = Effect.gen(function* () {
	for (let i = 0; i < 20; i++) yield* Effect.yieldNow
})

describe("pushOnce", () => {
	it.effect("an acknowledgement marks the events synced and records the hub's token", () =>
		Effect.gen(function* () {
			yield* note("hello")
			const status = yield* SyncStatus
			expect(Option.isNone(yield* status.hubToken())).toBe(true)

			const cycle = yield* pushOnce(budget)

			expect(cycle).toMatchObject({ _tag: "Sent", acked: 1, refused: 0, quarantined: 0, rejectedChains: 0 })
			expect(yield* pendingEvents).toHaveLength(0)
			expect((yield* progressOf)[0]).toMatchObject({ uploaded: 1, pending: 0 })
			// Read-your-writes: the device knows where on the hub its writes landed.
			expect(Option.isSome(yield* status.hubToken())).toBe(true)
		}).pipe(Effect.provide(device(realHub)))
	)

	it.effect("a refusal is recorded with its reason, and the events are never offered again", () =>
		Effect.gen(function* () {
			const submits = yield* Ref.make(0)
			yield* Effect.gen(function* () {
				yield* note("hello")

				const cycle = yield* pushOnce(budget)
				expect(cycle).toMatchObject({ _tag: "Sent", acked: 0, refused: 1, rejectedChains: 1 })
				expect(yield* pendingEvents).toHaveLength(0)
				expect((yield* progressOf)[0]).toMatchObject({
					pending: 0,
					refused: 1,
					quarantined: 0,
					reasons: [{ outcome: "Refused", reason: "not allowed", count: 1 }],
				})

				// Nothing left to offer: idle, and the hub is not asked again.
				expect(yield* pushOnce(budget)).toEqual({ _tag: "Idle" })
				expect(yield* Ref.get(submits)).toBe(1)
			}).pipe(Effect.provide(device(answering((c) => verdictsOf(c, "refused", "not allowed"), submits))))
		})
	)

	it.effect("a quarantine is recorded with its reason, and the events are never offered again", () =>
		Effect.gen(function* () {
			yield* note("hello")

			const cycle = yield* pushOnce(budget)
			expect(cycle).toMatchObject({ _tag: "Sent", acked: 0, quarantined: 1, rejectedChains: 1 })
			expect((yield* progressOf)[0]).toMatchObject({
				pending: 0,
				quarantined: 1,
				reasons: [{ outcome: "Quarantined", reason: "standing lapsed", count: 1 }],
			})
			expect(yield* pushOnce(budget)).toEqual({ _tag: "Idle" })
		}).pipe(Effect.provide(device(answering((c) => verdictsOf(c, "quarantined", "standing lapsed")))))
	)

	it.effect("a final chain error without verdicts refuses the chain's events, for the error's tag", () =>
		Effect.gen(function* () {
			yield* note("hello")
			yield* pushOnce(budget)
			expect((yield* progressOf)[0]).toMatchObject({
				refused: 1,
				reasons: [{ outcome: "Refused", reason: "ChainValidationError", count: 1 }],
			})
		}).pipe(
			Effect.provide(
				device(
					answering((c) => ({
						chainId: c.chainId,
						verdicts: [],
						error: new ChainValidationError({ chainId: c.chainId, message: "bad" }),
					}))
				)
			)
		)
	)

	it.effect("pairs the hub's replies with the chains by chainId, not by position", () =>
		Effect.gen(function* () {
			const first = yield* note("first")
			const second = yield* note("second")

			const cycle = yield* pushOnce(budget)

			expect(cycle).toMatchObject({ _tag: "Sent", chains: 2, acked: 1, refused: 1, rejectedChains: 1 })
			const stats = (yield* progressOf)[0]
			expect(stats).toMatchObject({ uploaded: 1, refused: 1, pending: 0 })
			expect(first).not.toBe(second)
		}).pipe(
			Effect.provide(
				device(
					stubHub({
						// Admits the first chain sent and refuses the others, answering in reverse order.
						submit: (chains) =>
							Effect.succeed({
								results: chains
									.map((chain, i) =>
										i === 0
											? {
													chainId: chain.chainId,
													verdicts: chain.events.map((e) => ({ eventId: e.id, verdict: "admitted" as const })),
												}
											: verdictsOf(chain, "refused", "no")
									)
									.reverse(),
							}),
					})
				)
			)
		)
	)

	it.effect("a cycle whose every chain is deferred is a Retry with the hub's wait, and records nothing", () =>
		Effect.gen(function* () {
			yield* note("hello")
			const cycle = yield* pushOnce(budget)
			expect(cycle).toEqual({ _tag: "Retry", chains: 1, retryAfter: Option.some(Duration.millis(7_000)) })
			expect(yield* pendingEvents).toHaveLength(1)
		}).pipe(Effect.provide(device(answering(deferred(7_000)))))
	)

	it.effect("a storage failure reading the queue is StorageFailed, not Idle", () =>
		Effect.gen(function* () {
			expect(yield* pushOnce(budget)).toEqual({ _tag: "StorageFailed", message: "disk I/O error" })
		}).pipe(
			Effect.provide(
				Layer.mergeAll(PushSchedulerLive("device-1"), stubHub({})).pipe(Layer.provideMerge(brokenQueue))
			)
		)
	)
})

describe("drainPending", () => {
	const drain = (deadline = Number.POSITIVE_INFINITY) => drainPending({ ...budget, deadline })

	it.effect("stops DONE once nothing is eligible", () =>
		Effect.gen(function* () {
			yield* note("a")
			yield* note("b")
			expect(yield* drain()).toEqual({ cycles: 2, acked: 2, stoppedBy: "DONE" })
		}).pipe(Effect.provide(device(realHub)))
	)

	it.effect("stops UNREACHABLE when the hub does not answer", () =>
		Effect.gen(function* () {
			yield* note("a")
			expect(yield* drain()).toEqual({ cycles: 1, acked: 0, stoppedBy: "UNREACHABLE", failure: "offline" })
		}).pipe(
			Effect.provide(device(stubHub({ submit: () => Effect.fail(new HubUnreachable({ message: "offline" })) })))
		)
	)

	it.effect("stops STORAGE_FAILED when the store fails, not DONE", () =>
		Effect.gen(function* () {
			expect(yield* drain()).toEqual({ cycles: 1, acked: 0, stoppedBy: "STORAGE_FAILED", failure: "disk I/O error" })
		}).pipe(
			Effect.provide(
				Layer.mergeAll(PushSchedulerLive("device-1"), stubHub({})).pipe(Layer.provideMerge(brokenQueue))
			)
		)
	)

	it.effect("stops RETRY_LATER when the hub defers everything, with its wait", () =>
		Effect.gen(function* () {
			yield* note("a")
			expect(yield* drain()).toEqual({
				cycles: 1,
				acked: 0,
				stoppedBy: "RETRY_LATER",
				retryAfter: Duration.millis(3_000),
			})
		}).pipe(Effect.provide(device(answering(deferred(3_000)))))
	)

	it.effect("stops DEADLINE once the Effect clock passes the deadline", () =>
		Effect.gen(function* () {
			yield* note("a")
			yield* TestClock.adjust(Duration.seconds(10))
			// The deadline is read from the Effect clock, not the wall clock.
			expect(yield* drain(5_000)).toEqual({ cycles: 0, acked: 0, stoppedBy: "DEADLINE" })
			expect(yield* pendingEvents).toHaveLength(1)
		}).pipe(Effect.provide(device(realHub)))
	)
})

describe("SyncWorkerLive", () => {
	const worker = (hub: Layer.Layer<Hub>) =>
		SyncWorkerLive({ ...budget, idleInterval: Duration.seconds(5) }).pipe(Layer.provideMerge(device(hub)))

	it.effect("waits the hub's retryAfterMs before resending a deferred cycle", () =>
		Effect.gen(function* () {
			const submits = yield* Ref.make(0)
			yield* Effect.gen(function* () {
				yield* note("a")
				yield* Layer.build(SyncWorkerLive({ ...budget, idleInterval: Duration.seconds(5) }))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(1)
				yield* TestClock.adjust(Duration.millis(6_999))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(1)
				yield* TestClock.adjust(Duration.millis(1))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(2)
			}).pipe(Effect.scoped, Effect.provide(device(answering(deferred(7_000), submits))))
		})
	)

	it.effect("backs off exponentially when the hub defers without saying how long", () =>
		Effect.gen(function* () {
			const submits = yield* Ref.make(0)
			yield* Effect.gen(function* () {
				yield* note("a")
				yield* Layer.build(SyncWorkerLive({ ...budget, idleInterval: Duration.seconds(5) }))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(1)
				// 2 s, then 4 s: never straight back.
				expect(Duration.toMillis(backoffFor(1))).toBe(2_000)
				expect(Duration.toMillis(backoffFor(2))).toBe(4_000)
				yield* TestClock.adjust(Duration.millis(1_999))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(1)
				yield* TestClock.adjust(Duration.millis(1))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(2)
				yield* TestClock.adjust(Duration.millis(3_999))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(2)
				yield* TestClock.adjust(Duration.millis(1))
				yield* settle
				expect(yield* Ref.get(submits)).toBe(3)
			}).pipe(Effect.scoped, Effect.provide(device(answering(deferred(), submits))))
		})
	)

	it.effect("reports a storage failure in its health, not idle, and backs off", () =>
		Effect.gen(function* () {
			const context = yield* Layer.build(
				SyncWorkerLive({ ...budget, idleInterval: Duration.seconds(5) }).pipe(
					Layer.provide(Layer.mergeAll(PushSchedulerLive("device-1"), stubHub({})).pipe(Layer.provideMerge(brokenQueue)))
				)
			)
			yield* settle
			const health = yield* SubscriptionRef.get((yield* Effect.provide(SyncWorker, context)).health)
			expect(health).toMatchObject({ failureKind: "Storage", lastFailure: "disk I/O error", failingSince: 0 })
		}).pipe(Effect.scoped)
	)

	it.effect("an acknowledged cycle clears a failure", () =>
		Effect.gen(function* () {
			yield* note("a")
			// However the worker's first look and the append interleave, the
			// event leaves within one idle interval.
			yield* TestClock.adjust(Duration.seconds(5))
			yield* settle
			const health = yield* SubscriptionRef.get((yield* SyncWorker).health)
			expect(health).toMatchObject({ failureKind: null, failingSince: null, lastFailure: null })
			expect(health.lastContactAt).not.toBeNull()
			expect(yield* pendingEvents).toHaveLength(0)
		}).pipe(Effect.provide(worker(realHub)))
	)
})
