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
import { Actor } from "causalog"
import { DateTime, Duration, Effect, Layer, Option, Ref, Schema as S, SubscriptionRef } from "effect"
import { TestClock } from "effect/testing"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { PersistedStorageError } from "../../../causalog/src/StoreErrors.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"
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
import { ADMISSION_BUDGETS, handshakeRequest } from "../protocol/SyncProtocol.js"
import { SyncServerLive, layer as hubServer } from "../hub/SyncServer.js"
import { inProcess, stubHub } from "./hubInProcess.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"

import type { ChainReply, HubService } from "../../../causalog/src/SyncPorts.js"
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
			expect(health.failureKind).toBe("Storage")
			expect(health.lastFailure).toEqual(Option.some("disk I/O error"))
			expect(Option.map(health.failingSince, DateTime.toEpochMillis)).toEqual(Option.some(0))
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
			expect(health.failureKind).toBeUndefined()
			expect(Option.isNone(health.failingSince)).toBe(true)
			expect(Option.isNone(health.lastFailure)).toBe(true)
			expect(Option.isSome(health.lastContactAt)).toBe(true)
			expect(yield* pendingEvents).toHaveLength(0)
		}).pipe(Effect.provide(worker(realHub)))
	)
})

// ============================================================================
// #350: the hub's admission budgets, learned in the handshake
// ============================================================================

/** The deepest chain any test here appends: G1's 70. */
const DEEPEST = 70

/**
 * Steps, each backlinking the one before: the shape admission's chain budgets
 * count (DR-22). A tag cannot backlink itself, so step `k` is the tag
 * `Step<k>`, backlinking `Step<k - 1>`.
 */
const runs = Registry.define({
	Runs: Object.fromEntries(
		Array.from({ length: DEEPEST + 1 }, (_, k) => [
			`Step${k}`,
			{
				payload: { n: S.Number },
				...(k === 0 ? {} : { backlinks: { prev: `Step${k - 1}` } }),
				oneFactPer: ["n"],
				authoring: "device",
			},
		])
	) as never,
})

/** A draft whose keys are only known at run time. */
interface LooseDraft {
	readonly add: (key: string, spec: unknown) => LooseDraft
}

/**
 * Appends one connected causal chain of `events` events whose depth reaches
 * `depth` (at most {@link DEEPEST}): a spine of `depth + 1` steps, each
 * backlinking the one before, and the other events as leaves backlinking the
 * spine's first step. A store sends it as one chain while it is within the
 * default budgets.
 */
const appendChain = (events: number, depth: number) =>
	Effect.flatMap(EventStore, (store) => {
		let draft = DraftEventChain.create(runs) as unknown as LooseDraft
		for (let i = 0; i < events; i++) {
			draft =
				i === 0
					? draft.add("e0", { tag: "Step0", payload: { n: i }, backlinks: {} })
					: draft.add(`e${i}`, (ctx: { readonly refs: Record<string, unknown> }) => ({
							tag: `Step${i <= depth ? i : 1}`,
							payload: { n: i },
							backlinks: { prev: ctx.refs[i <= depth ? `e${i - 1}` : "e0"] },
						}))
		}
		return store.append(draft as never)
	})

/** The most in-chain ancestors on any path to an event of `chain` (as admission counts depth). */
const depthOf = (chain: EventChain): number => {
	const inChain = new Map(chain.events.map((event) => [String(event.id), event]))
	const memo = new Map<string, number>()
	const depth = (id: string): number => {
		const known = memo.get(id)
		if (known !== undefined) return known
		const parents = Object.values(inChain.get(id)!.backlinks)
			.map(String)
			.filter((parent) => inChain.has(parent))
		const found = Math.max(0, ...parents.map((parent) => depth(parent) + 1))
		memo.set(id, found)
		return found
	}
	return Math.max(0, ...chain.events.map((event) => depth(String(event.id))))
}

const runner = { actor: Actor.test(undefined, { principals: { account: "device-1" } }) as Actor.Value }

/**
 * A hub in process on its own store, its admission configured with `budgets`
 * (none: DR-22's defaults). Every chain submitted to it is pushed onto
 * `received`. With `answerAs`, its handshake answers as that protocol version
 * does, whatever the device presents.
 */
const hubOf = (options: {
	readonly budgets?: Partial<Admission.Budgets>
	readonly received: Array<EventChain>
	readonly answerAs?: number
}) =>
	Layer.effect(
		Hub,
		Effect.gen(function* () {
			const hub = yield* Hub
			return {
				...hub,
				handshake: (request) =>
					hub.handshake(options.answerAs === undefined ? request : { ...request, protocolVersion: options.answerAs }),
				submit: (chains) =>
					Effect.suspend(() => {
						options.received.push(...chains)
						return hub.submit(chains)
					}),
			} satisfies HubService
		})
	).pipe(
		Layer.provide(inProcess("device-1", runner)),
		Layer.provide(
			Layer.fresh(
				hubServer({
					admit: Admission.make(runs, {
						standing: () => Effect.succeed(Admission.everything),
						...(options.budgets === undefined ? {} : { budgets: options.budgets }),
					}),
					receive: Receive.everything,
					backupSafe: BackupSafe.atHead,
				})
			).pipe(Layer.provide(Layer.fresh(Memory.layer(runs))))
		)
	)

/** A device on its own memory store of {@link runs}, talking to `hub`. */
const runsDevice = (hub: Layer.Layer<Hub>) =>
	Layer.mergeAll(PushSchedulerLive("device-1"), hub).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(runs))))

/** A drain whose batch budget is no constraint here, so only the chain budgets shape what is sent. */
const drainRuns = (withHandshake: boolean) =>
	drainPending({
		batchSize: 10,
		maxEventsPerBatch: 10_000,
		deadline: Number.POSITIVE_INFINITY,
		...(withHandshake ? { handshake: handshakeRequest(runs, "device-1") } : {}),
	})

/** Each received chain as [events, depth]. */
const shapes = (received: ReadonlyArray<EventChain>) => received.map((chain) => [chain.events.length, depthOf(chain)])

/** The distinct events the hub received. */
const distinctEvents = (received: ReadonlyArray<EventChain>) =>
	new Set(received.flatMap((chain) => chain.events.map((event) => String(event.id)))).size

/**
 * Appends a chain of `events` events reaching `depth`, drains it once to a hub
 * whose budgets are `budgets`, and checks every event was admitted within them.
 */
const splitsWithin = (options: {
	readonly budgets: { readonly chainEvents: number; readonly chainDepth: number }
	readonly configured: boolean
	readonly events: number
	readonly depth: number
	readonly withHandshake: boolean
	readonly answerAs?: number
}) =>
	Effect.gen(function* () {
		const received: Array<EventChain> = []
		yield* Effect.gen(function* () {
			yield* appendChain(options.events, options.depth)
			const drained = yield* drainRuns(options.withHandshake)

			expect(drained).toMatchObject({ stoppedBy: "DONE", acked: options.events })
			expect(yield* pendingEvents).toHaveLength(0)
			expect(distinctEvents(received)).toBe(options.events)
			expect(
				shapes(received).filter(([events, depth]) => events! > options.budgets.chainEvents || depth! > options.budgets.chainDepth)
			).toEqual([])
		}).pipe(
			Effect.provide(
				runsDevice(
					hubOf({
						received,
						...(options.configured ? { budgets: options.budgets } : {}),
						...(options.answerAs === undefined ? {} : { answerAs: options.answerAs }),
					})
				)
			)
		)
	})

describe("#350: the hub's admission budgets", () => {
	it.effect("#350: a device splits chains by the budgets the hub announces, below the defaults", () =>
		splitsWithin({
			budgets: { chainEvents: 50, chainDepth: 8 },
			configured: true,
			events: 120,
			depth: 20,
			withHandshake: true,
		})
	)

	it.effect("#350: a second hub with other budgets is split by its own", () =>
		splitsWithin({
			budgets: { chainEvents: 7, chainDepth: 3 },
			configured: true,
			events: 30,
			depth: 10,
			withHandshake: true,
		})
	)

	it.effect("#350: a device that learns no budgets splits by the defaults", () =>
		Effect.gen(function* () {
			const defaults = { chainEvents: ADMISSION_BUDGETS.chainEvents, chainDepth: ADMISSION_BUDGETS.chainDepth }
			expect(defaults).toEqual({ chainEvents: 2_000, chainDepth: 64 })
			// No handshake at all.
			yield* splitsWithin({ budgets: defaults, configured: false, events: 100, depth: 70, withHandshake: false })
			// A handshake answered as version 8 answers it: no budgets in it.
			yield* splitsWithin({
				budgets: defaults,
				configured: false,
				events: 100,
				depth: 70,
				withHandshake: true,
				answerAs: 8,
			})
		})
	)
})
