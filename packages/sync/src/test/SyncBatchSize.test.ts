import { RpcMiddleware, RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S } from "effect"

import { WireChainSchema } from "../protocol/WireChain.js"
import type { EventChain } from "../../../causalog/src/EventChain.js"
import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Memory } from "../../../causalog/src/memory.js"
import { submitWithinBytes } from "../protocol/SyncHub.js"
import {
	BatchTooLargeError,
	encodedBatchBytes,
	encodedChainBytes,
	isRetryable,
	splitByBytes,
} from "../protocol/SyncProtocol.js"
import type { ChainResult } from "../../../causalog/src/SyncPorts.js"
import { EventSyncRpcs } from "../protocol/SyncRpc.js"
import { SyncProtocolClient } from "../protocol/SyncRpcMiddleware.js"
import { TestAuth, TestAuthClient } from "./testAuthentication.js"
import { EventSyncHandlers, SyncMaxBatchBytes } from "../hub/SyncRpcServer.js"
import { SyncServerLive, layer as hubServer } from "../hub/SyncServer.js"
import * as Admission from "../hub/Admission.js"
import * as BackupSafe from "../hub/BackupSafe.js"
import * as Receive from "../hub/Receive.js"

const registry = Registry.define({
	Identity: {
		PersonHired: { payload: { name: S.String }, oneFactPer: ["name"], authoring: "device" },
	},
})

const at = DateTime.makeUnsafe("2026-11-05T10:00:00Z")

const chainNamed = (name: string) => {
	const payload = { name }
	return S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "test-device",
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
		const json = JSON.stringify(S.encodeSync(WireChainSchema)(chain))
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
			const error = yield* client.SubmitBatch({ chains, origin: "test-device" }).pipe(Effect.flip)
			expect(error._tag).toBe("BatchTooLargeError")
			if (error._tag === "BatchTooLargeError") {
				expect(error).toMatchObject({ bytes: encodedBatchBytes(chains), maxBytes: cap, chains: 2 })
			}
			// Under the cap, the same chains are accepted one at a time.
			const one = yield* client.SubmitBatch({ chains: [chains[0]], origin: "test-device" })
			expect(one.results[0]?.error).toBeUndefined()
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

// ============================================================================
// #494: the size refusals are named by the rule (SY-2)
// ============================================================================

/** A hub over RPC whose admission allows `chainEvents` events a chain, under the default byte cap. */
const budgetedRpcLayer = (chainEvents: number) =>
	EventSyncHandlers.pipe(
		Layer.provideMerge(TestAuthClient),
		Layer.provideMerge(SyncProtocolClient),
		Layer.provideMerge(
			Layer.fresh(
				hubServer({
					admit: Admission.make(registry, {
						standing: () => Effect.succeed(Admission.everything),
						budgets: { chainEvents },
					}),
					receive: Receive.everything,
					backupSafe: BackupSafe.atHead,
					clockAhead: false,
				})
			).pipe(Layer.provideMerge(Layer.fresh(Memory.layer(registry))))
		),
		Layer.provideMerge(TestAuth)
	)

/** One chain of `count` hires. */
const chainOfHires = (count: number) => {
	const events = Array.from({ length: count }, (_, i) => {
		const payload = { name: `hire ${i}` }
		const occurredAt = DateTime.add(at, { seconds: i })
		return {
			id: toWireEventId(hashEvent({ tag: "PersonHired", payload, occurredAt, backlinks: {} })),
			tag: "PersonHired",
			payload,
			backlinks: {},
			occurredAt: DateTime.formatIso(occurredAt),
		}
	})
	return S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "test-device",
		createdAt: DateTime.formatIso(at),
		events,
	})
}

describe("#494: size refusals", () => {
	it.effect.fails("#494: a batch over a budget is BatchTooLarge naming it, and a chain no batch can carry is ChainTooLarge", () =>
		Effect.gen(function* () {
			const tags: Array<string> = []

			// Over the byte cap.
			const chains = [chainNamed("one"), chainNamed("two")]
			const overBytes = yield* Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				return yield* client.SubmitBatch({ chains, origin: "test-device" }).pipe(Effect.flip)
			}).pipe(Effect.scoped, Effect.provide(Layer.fresh(rpcLayer(cap))))
			tags.push(overBytes._tag)
			expect(overBytes).toMatchObject({
				_tag: "BatchTooLarge",
				budget: "bytes",
				limit: cap,
				count: encodedBatchBytes(chains),
			})

			// Under the byte cap, over the chain budget of 5.
			const long = chainOfHires(6)
			const overEvents = yield* Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				return yield* client.SubmitBatch({ chains: [long], origin: "test-device" }).pipe(Effect.flip)
			}).pipe(Effect.scoped, Effect.provide(budgetedRpcLayer(5)))
			tags.push(overEvents._tag)
			expect(overEvents).toMatchObject({ _tag: "BatchTooLarge", budget: "chainEvents", limit: 5, count: 6 })

			// A chain larger than any batch: the device's own verdict.
			const big = chainNamed("x".repeat(2000))
			const maxBytes = encodedBatchBytes([chainNamed("one")])
			const [reply] = yield* submitWithinBytes({
				chains: [big],
				maxBytes,
				send: (sent) =>
					Effect.succeed(
						sent.map((chain): ChainResult => ({
							chainId: chain.chainId,
							verdicts: chain.events.map((event) => ({ eventId: event.id, verdict: "admitted" })),
						}))
					),
			})
			tags.push(reply!.error?._tag ?? "none")
			expect(reply!.error).toMatchObject({ _tag: "ChainTooLarge", chainId: big.chainId, bytes: encodedChainBytes(big), maxBytes })
			expect(isRetryable(reply!.error!)).toBe(false)

			expect(tags.filter((tag) => tag.endsWith("Error"))).toEqual([])
		})
	)
})
