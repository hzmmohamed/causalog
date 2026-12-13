import { RpcMiddleware, RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S } from "effect"

import { type EventChain, EventChainSchema } from "../protocol/WireChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Memory } from "../../../causalog/src/memory.js"
import { submitWithinBytes } from "../protocol/SyncHub.js"
import {
	BatchTooLargeError,
	encodedBatchBytes,
	isSubmitBatchResponseV2,
	encodedChainBytes,
	splitByBytes,
} from "../protocol/SyncProtocol.js"
import type { ChainResult } from "../../../causalog/src/SyncPorts.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { CurrentUser, CurrentUserTag, SyncAuthMiddleware, SyncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { EventSyncHandlers, SyncMaxBatchBytes } from "../hub/SyncRpcServer.js"
import { SyncServerLive } from "../hub/SyncServer.js"

const registry = Registry.define({
	Identity: {
		PersonHired: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

const at = DateTime.makeUnsafe("2026-11-05T10:00:00Z")

const chainNamed = (name: string) => {
	const payload = { name }
	return S.decodeSync(EventChainSchema)({
		chainId: crypto.randomUUID(),
		deviceId: "test-device",
		createdAt: DateTime.formatIso(at),
		events: [
			{
				id: toWireEventId(
					hashEvent({ tag: "PersonHired", payload, occurredAt: at, backlinks: {} })
				),
				tag: "PersonHired",
				payload,
				backlinks: {},
				occurredAt: DateTime.formatIso(at),
			},
		],
	})
}

describe("encodedChainBytes", () => {
	it("is the UTF-8 length of the chain's JSON, multi-byte characters included", () => {
		const chain = chainNamed("Mīt ʿUqbah — ميت عقبة 🚌")
		const json = JSON.stringify(S.encodeSync(EventChainSchema)(chain))
		expect(encodedChainBytes(chain)).toBe(new TextEncoder().encode(json).length)
		expect(encodedBatchBytes([chain, chain])).toBe(2 * encodedChainBytes(chain) + 3)
	})
})

describe("splitByBytes", () => {
	const sizes = (batches: ReadonlyArray<ReadonlyArray<{ readonly index: number }>>) =>
		batches.map((batch) => batch.map((c) => c.index))

	it("fills batches in order up to the cap, brackets and separators counted", () => {
		// Each chain costs its bytes + 1; a batch also pays 1 for its opening bracket.
		const { batches, oversized } = splitByBytes([30, 30, 30, 10, 50], 64, (n) => n)
		expect(sizes(batches)).toEqual([[0, 1], [2, 3], [4]])
		expect(oversized).toEqual([])
	})

	it("sets aside a chain no batch can carry, keeping its index", () => {
		const { batches, oversized } = splitByBytes([10, 200, 10], 64, (n) => n)
		expect(sizes(batches)).toEqual([[0, 2]])
		expect(oversized).toEqual([{ chain: 200, index: 1, bytes: 200 }])
	})

	it("returns no batch for no chains", () => {
		expect(splitByBytes([], 64, (n: number) => n)).toEqual({ batches: [], oversized: [] })
	})
})

const TestAuth = Layer.succeed(SyncAuthMiddleware, (effect, _options) =>
	Effect.provideService(
		effect,
		CurrentUserTag,
		new CurrentUser({ sub: "test-user-id", email: "test@example.com" })
	)
)

/** The client half of the auth middleware: passes the request on. */
const TestAuthClient = RpcMiddleware.layerClient(SyncAuthMiddleware, ({ request, next }) =>
	next(request)
)

const rpcLayer = (maxBytes: number) =>
	EventSyncHandlers.pipe(
		Layer.provideMerge(TestAuthClient),
		Layer.provideMerge(SyncProtocolClient),
		Layer.provideMerge(SyncServerLive.pipe(Layer.provideMerge(Memory.layer(registry)))),
		Layer.provideMerge(TestAuth),
		Layer.provide(Layer.succeed(SyncMaxBatchBytes, maxBytes))
	)

// One chain fits, two don't ("one" and "two" encode to the same length).
const cap = encodedBatchBytes([chainNamed("one")]) + 5

describe("SubmitBatch's byte cap", () => {
	it.effect("refuses a batch over the cap, whole, with BatchTooLargeError", () =>
		Effect.gen(function* () {
			const chains = [chainNamed("one"), chainNamed("two")]
			const client = yield* RpcTest.makeClient(EventSyncRpcs)
			const error = yield* client.SubmitBatch({ chains, deviceId: "test-device" }).pipe(Effect.flip)
			expect(error._tag).toBe("BatchTooLargeError")
			if (error._tag === "BatchTooLargeError") {
				expect(error).toMatchObject({ bytes: encodedBatchBytes(chains), maxBytes: cap, chains: 2 })
			}
			// Under the cap, the same chains are accepted one at a time.
			const one = yield* client.SubmitBatch({ chains: [chains[0]], deviceId: "test-device" })
			expect(isSubmitBatchResponseV2(one) && one.results[0]?.error === undefined).toBe(true)
		}).pipe(Effect.scoped, Effect.provide(rpcLayer(cap)))
	)
})

describe("submitWithinBytes", () => {
	const ack = (chain: EventChain): ChainResult => ({
		chainId: chain.chainId,
		verdicts: chain.events.map((event) => ({ eventId: event.id, verdict: "admitted" })),
	})
	const tags = (replies: ReadonlyArray<{ readonly error?: { readonly _tag: string } | undefined }>) =>
		replies.map((r) => r.error?._tag ?? "Ack")

	/** A hub that acks, refuses batches over `hubMax`, and may drop the call at its `failAt`-th SubmitBatch. */
	const hub = (hubMax: number, failAt?: number) => {
		const calls: Array<number> = []
		const send = (chains: ReadonlyArray<EventChain>) =>
			Effect.suspend(
				(): Effect.Effect<ReadonlyArray<ChainResult>, "socket closed" | BatchTooLargeError> => {
					calls.push(chains.length)
					if (calls.length === failAt) return Effect.fail("socket closed" as const)
					const bytes = encodedBatchBytes(chains)
					return bytes > hubMax
						? Effect.fail(
								new BatchTooLargeError({ bytes, maxBytes: hubMax, chains: chains.length })
							)
						: // Answered in reverse: replies are paired by chain id, not position.
							Effect.succeed(chains.map(ack).reverse())
				}
			)
		return { calls, send }
	}

	const [a, b, c] = [chainNamed("aaa"), chainNamed("bbb"), chainNamed("ccc")]
	const big = chainNamed("x".repeat(2000))
	const two = encodedBatchBytes([a, b])

	it.effect(
		"sends what fits together, and answers a chain over the cap as too large, in order",
		() =>
			Effect.gen(function* () {
				const { calls, send } = hub(Number.MAX_SAFE_INTEGER)
				const verdicts = yield* submitWithinBytes({ chains: [a, big, b], maxBytes: two, send })
				expect(tags(verdicts)).toEqual(["Ack", "ChainTooLargeError", "Ack"])
				expect(calls).toEqual([2])
			})
	)

	it.effect("halves a batch the hub refuses, and gives up on a single chain it refuses", () =>
		Effect.gen(function* () {
			const { calls, send } = hub(encodedBatchBytes([a]))
			const verdicts = yield* submitWithinBytes({ chains: [a, b], maxBytes: two, send })
			expect(tags(verdicts)).toEqual(["Ack", "Ack"])
			expect(calls).toEqual([2, 1, 1])

			const tiny = hub(10)
			const refused = yield* submitWithinBytes({ chains: [c], maxBytes: two, send: tiny.send })
			expect(refused[0]).toMatchObject({
				chainId: c.chainId,
				verdicts: [],
				error: { _tag: "ChainTooLargeError", chainId: c.chainId, maxBytes: 10 },
			})
		})
	)

	it.effect("fails as a transport error when nothing was answered", () =>
		Effect.gen(function* () {
			const { send } = hub(Number.MAX_SAFE_INTEGER, 1)
			const error = yield* submitWithinBytes({ chains: [a, b], maxBytes: two, send }).pipe(
				Effect.flip
			)
			expect(error._tag).toBe("HubUnreachable")
		})
	)

	it.effect("keeps the answered acks when a later batch is lost, the rest retryable", () =>
		Effect.gen(function* () {
			const { calls, send } = hub(Number.MAX_SAFE_INTEGER, 2)
			const verdicts = yield* submitWithinBytes({
				chains: [a, b, c],
				maxBytes: encodedBatchBytes([a]),
				send,
			})
			expect(tags(verdicts)).toEqual(["Ack", "SyncPersistenceError", "SyncPersistenceError"])
			expect(verdicts[1]).toMatchObject({ chainId: b.chainId, error: { retryable: true } })
			// The third batch is not sent after the second was lost.
			expect(calls).toEqual([1, 1])
		})
	)
})
