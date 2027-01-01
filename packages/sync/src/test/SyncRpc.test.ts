import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Option, Result, Layer, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { WireChainSchema } from "../protocol/WireChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { decodePosition, PositionFromAnotherInstance } from "../../../causalog/src/Position.js"
import type { Position } from "../../../causalog/src/Position.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { layerCredentialsClient, layerProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import type { Actor } from "../../../causalog/src/index.js"
import { TestAuth, TestAuthClient, testAuthClient } from "./testAuthentication.js"
import { layer as rpcHandlers } from "../hub/SyncRpcServer.js"
import { SyncServer } from "../hub/SyncServer.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Sync from "../hub/Hub.js"
import { libraryRegistry, MARY, seedLibrary } from "../../../causalog/src/test/libraryFixture.js"
import { QuarantineStore, SyncInbox } from "../../../causalog/src/SyncPorts.js"
import * as HubClient from "../protocol/HubClient.js"
import { isRetryable, SubmitBatchResponseSchema } from "../protocol/SyncProtocol.js"
import { StorageBusy, StorageRejected, StorageUnreachable } from "../../../causalog/src/StoreErrors.js"
import { trustedServer } from "./trustedServer.js"

// ============================================================================
// Layer Factories
// ============================================================================

/**
 * Creates a layer providing EventStore + SyncServer + RPC handlers,
 * all backed by a fresh in-memory SQLite database.
 */
/**
 * A hub authenticating with the test provider, and a device client sending
 * `token` (the provider's device token by default) and speaking `version`
 * (this code's by default).
 */
const makeRpcTestLayer = (version?: number, token?: string) => {
	const eventStoreLayer = Memory.layer(libraryRegistry)
	const syncServerLayer = trustedServer.pipe(Layer.provideMerge(eventStoreLayer))
	return rpcHandlers.pipe(
		Layer.provideMerge(syncServerLayer),
		Layer.provideMerge(TestAuth),
		Layer.provideMerge(testAuthClient(token)),
		Layer.provideMerge(version === undefined ? layerProtocolClient() : layerProtocolClient(version))
	)
}

/** The return of the seeded loan, as a device sends it: an event the hub does not hold yet. */
const returnChain = (ids: { readonly loan: Parameters<typeof toWireEventId>[0] }, now: DateTime.Utc) => {
	const backlinks = { loan: toWireEventId(ids.loan) }
	const id = toWireEventId(hashEvent({ tag: "BookReturned", payload: {}, occurredAt: now, backlinks }))
	return S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "test-device",
		createdAt: DateTime.formatIso(now),
		events: [{ id, tag: "BookReturned", payload: {}, backlinks, occurredAt: DateTime.formatIso(now) }],
	})
}

// ============================================================================
// Tests
// ============================================================================

describe("EventSyncRpcs — RPC contract tests", () => {
	it.layer(makeRpcTestLayer())("SubmitBatch", (it) => {
		it.effect("should accept a valid batch and return ACKs", () =>
			Effect.gen(function* () {
				const ids = yield* seedLibrary

				const now = yield* DateTime.now
				const loanEventId = toWireEventId(
					hashEvent({
						tag: "BookLoaned",
						payload: {},
						occurredAt: now,
						backlinks: { book: ids.book, member: ids.member },
					})
				)
				const decodeChain = S.decodeSync(WireChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					origin: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: loanEventId,
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ids.book, member: ids.member },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.SubmitBatch({
					chains: [chain],
					origin: "test-device",
				})

				const results = response.results
				expect(results.length).toBe(1)
				expect(results[0]?.chainId).toBe(chain.chainId)
				expect(results[0]?.verdicts).toEqual([{ eventId: loanEventId, verdict: "admitted" }])
				expect(results[0]?.token?.position).toBeDefined()
				expect(results[0]?.error).toBeUndefined()
			}).pipe(Effect.scoped)
		)

		it.effect("acknowledges a resent chain: its events are admitted", () =>
			Effect.gen(function* () {
				const ids = yield* seedLibrary

				const now = yield* DateTime.now
				const dupeLoanId = toWireEventId(
					hashEvent({
						tag: "BookLoaned",
						payload: {},
						occurredAt: now,
						backlinks: { book: ids.book, member: ids.member },
					})
				)
				const decodeChain = S.decodeSync(WireChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					origin: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: dupeLoanId,
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ids.book, member: ids.member },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				// First submission succeeds
				const first = yield* client.SubmitBatch({
					chains: [chain],
					origin: "test-device",
				})
				expect(first.results[0]?.error).toBeUndefined()

				// The same chain again: acknowledged, not refused
				const second = yield* client.SubmitBatch({
					chains: [chain],
					origin: "test-device",
				})
				expect(second.results[0]?.error).toBeUndefined()
				expect(second.results[0]?.verdicts).toEqual([{ eventId: dupeLoanId, verdict: "admitted" }])
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer())("FetchEvent", (it) => {
		it.effect("should fetch an existing event by ID", () =>
			Effect.gen(function* () {
				const ids = yield* seedLibrary

				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.FetchEvent({
					eventId: toWireEventId(ids.member),
				})

				expect(response.tag).toBe("MemberRegistered")
				expect(response.payload).toEqual(MARY)
			}).pipe(Effect.scoped)
		)

		it.effect("should fail with EventNotFound for missing event", () =>
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				// A validly-shaped content address that was never appended.
				const missingId = toWireEventId(
					hashEvent({
						tag: "MemberRegistered",
						payload: { name: "Nonexistent" },
						occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
						backlinks: {},
					})
				)
				const result = yield* client.FetchEvent({ eventId: missingId }).pipe(Effect.result)

				expect(Result.isFailure(result)).toBe(true)
				if (Result.isFailure(result)) {
					expect(result.failure._tag).toBe("EventNotFound")
				}
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer())("FetchAliases", (it) => {
		it.effect("answers the hub's alias-map version and no rewrites on a store that holds none", () =>
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				expect(yield* client.FetchAliases({ after: 0 })).toEqual({ version: 0, rewrites: [] })
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer(10))("IsProcessed at version 10", (it) => {
		it.effect("is refused: the RPC ends at version 1", () =>
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const error = yield* client.IsProcessed({ chainId: crypto.randomUUID() }).pipe(Effect.flip)
				expect(error).toMatchObject({ _tag: "ProtocolTooNew", maximum: 1 })
			}).pipe(Effect.scoped)
		)
	})
})

describe("EventSyncRpcs — a version 9 device (left the window at version 10)", () => {
	it.layer(makeRpcTestLayer(9))("SubmitBatch", (it) => {
		it.effect("is refused: ProtocolTooOld with the window's minimum, 10", () =>
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const error = yield* client.SubmitBatch({ chains: [], origin: "test-device" }).pipe(Effect.flip)
				expect(error).toMatchObject({ _tag: "ProtocolTooOld", minimum: 10 })
			}).pipe(Effect.scoped)
		)
	})
})

// ============================================================================
// A hub whose store fails: the wire carries what the device can do about it
// ============================================================================

/**
 * A hub over RPC whose store's reads fail with `failure`, and a device client
 * speaking this code's version.
 */
const makeFailingStoreRpcLayer = (failure: unknown) => {
	const failingReads = Layer.effect(
		EventStore,
		Effect.map(EventStore, (store) => ({
			...store,
			getById: (() => Effect.fail(failure as never)) as never,
			findById: (() => Effect.fail(failure as never)) as never,
			query: (() => Stream.fail(failure as never)) as never,
			queryEncoded: (() => Stream.fail(failure as never)) as never,
		}))
	)
	return rpcHandlers.pipe(
		Layer.provideMerge(
			Layer.fresh(trustedServer).pipe(
				Layer.provide(failingReads),
				Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry)))
			)
		),
		Layer.provideMerge(TestAuth),
		Layer.provideMerge(TestAuthClient),
		Layer.provideMerge(layerProtocolClient())
	)
}

/** A validly shaped content address that was never appended. */
const neverAppended = toWireEventId(
	hashEvent({
		tag: "MemberRegistered",
		payload: { name: "Nobody" },
		occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
		backlinks: {},
	})
)

describe("EventSyncRpcs — a hub whose store fails", () => {
	for (const failure of [
		new StorageUnreachable({ message: "connect ECONNREFUSED 10.0.0.5:5432" }),
		new StorageBusy({ message: "deadlock detected", code: "40P01" }),
	]) {
		it.effect(`answers FetchEvent and FetchByFilter with ${failure._tag}, without the store's message`, () =>
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const fetched = yield* client.FetchEvent({ eventId: neverAppended }).pipe(Effect.flip)
				expect(fetched._tag).toBe(failure._tag)
				expect(fetched.message).not.toBe(failure.message)
				const paged = yield* client
					.FetchByFilter({
						filters: [{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }],
						limit: 10,
					})
					.pipe(Effect.flip)
				expect(paged._tag).toBe(failure._tag)
			}).pipe(Effect.scoped, Effect.provide(makeFailingStoreRpcLayer(failure)))
		)
	}

	it.effect("answers a statement its store rejected as a defect, with none of the statement's text", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(EventSyncRpcs)
			const exit = yield* Effect.exit(client.FetchEvent({ eventId: neverAppended }))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.hasFails(exit.cause)).toBe(false)
				expect(Cause.pretty(exit.cause)).not.toContain("relation")
			}
		}).pipe(
			Effect.scoped,
			Effect.provide(
				makeFailingStoreRpcLayer(new StorageRejected({ message: 'relation "events" does not exist' }))
			)
		)
	)
})

// ============================================================================
// Sync.layerHub: the hub judges each caller by the application's functions (SEC04)
// ============================================================================

/**
 * A stand-in for the application's functions: the caller's standing leaves
 * out loans (so a chain backlinking one is refused), `receive` hides loans,
 * and both record which actor they were asked for.
 */
const judgedActors: Array<string> = []
const accountOf = (actor: Actor.Value) => `${actor.kind}:${actor.principals.account}`
const testHub = Sync.layerHub({
	admit: Admission.make(libraryRegistry, {
		standing: (actor) =>
			Effect.sync(() => {
				judgedActors.push(accountOf(actor))
				return Admission.standing((node) => node.tag !== "BookLoaned")
			}),
	}),
	receive: (actor, { nodes }) =>
		Effect.sync(() => {
			judgedActors.push(accountOf(actor))
			return nodes.map((node) => node.tag !== "BookLoaned")
		}),
	backupSafe: BackupSafe.atHead,
})

const makeGatedRpcTestLayer = () =>
	// Fresh: `it.layer` shares one memo map across the file, so the other
	// blocks already built the module-level layers, against their own store.
	Layer.fresh(testHub).pipe(
		Layer.provideMerge(Memory.layer(libraryRegistry)),
		Layer.provideMerge(TestAuth),
		Layer.provideMerge(TestAuthClient),
		Layer.provideMerge(layerProtocolClient())
	)

/** A member registering: a root event that carries a name for the gate to read. */
const memberChain = (name: string, now: DateTime.Utc) =>
	S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "test-device",
		createdAt: DateTime.formatIso(now),
		events: [
			{
				id: toWireEventId(
					hashEvent({
						tag: "MemberRegistered",
						payload: { name },
						occurredAt: now,
						backlinks: {},
					})
				),
				tag: "MemberRegistered",
				payload: { name },
				backlinks: {},
				occurredAt: DateTime.formatIso(now),
			},
		],
	})

describe("SyncServer.fetchByFilter: the cursor is a store position (T27a)", () => {
	it.layer(makeRpcTestLayer())("paging", (it) => {
		it.effect("pages by an encoded position, and refuses a cursor that is not one", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* store.append(
					DraftEventChain.make(libraryRegistry)
						.add("a", { tag: "MemberRegistered", payload: { name: "A" }, backlinks: {} })
						.add("b", { tag: "MemberRegistered", payload: { name: "B" }, backlinks: {} })
				)
				const server = yield* SyncServer
				const filters = [{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }]

				const first = yield* server.fetchByFilter({ filters, limit: 1 })
				expect(first.events).toHaveLength(1)
				expect(first.nextCursor).toBeDefined()
				expect(Option.isSome(decodePosition(first.nextCursor as Position))).toBe(true)

				const second = yield* server.fetchByFilter({ filters, limit: 1, cursor: first.nextCursor })
				expect(second.events).toHaveLength(1)
				expect(second.events[0]?.id).not.toBe(first.events[0]?.id)
				expect(second.totalCount).toBe(1)

				// A bare sequence number (the old cursor) is not a position.
				const old = yield* server.fetchByFilter({ filters, limit: 1, cursor: "2" }).pipe(Effect.flip)
				expect(old._tag).toBe("PositionFromAnotherInstance")
			})
		)

		it.effect("clamps a limit of NaN or 1000 to 100, though no decoder clamped it", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* Effect.forEach(Array.from({ length: 105 }, (_, i) => i), (i) =>
					store.append(
						DraftEventChain.make(libraryRegistry).add({
							tag: "MemberRegistered",
							payload: { name: `Clamp ${i}` },
							backlinks: {},
						})
					)
				)
				const server = yield* SyncServer
				const filters = [{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }]
				for (const limit of [Number.NaN, 1000]) {
					const page = yield* server.fetchByFilter({ filters, limit })
					expect(page.events).toHaveLength(100)
					expect(page.nextCursor).toBeDefined()
				}
				const fraction = yield* server.fetchByFilter({ filters, limit: 0.5 })
				expect(fraction.events).toHaveLength(1)
			})
		)
	})

	it.effect("passes a foreign cursor the read raises through unchanged, as the count does", () => {
		// The count answers, ignoring the cursor; only the read refuses it. Over the memory store the count refuses
		// it first, so this branch is reached only with a store built so.
		const refused = new PositionFromAnotherInstance({ storeInstance: "this-hub", positionInstance: "another-hub" })
		const readRefuses = Layer.effect(
			EventStore,
			Effect.map(EventStore, (store) => ({
				...store,
				count: ((filter: Parameters<typeof store.count>[0]) => store.count(filter)) as typeof store.count,
				queryEncoded: (() => Stream.fail(refused)) as never,
			}))
		)
		const layer = Layer.fresh(trustedServer).pipe(
			Layer.provide(readRefuses),
			Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry)))
		)
		return Effect.gen(function* () {
			const server = yield* SyncServer
			const filters = [{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }]
			const failed = yield* server.fetchByFilter({ filters, limit: 10, cursor: "a foreign cursor" }).pipe(Effect.flip)
			expect(failed).toBe(refused)
		}).pipe(Effect.scoped, Effect.provide(layer))
	})
})

describe("EventSyncRpcs — Sync.hub with the application's functions", () => {
	it.layer(makeGatedRpcTestLayer())("admission and receive", (it) => {
		it.effect("quarantines a chain backlinking outside the caller's standing, answered as a missing parent (row 19)", () =>
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const now = yield* DateTime.now
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.SubmitBatch({
					chains: [memberChain("Allowed Member", now), returnChain(ids, now)],
					origin: "test-device",
				})
				const results = response.results
				expect(results.map((result) => result.error?._tag ?? "settled")).toEqual(["settled", "ParentUnavailable"])
				expect(results[0]?.token).toBeDefined()
				// Told as of a backlink to a missing event: no existence oracle.
				expect(results[1]?.verdicts.map((v) => [v.verdict, v.reason])).toEqual([["refused", "ParentUnavailable"]])
				expect(results[1]?.token).toBeUndefined()
				// Held on the hub, in its quarantine, with the reason.
				const held = yield* (yield* QuarantineStore).get(results[1]!.verdicts[0]!.eventId)
				expect(Option.getOrUndefined(held)?.reason).toMatch(/^ParentUnavailable: .*outside the author's standing/)
				expect(judgedActors).toContain("PERSON:test-user-id")
			}).pipe(Effect.scoped)
		)

		it.effect("answers an unreadable event as not found, and drops it from pages", () =>
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				const member = yield* client.FetchEvent({ eventId: toWireEventId(ids.member) })
				expect(member.tag).toBe("MemberRegistered")
				const loan = yield* client
					.FetchEvent({ eventId: toWireEventId(ids.loan) })
					.pipe(Effect.flip)
				expect(loan._tag).toBe("EventNotFound")

				const page = yield* client.FetchByFilter({
					filters: [{ eventTag: "BookLoaned", payloadPredicate: true, tracesTo: {} }],
					limit: 10,
				})
				expect(page.events).toEqual([])
			}).pipe(Effect.scoped)
		)

		it.effect("lists only the ancestors the caller may read", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const { ids } = yield* store.append(
					DraftEventChain.make(libraryRegistry)
						.add("member", { tag: "MemberRegistered", payload: { name: "Ancestor" }, backlinks: {} })
						.add("book", { tag: "BookAdded", payload: { title: "Hidden", isbn: "978-0000000001" }, backlinks: {} })
						.add("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ctx.refs.book, member: ctx.refs.member },
						}))
						.add("returned", (ctx) => ({ tag: "BookReturned", payload: {}, backlinks: { loan: ctx.refs.loan } }))
				)
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const page = yield* client.FetchByFilter({
					filters: [{ eventTag: "BookReturned", payloadPredicate: true, tracesTo: {} }],
					limit: 10,
				})
				expect(page.events.map((event) => event.id)).toEqual([toWireEventId(ids.returned)])
				// The loan is hidden from this caller, so it is not named as an ancestor either.
				expect([...page.ancestorIds].sort()).toEqual([toWireEventId(ids.member), toWireEventId(ids.book)].sort())
			}).pipe(Effect.scoped)
		)
	})
})

// ============================================================================
// Authentication (I03): the hub's middleware over the `Authentication` port
// ============================================================================

describe("EventSyncRpcs — authentication through the Authentication port", () => {
	const fetchMembers = Effect.gen(function* () {
		const client = yield* RpcTest.makeClient(EventSyncRpcs)
		return yield* client.FetchByFilter({
			filters: [{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }],
			limit: 10,
		})
	}).pipe(Effect.scoped)

	it.effect("serves a caller whose credential the provider accepts", () =>
		Effect.gen(function* () {
			const page = yield* fetchMembers
			expect(page.events).toEqual([])
		}).pipe(Effect.provide(Layer.fresh(makeRpcTestLayer())))
	)

	it.effect("refuses a bad credential with SyncAuthDenied, and an unreachable provider with AuthenticationUnavailable", () =>
		Effect.gen(function* () {
			const bad = yield* fetchMembers.pipe(
				Effect.provide(Layer.fresh(makeRpcTestLayer(undefined, "token-eve"))),
				Effect.flip
			)
			const down = yield* fetchMembers.pipe(
				Effect.provide(Layer.fresh(makeRpcTestLayer(undefined, "token-unreachable"))),
				Effect.flip
			)
			expect(bad._tag).toBe("SyncAuthDenied")
			expect(down._tag).toBe("AuthenticationUnavailable")
		})
	)

	it.effect("refuses a call that presents no credential with SyncAuthDenied", () =>
		Effect.gen(function* () {
			const error = yield* fetchMembers.pipe(
				Effect.provide(
					Layer.fresh(rpcHandlers).pipe(
						Layer.provideMerge(Layer.fresh(trustedServer).pipe(Layer.provideMerge(Memory.layer(libraryRegistry)))),
						Layer.provideMerge(TestAuth),
						Layer.provideMerge(layerCredentialsClient({})),
						Layer.provideMerge(layerProtocolClient())
					)
				),
				Effect.flip
			)
			expect(error._tag).toBe("SyncAuthDenied")
		})
	)
})

// ============================================================================
// #494: what the hub answers is named by the rule (SY-2)
// ============================================================================

/**
 * A hub over RPC whose `SyncInbox.insertReplicatedEvents` fails with `failure`,
 * and a device client speaking this code's version.
 */
const makeFailingInboxRpcLayer = (failure: unknown) => {
	const failingInbox = Layer.effect(
		SyncInbox,
		Effect.map(SyncInbox, (inbox) => ({
			...inbox,
			insertReplicatedEvents: (() => Effect.fail(failure as never)) as never,
		}))
	)
	return rpcHandlers.pipe(
		Layer.provideMerge(
			Layer.fresh(trustedServer).pipe(
				Layer.provide(failingInbox),
				Layer.provideMerge(Layer.fresh(Memory.layer(libraryRegistry)))
			)
		),
		Layer.provideMerge(TestAuth),
		Layer.provideMerge(TestAuthClient),
		Layer.provideMerge(layerProtocolClient())
	)
}

describe("#494: the hub's answers", () => {
	it.effect("#494: a chain the hub's store could not take is answered by the store's own tag, without its text", () =>
		Effect.gen(function* () {
			/** One SubmitBatch of a one-event chain to a hub whose insert fails with `failure`: the result and the response's JSON. */
			const submitThrough = (failure: unknown) =>
				Effect.gen(function* () {
					const client = yield* RpcTest.makeClient(EventSyncRpcs)
					const chain = memberChain("Store Failure", yield* DateTime.now)
					const response = yield* client.SubmitBatch({ chains: [chain], origin: "test-device" })
					expect(response.results).toHaveLength(1)
					return {
						result: response.results[0]!,
						json: JSON.stringify(S.encodeSync(SubmitBatchResponseSchema)(response)),
					}
				}).pipe(Effect.scoped, Effect.provide(makeFailingInboxRpcLayer(failure)))

			const unreachable = yield* submitThrough(new StorageUnreachable({ message: "connect ECONNREFUSED 10.0.0.5:5432" }))
			expect(unreachable.result.error?._tag).toBe("StorageUnreachable")
			expect(isRetryable(unreachable.result.error!)).toBe(true)
			expect(unreachable.result.verdicts).toEqual([])
			expect(unreachable.json).not.toContain("ECONNREFUSED")
			expect(unreachable.json).not.toContain("10.0.0.5")

			const busy = yield* submitThrough(new StorageBusy({ message: "deadlock detected", code: "40P01" }))
			expect(busy.result.error?._tag).toBe("StorageBusy")
			expect(isRetryable(busy.result.error!)).toBe(true)
			expect(busy.json).not.toContain("deadlock")
			expect(busy.json).not.toContain("40P01")

			const rejected = yield* submitThrough(new StorageRejected({ message: 'relation "events" does not exist' }))
			expect(rejected.result.error?._tag).toBe("StorageRejected")
			expect(isRetryable(rejected.result.error!)).toBe(false)
			expect(rejected.result.verdicts.length).toBeGreaterThan(0)
			expect(rejected.result.verdicts.every((v) => v.verdict === "refused")).toBe(true)
			expect(rejected.json).not.toContain("relation")

			expect([unreachable, busy, rejected].map(({ result }) => result.error?._tag)).not.toContain("SyncPersistenceError")
		})
	)

	it.effect("#494: a pull with no filter is refused as FetchFilterMissing, not as a failed store", () =>
		Effect.gen(function* () {
			const client = yield* RpcTest.makeClient(EventSyncRpcs)
			const exit = yield* Effect.exit(client.FetchByFilter({ filters: [], limit: 10 }))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.hasDies(exit.cause)).toBe(false)
				expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "FetchFilterMissing" })
			}

			// The device's hub over the same client.
			const hub = HubClient.rpc(client, { origin: "test-device" })
			const viaHub = yield* hub.fetchByFilter([], 10).pipe(Effect.flip)
			expect(viaHub._tag).toBe("FetchFilterMissing")
			expect(viaHub._tag).not.toBe("HubUnreachable")

			// With a filter, a cursor that is not a position is refused as before.
			const filters = [{ eventTag: "MemberRegistered", payloadPredicate: true, tracesTo: {} }]
			const badCursor = yield* client.FetchByFilter({ filters, limit: 10, cursor: "2" }).pipe(Effect.flip)
			expect(badCursor._tag).toBe("PositionFromAnotherInstance")
			const badCursorViaHub = yield* hub.fetchByFilter(filters, 10, "2").pipe(Effect.flip)
			expect(badCursorViaHub._tag).toBe("PositionFromAnotherInstance")
		}).pipe(Effect.scoped, Effect.provide(Layer.fresh(makeRpcTestLayer())))
	)
})

describe("#495: one not-found tag (B-1)", () => {
	it.effect("#495: an event that is not there is EventNotFound, from the store and from the hub alike", () =>
		Effect.gen(function* () {
			/** A validly-shaped content address that no store here holds. */
			const neverStored = toWireEventId(
				hashEvent({
					tag: "MemberRegistered",
					payload: { name: "Nonexistent" },
					occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
					backlinks: {},
				})
			)

			// The store and the hub over it: one tag, the requested id.
			const { fromStore, fromHub } = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				return {
					fromStore: yield* store.getById(neverStored as never).pipe(Effect.flip),
					fromHub: yield* client.FetchEvent({ eventId: neverStored }).pipe(Effect.flip),
				}
			}).pipe(Effect.scoped, Effect.provide(Layer.fresh(makeRpcTestLayer())))
			expect(fromStore).toMatchObject({ _tag: "EventNotFound", id: neverStored })
			expect(fromHub).toMatchObject({ _tag: "EventNotFound", id: neverStored })

			// An event the caller may not read is answered as one the hub never stored (no existence oracle).
			const { loanId, unreadable } = yield* Effect.gen(function* () {
				const ids = yield* seedLibrary
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				return {
					loanId: toWireEventId(ids.loan),
					unreadable: yield* client.FetchEvent({ eventId: toWireEventId(ids.loan) }).pipe(Effect.flip),
				}
			}).pipe(Effect.scoped, Effect.provide(makeGatedRpcTestLayer()))
			const absent = yield* Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				return yield* client.FetchEvent({ eventId: loanId }).pipe(Effect.flip)
			}).pipe(Effect.scoped, Effect.provide(makeGatedRpcTestLayer()))
			expect(unreadable).toMatchObject({ _tag: "EventNotFound", id: loanId })
			expect({ ...unreadable, message: unreadable.message }).toEqual({ ...absent, message: absent.message })
		})
	)
})
