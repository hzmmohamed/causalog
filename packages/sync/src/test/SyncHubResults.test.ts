/**
 * The hub's results (T12, PR122, `docs/spec/sync-protocol.md` §5): one per
 * chain in the request's order, each naming its chain; a resent chain is
 * acknowledged; a storage failure is a retryable result for that chain only,
 * never a defect.
 */
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Layer, Ref, Result, Schema as S } from "effect"
import * as Causalog from "causalog"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { WireChainSchema } from "../protocol/WireChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { PushSchedulerLive } from "../device/PushScheduler.js"
import { Sequenced } from "../../../causalog/src/StoreCapabilities.js"
import { PersistedStorageError } from "../../../causalog/src/StoreErrors.js"
import { pushOnce } from "../device/SyncClient.js"
import { Hub, HubUnreachable } from "../../../causalog/src/SyncPorts.js"
import { isRetryable } from "../protocol/SyncProtocol.js"
import { chainResult } from "../hub/SyncRpcServer.js"
import { SyncServer, SyncServerLive } from "../hub/SyncServer.js"
import { BOOK, libraryRegistry, MARY, seedLibrary } from "../../../causalog/src/test/libraryFixture.js"
import { pendingEvents } from "../../../causalog/src/test/pendingEvents.js"
import { inProcess } from "./hubInProcess.js"

import type { EventChain } from "../../../causalog/src/EventChain.js"
import type { ChainOutcome } from "../hub/SyncServer.js"

// ============================================================================
// Chains as a device sends them
// ============================================================================

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
const iso = DateTime.formatIso(at)
type WireId = ReturnType<typeof toWireEventId>

const event = (tag: string, payload: unknown, backlinks: Record<string, WireId> = {}) => ({
	id: toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks })),
	tag,
	payload,
	backlinks,
	occurredAt: iso,
})

const chainOf = (...events: ReadonlyArray<ReturnType<typeof event>>): EventChain =>
	S.decodeSync(WireChainSchema)({ chainId: crypto.randomUUID(), origin: "phone-1", createdAt: iso, events })

const member = event("MemberRegistered", MARY)
const book = event("BookAdded", BOOK)
const loan = event("BookLoaned", {}, { book: book.id, member: member.id })
const otherMember = event("MemberRegistered", { name: "Bob" })
/** An event whose id is not the hash of its content: refused for good. */
const forged = { ...event("MemberRegistered", { name: "Eve" }), id: otherMember.id }

const ids = (outcomes: ReadonlyArray<ChainOutcome>) => outcomes.map((o) => o.chain.chainId)
const tags = (outcomes: ReadonlyArray<ChainOutcome>) =>
	outcomes.map((o) => (Result.isSuccess(o.result) ? "admitted" : o.result.failure._tag))

// ============================================================================
// Hubs
// ============================================================================

/** A hub on a fresh memory store; `around` replaces services the hub reads. */
const hubLayer = <A = never>(around: Layer.Layer<A, never, EventStore | Sequenced> = Layer.empty as never) =>
	Layer.fresh(SyncServerLive).pipe(
		Layer.provide(around),
		Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry)))
	)

/** The hub's head read fails `times` times, after which it reads as the store's. */
const flakyHead = (times: number) =>
	Layer.effect(
		Sequenced,
		Effect.gen(function* () {
			const real = yield* Sequenced
			const left = yield* Ref.make(times)
			const current = Ref.modify(left, (n) => [n, Math.max(0, n - 1)] as const).pipe(
				Effect.flatMap((n) =>
					n > 0 ? Effect.fail(new PersistedStorageError({ message: "head read failed" })) : real.head.current
				)
			)
			return { ...real, head: { ...real.head, current } }
		})
	)

/** Every read of one event by id fails (the hub's external-backlink check). */
const failingReads = Layer.effect(
	EventStore,
	Effect.gen(function* () {
		const real = yield* EventStore
		return {
			...real,
			getById: (() =>
				Effect.fail(new PersistedStorageError({ message: "read failed" }))) as unknown as typeof real.getById,
		}
	})
)

// ============================================================================
// Tests
// ============================================================================

describe("hub results", () => {
	it.effect("answer in the request's order: a dependent chain listed first, a refused chain beside them", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const roots = chainOf(member, book)
			const loans = chainOf(loan) // depends on `roots`, listed before it
			const refused = chainOf(forged)

			const outcomes = yield* hub.processBatch({ chains: [loans, roots, refused], origin: "phone-1" })

			expect(ids(outcomes)).toEqual([loans.chainId, roots.chainId, refused.chainId])
			expect(tags(outcomes)).toEqual(["admitted", "admitted", "ChainValidationError"])
			const results = outcomes.map(chainResult)
			expect(results.map((r) => r.chainId)).toEqual([loans.chainId, roots.chainId, refused.chainId])
			expect(results[0]!.verdicts).toEqual([{ eventId: loan.id, verdict: "admitted" }])
			expect(results[1]!.verdicts.map((v) => v.verdict)).toEqual(["admitted", "admitted"])
			expect(results[1]!.token?.position).toBeDefined()
			expect(results[2]!.verdicts).toEqual([
				{ eventId: forged.id, verdict: "refused", reason: "ChainValidationError" },
			])
			expect(results[2]!.error?._tag).toBe("ChainValidationError")
		}).pipe(Effect.provide(hubLayer()))
	)

	it.effect("refuse an event per event: its chain's other events are admitted, its descendants in the submission follow it", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const forgedLoan = event("BookLoaned", {}, { book: book.id, member: forged.id })
			const roots = chainOf(forged, book)
			const loans = chainOf(forgedLoan)

			const outcomes = yield* hub.processBatch({ chains: [loans, roots], origin: "phone-1" })

			expect(ids(outcomes)).toEqual([loans.chainId, roots.chainId])
			expect(tags(outcomes)).toEqual(["ChainValidationError", "admitted"])
			const [loansResult, rootsResult] = outcomes.map(chainResult)
			expect(rootsResult!.verdicts).toEqual([
				{ eventId: forged.id, verdict: "refused", reason: "ChainValidationError" },
				{ eventId: book.id, verdict: "admitted" },
			])
			expect(rootsResult!.token?.position).toBeDefined()
			expect(rootsResult!.error?._tag).toBe("ChainValidationError")
			expect(loansResult!.verdicts).toEqual([
				{ eventId: forgedLoan.id, verdict: "refused", reason: "ChainValidationError" },
			])
			expect(yield* hub.holdsAll([book.id])).toBe(true)
			expect(yield* hub.holdsAll([forged.id])).toBe(false)
		}).pipe(Effect.provide(hubLayer()))
	)

	it.effect("acknowledge a resent chain with its events admitted", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const chain = chainOf(member, book, loan)
			yield* hub.processBatch({ chains: [chain], origin: "phone-1" })

			const [again] = yield* hub.processBatch({ chains: [chain], origin: "phone-1" })
			const result = chainResult(again!)

			expect(result.error).toBeUndefined()
			expect(result.verdicts.map((v) => v.verdict)).toEqual(["admitted", "admitted", "admitted"])
			expect(result.token).toBeDefined()
		}).pipe(Effect.provide(hubLayer()))
	)

	it.effect("refuse a second chain with the same id in one batch", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const first = chainOf(member)
			const outcomes = yield* hub.processBatch({
				chains: [first, { ...chainOf(otherMember), chainId: first.chainId }],
				origin: "phone-1",
			})
			expect(tags(outcomes)).toEqual(["admitted", "ChainValidationError"])
		}).pipe(Effect.provide(hubLayer()))
	)

	it.effect("a chain whose third event the store refuses stores none of it (SC01)", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const store = yield* EventStore
			yield* hub.processBatch({ chains: [chainOf(otherMember)], origin: "phone-1" })
			// `book` names a stored member, not a book: the store refuses the third event.
			const wrongTag = event("BookLoaned", {}, { book: otherMember.id, member: member.id })
			const [outcome] = yield* hub.processBatch({ chains: [chainOf(member, book, wrongTag)], origin: "phone-1" })
			expect(tags([outcome!])).toEqual(["BacklinkTagMismatchError"])
			expect(Result.isFailure(outcome!.result) && outcome!.result.failure).toMatchObject({
				eventId: wrongTag.id,
				backlinkKey: "book",
				targetId: otherMember.id,
			})
			for (const id of [member.id, book.id, wrongTag.id]) {
				const held = yield* store.getById(id as never).pipe(
					Effect.map(() => true),
					Effect.catchTag("EventNotFoundError", () => Effect.succeed(false))
				)
				expect(held, id).toBe(false)
			}
		}).pipe(Effect.provide(hubLayer()))
	)

	it.effect("a head read failing after the chain is stored: a retryable result for that chain, results for the others, no defect", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const store = yield* EventStore
			const first = chainOf(member, book)
			const second = chainOf(otherMember)

			const outcomes = yield* hub.processBatch({ chains: [first, second], origin: "phone-1" })

			expect(ids(outcomes)).toEqual([first.chainId, second.chainId])
			expect(tags(outcomes)).toEqual(["SyncPersistenceError", "admitted"])
			const failed = outcomes[0]!.result
			expect(Result.isFailure(failed) && isRetryable(failed.failure)).toBe(true)
			expect(chainResult(outcomes[0]!).verdicts).toEqual([]) // not processed: sent again
			// The events were stored; sent again, the chain is admitted.
			expect((yield* store.getById(member.id)).id).toBe(member.id)
			const [again] = yield* hub.processBatch({ chains: [first], origin: "phone-1" })
			expect(tags([again!])).toEqual(["admitted"])
		}).pipe(Effect.provide(hubLayer(flakyHead(1))))
	)

	it.effect("a storage failure while checking an external backlink is retryable, not a missing parent", () =>
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const seeded = yield* seedLibrary
			const ret = event("BookReturned", {}, { loan: toWireEventId(seeded.loan) })

			const [outcome] = yield* hub.processBatch({ chains: [chainOf(ret)], origin: "phone-1" })
			const result = outcome!.result

			expect(Result.isFailure(result)).toBe(true)
			if (Result.isFailure(result)) {
				expect(result.failure._tag).toBe("SyncPersistenceError")
				expect(isRetryable(result.failure)).toBe(true)
			}
		}).pipe(Effect.provide(hubLayer(failingReads)))
	)
})

describe("a device pushing to the hub", () => {
	/** Forwards to a real hub; the first answer is lost on the way back. */
	const lossySender = Layer.effect(
		Hub,
		Effect.gen(function* () {
			const hub = yield* SyncServer
			const calls = yield* Ref.make(0)
			return Hub.of({
				handshake: () => Effect.die("unused"),
				fetchEvent: () => Effect.die("unused"),
				fetchByFilter: () => Effect.die("unused"),
				fetchAliases: () => Effect.die("unused"),
				submit: (chains: ReadonlyArray<EventChain>) =>
					Effect.gen(function* () {
						const outcomes = yield* hub.processBatch({ chains: [...chains], origin: "phone-1" })
						if ((yield* Ref.getAndUpdate(calls, (n) => n + 1)) === 0) {
							return yield* new HubUnreachable({ message: "answer lost" })
						}
						return { results: outcomes.map(chainResult) }
					}),
			})
		})
	).pipe(Layer.provide(hubLayer()))

	it.effect("a re-submitted chain ends synced, not parked", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(libraryRegistry).add("member", {
					tag: "MemberRegistered",
					payload: MARY,
					backlinks: {},
				})
			)

			const lost = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
			expect(lost._tag).toBe("Unreachable")
			expect(yield* pendingEvents).toHaveLength(1)

			const resent = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })
			expect(resent).toMatchObject({ _tag: "Sent", acked: 1, rejectedChains: 0 })
			expect(yield* pendingEvents).toHaveLength(0)
		}).pipe(
			Effect.provide(
				Layer.mergeAll(PushSchedulerLive("device-1"), lossySender).pipe(
					Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry)))
				)
			)
		)
	)
})

describe("a hub whose store fails (#366)", () => {
	/** The hub's store, whose reads fail with `failure`. */
	const failingReads = (failure: unknown) =>
		Layer.effect(
			EventStore,
			Effect.map(EventStore, (store) => ({
				...store,
				getById: (() => Effect.fail(failure as never)) as never,
				query: (() => Effect.fail(failure as never)) as never,
			}))
		)

	/** A device's `FetchEvent` of `id`, through a hub in process whose store's reads fail with `failure`: its exit. */
	const fetchThrough = (failure: unknown, id: string) =>
		Effect.flatMap(Hub, (hub) => Effect.exit(hub.fetchEvent(id))).pipe(
			Effect.provide(inProcess().pipe(Layer.provide(hubLayer(failingReads(failure)))))
		)

	it.effect.fails("#366: a hub whose store is unreachable answers so, and the device waits", () =>
		Effect.gen(function* () {
			// @ts-expect-error #366: not built yet
			const unreachable = new Causalog.StorageUnreachable({ message: "connect ECONNREFUSED 10.0.0.5:5432" })
			// @ts-expect-error #366: not built yet
			const rejected = new Causalog.StorageRejected({ message: 'relation "events" does not exist' })

			const waits = yield* fetchThrough(unreachable, loan.id)
			expect(Exit.isFailure(waits)).toBe(true)
			if (Exit.isFailure(waits)) {
				expect(Cause.hasDies(waits.cause)).toBe(false)
				const error = Cause.squash(waits.cause)
				expect(error).toMatchObject({ _tag: "StorageUnreachable" })
				expect(error).not.toBeInstanceOf(HubUnreachable)
			}

			const refused = yield* fetchThrough(rejected, member.id)
			expect(Exit.isFailure(refused)).toBe(true)
			if (Exit.isFailure(refused)) {
				expect(Cause.squash(refused.cause)).not.toMatchObject({ _tag: "StorageRejected" })
				expect(Cause.pretty(refused.cause)).not.toContain("relation")
			}

			expect(Object.keys(yield* Effect.promise(() => import("../index.js")))).not.toContain(
				"MissingParentError"
			)
			expect(
				Object.keys(yield* Effect.promise(() => import("../../../causalog/src/sync-ports.js")))
			).not.toContain("MissingParentError")
		})
	)
})
