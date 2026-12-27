/**
 * A single chain the hub refuses whole is the device's own `ChainTooLarge`: halving cannot help it. Its
 * `maxBytes` is the hub's byte cap when the byte budget refused it, and the device's own cap when another
 * budget did (events a chain, depth inside a chain, parked events), since that budget's limit is no byte count.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S } from "effect"

import { hashEvent, toWireEventId } from "../../../causalog/src/EventHash.js"
import { BatchTooLarge } from "../../../causalog/src/SyncPorts.js"
import type { AdmissionBudget } from "../../../causalog/src/SyncPorts.js"
import { submitWithinBytes } from "../protocol/HubClient.js"
import { encodedChainBytes, isRetryable } from "../protocol/SyncProtocol.js"
import { WireChainSchema } from "../protocol/WireChain.js"

const at = DateTime.makeUnsafe("2026-11-05T10:00:00Z")

const chainOfHires = (count: number) =>
	S.decodeSync(WireChainSchema)({
		chainId: crypto.randomUUID(),
		origin: "test-device",
		createdAt: DateTime.formatIso(at),
		events: Array.from({ length: count }, (_, i) => {
			const payload = { name: `hire ${i}` }
			const occurredAt = DateTime.add(at, { seconds: i })
			return {
				id: toWireEventId(hashEvent({ tag: "PersonHired", payload, occurredAt, backlinks: {} })),
				tag: "PersonHired",
				payload,
				backlinks: {},
				occurredAt: DateTime.formatIso(occurredAt),
			}
		}),
	})

/** Submits one chain to a hub that refuses every batch over `budget`, whose limit is `limit`. */
const refusedOver = (budget: AdmissionBudget, limit: number, maxBytes: number) => {
	const chain = chainOfHires(6)
	let sends = 0
	return submitWithinBytes({
		chains: [chain],
		maxBytes,
		send: (sent) => {
			sends += 1
			return Effect.fail(
				new BatchTooLarge({
					bytes: sent.reduce((total, c) => total + encodedChainBytes(c), 0),
					chains: sent.length,
					budget,
					limit,
					count: budget === "bytes" ? encodedChainBytes(chain) : 6,
				})
			)
		},
	}).pipe(Effect.map((replies) => ({ chain, replies, sends })))
}

describe("a single chain the hub refuses whole", () => {
	it.effect("over a budget other than bytes is ChainTooLarge at the device's own byte cap", () =>
		Effect.gen(function* () {
			const { chain, replies, sends } = yield* refusedOver("chainEvents", 5, 1_000_000)
			expect(sends).toBe(1)
			expect(replies).toHaveLength(1)
			expect(replies[0]!.error).toMatchObject({
				_tag: "ChainTooLarge",
				chainId: chain.chainId,
				maxBytes: 1_000_000,
			})
			expect(isRetryable(replies[0]!.error!)).toBe(false)
		})
	)

	it.effect("over the byte budget is ChainTooLarge at the hub's cap", () =>
		Effect.gen(function* () {
			const { chain, replies } = yield* refusedOver("bytes", 300, 1_000_000)
			expect(replies[0]!.error).toMatchObject({ _tag: "ChainTooLarge", chainId: chain.chainId, maxBytes: 300 })
		})
	)
})
