import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Result, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventChainSchema } from "../protocol/WireChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import { Memory } from "../../../causalog/src/memory.js"
import { decodePosition } from "../../../causalog/src/Position.js"
import type { Position } from "../../../causalog/src/Position.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { AuthorizationError } from "../../../causalog/src/SyncPorts.js"
import {
	CurrentUser,
	CurrentUserTag,
	SyncAuthMiddleware,
	SyncProtocolClient,
	syncProtocolClient,
} from "../protocol/SyncRpcMiddleware.js"
import {
	isSubmitBatchResponseV2,
	type SubmitBatchResponse,
	type SubmitBatchResponseV1,
	type SubmitBatchResponseV2,
} from "../protocol/SyncProtocol.js"
import { EventSyncHandlers } from "../hub/SyncRpcServer.js"
import { type SyncCallerGate, SyncGatekeeper, SyncServer, SyncServerLive } from "../hub/SyncServer.js"
import { libraryRegistry, MARY, seedLibrary } from "../../../causalog/src/test/libraryFixture.js"

// ============================================================================
// Layer Factories
// ============================================================================

/**
 * Creates a layer providing EventStore + SyncServer + RPC handlers,
 * all backed by a fresh in-memory SQLite database.
 */
/**
 * Stub SyncAuthMiddleware that always returns a test user.
 * In production this extracts identity from JWT headers.
 */
const TestAuthMiddleware = Layer.succeed(SyncAuthMiddleware, (effect, _options) =>
	Effect.provideService(
		effect,
		CurrentUserTag,
		new CurrentUser({ sub: "test-user-id", email: "test@example.com" })
	)
)

/** A hub, and a device client speaking `version` (this code's by default). */
const makeRpcTestLayer = (version?: number) => {
	const eventStoreLayer = Memory.layer(libraryRegistry)
	const syncServerLayer = SyncServerLive.pipe(Layer.provideMerge(eventStoreLayer))
	return EventSyncHandlers.pipe(
		Layer.provideMerge(syncServerLayer),
		Layer.provideMerge(TestAuthMiddleware),
		Layer.provideMerge(version === undefined ? SyncProtocolClient : syncProtocolClient(version))
	)
}

/** The answer in version 2's shape (what this code's client asks for). */
const v2 = (response: SubmitBatchResponse): SubmitBatchResponseV2 => {
	if (!isSubmitBatchResponseV2(response)) throw new Error("expected a version 2 answer")
	return response
}

/** The answer in version 1's shape (what a version 1 device is answered). */
const v1 = (response: SubmitBatchResponse): SubmitBatchResponseV1 => {
	if (isSubmitBatchResponseV2(response) && response.results.length > 0) {
		throw new Error("expected a version 1 answer")
	}
	return response as SubmitBatchResponseV1
}

/** The return of the seeded loan, as a device sends it: an event the hub does not hold yet. */
const returnChain = (ids: { readonly loan: Parameters<typeof toWireEventId>[0] }, now: DateTime.Utc) => {
	const backlinks = { loan: toWireEventId(ids.loan) }
	const id = toWireEventId(hashEvent({ tag: "BookReturned", payload: {}, occurredAt: now, backlinks }))
	return S.decodeSync(EventChainSchema)({
		chainId: crypto.randomUUID(),
		deviceId: "test-device",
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
			// @ts-expect-error TS2322: Type 'Effect<void, OptimisticLockError | GraphStoreError | ChainExecutionError | AuthorizationErr...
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
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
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
					deviceId: "test-device",
				})

				const results = v2(response).results
				expect(results.length).toBe(1)
				expect(results[0]?.chainId).toBe(chain.chainId)
				expect(results[0]?.verdicts).toEqual([{ eventId: loanEventId, verdict: "admitted" }])
				expect(results[0]?.token?.position).toBeDefined()
				expect(results[0]?.error).toBeUndefined()
			}).pipe(Effect.scoped)
		)

		it.effect("acknowledges a resent chain: its events are admitted", () =>
			// @ts-expect-error TS2322: Type 'Effect<void, OptimisticLockError | GraphStoreError | ChainExecutionError | AuthorizationErr...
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
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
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
					deviceId: "test-device",
				})
				expect(v2(first).results[0]?.error).toBeUndefined()

				// The same chain again: acknowledged, not refused
				const second = yield* client.SubmitBatch({
					chains: [chain],
					deviceId: "test-device",
				})
				expect(v2(second).results[0]?.error).toBeUndefined()
				expect(v2(second).results[0]?.verdicts).toEqual([{ eventId: dupeLoanId, verdict: "admitted" }])
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer())("FetchEvent", (it) => {
		it.effect("should fetch an existing event by ID", () =>
			// @ts-expect-error TS2322: Type 'Effect<void, OptimisticLockError | GraphStoreError | ChainExecutionError | EventNotFoundInR...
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

		it.effect("should fail with EventNotFoundInRemoteError for missing event", () =>
			// @ts-expect-error TS2322: Type 'Effect<void, never, SyncAuthMiddleware | Handler<"SubmitBatch"> | Handler<"FetchEvent"> | H...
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
					expect(result.failure._tag).toBe("EventNotFoundInRemoteError")
				}
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer())("IsProcessed at version 2", (it) => {
		it.effect("is refused: the RPC ends at version 1", () =>
			// @ts-expect-error TS2322: RpcTest's client needs ForClient<SyncAuthMiddleware>, as in the tests above
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const error = yield* client.IsProcessed({ chainId: crypto.randomUUID() }).pipe(Effect.flip)
				expect(error).toMatchObject({ _tag: "ProtocolTooNew", maximum: 1 })
			}).pipe(Effect.scoped)
		)
	})
})

describe("EventSyncRpcs — a version 1 device (the window's previous version)", () => {
	it.layer(makeRpcTestLayer(1))("SubmitBatch and IsProcessed", (it) => {
		it.effect("answers in version 1's shape: an Ack, then DuplicateChainError for the resent chain", () =>
			// @ts-expect-error TS2322: RpcTest's client needs ForClient<SyncAuthMiddleware>, as in the tests above
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const chain = returnChain(ids, yield* DateTime.now)
				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				const first = v1(yield* client.SubmitBatch({ chains: [chain], deviceId: "test-device" }))
				expect(first.results[0]).toMatchObject({ _tag: "Ack", ack: { chainId: chain.chainId, eventCount: 1 } })

				const second = v1(yield* client.SubmitBatch({ chains: [chain], deviceId: "test-device" }))
				expect(second.results[0]).toMatchObject({
					_tag: "Error",
					error: { _tag: "DuplicateChainError", chainId: chain.chainId },
				})
			}).pipe(Effect.scoped)
		)

		it.effect("answers IsProcessed for the chains this hub process stored", () =>
			// @ts-expect-error TS2322: RpcTest's client needs ForClient<SyncAuthMiddleware>, as in the tests above
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const chain = returnChain(ids, yield* DateTime.now)
				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				expect((yield* client.IsProcessed({ chainId: chain.chainId })).processed).toBe(false)
				yield* client.SubmitBatch({ chains: [chain], deviceId: "test-device" })
				expect((yield* client.IsProcessed({ chainId: chain.chainId })).processed).toBe(true)
			}).pipe(Effect.scoped)
		)
	})
})

// ============================================================================
// Gatekeeper wiring: the handlers ask the application's SyncGatekeeper
// ============================================================================

/**
 * A stand-in for the application's policy: it refuses chains whose events are
 * named "Forbidden…", hides loans from reads, and records which caller
 * each gate was made for.
 */
const gatedCallers: Array<string> = []
const TestGatekeeper = Layer.succeed(SyncGatekeeper, {
	forCaller: (caller) =>
		Effect.sync(() => {
			gatedCallers.push(caller.sub)
			return {
				authorizeChain: (chain) =>
					chain.events.some((event) =>
						String((event.payload as { name?: unknown }).name ?? "").startsWith("Forbidden")
					)
						? Effect.fail(new AuthorizationError({ reason: "forbidden in this test" }))
						: Effect.void,
				canRead: (nodes) => Effect.succeed(nodes.map((node) => node.tag !== "BookLoaned")),
			} satisfies SyncCallerGate
		}),
})

const makeGatedRpcTestLayer = () => {
	const eventStoreLayer = Memory.layer(libraryRegistry)
	// Fresh: `it.layer` shares one memo map across the file, so the other
	// blocks already built the module-level layers, against their own store
	// and without a gate.
	const syncServerLayer = Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(eventStoreLayer))
	return Layer.fresh(EventSyncHandlers).pipe(
		Layer.provideMerge(TestGatekeeper),
		Layer.provideMerge(syncServerLayer),
		Layer.provideMerge(TestAuthMiddleware),
		Layer.provideMerge(SyncProtocolClient)
	)
}

/** A member registering: a root event that carries a name for the gate to read. */
const memberChain = (name: string, now: DateTime.Utc) =>
	S.decodeSync(EventChainSchema)({
		chainId: crypto.randomUUID(),
		deviceId: "test-device",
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
					DraftEventChain.create(libraryRegistry)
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
				expect(old._tag).toBe("PersistedStorageError")
			})
		)
	})
})

describe("EventSyncRpcs — with a SyncGatekeeper", () => {
	it.layer(makeGatedRpcTestLayer())("authorization", (it) => {
		it.effect("refuses the chains the gate refuses, for the authenticated caller", () =>
			// @ts-expect-error TS2322: RpcTest's client needs ForClient<SyncAuthMiddleware>, as in the tests above
			Effect.gen(function* () {
				const now = yield* DateTime.now
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.SubmitBatch({
					chains: [memberChain("Allowed Member", now), memberChain("Forbidden Member", now)],
					deviceId: "test-device",
				})
				const results = v2(response).results
				expect(results.map((result) => result.error?._tag ?? "admitted")).toEqual([
					"admitted",
					"AuthorizationError",
				])
				expect(results[1]?.verdicts.map((v) => v.verdict)).toEqual(["refused"])
				expect(gatedCallers).toContain("test-user-id")
			}).pipe(Effect.scoped)
		)

		it.effect("answers an unreadable event as not found, and drops it from pages", () =>
			// @ts-expect-error TS2719: RpcTest's client needs ForClient<SyncAuthMiddleware>, as in the tests above
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				const member = yield* client.FetchEvent({ eventId: toWireEventId(ids.member) })
				expect(member.tag).toBe("MemberRegistered")
				const loan = yield* client
					.FetchEvent({ eventId: toWireEventId(ids.loan) })
					.pipe(Effect.flip)
				expect(loan._tag).toBe("EventNotFoundInRemoteError")

				const page = yield* client.FetchByFilter({
					filters: [{ eventTag: "BookLoaned", payloadPredicate: true, tracesTo: {} }],
					limit: 10,
				})
				expect(page.events).toEqual([])
			}).pipe(Effect.scoped)
		)
	})
})
