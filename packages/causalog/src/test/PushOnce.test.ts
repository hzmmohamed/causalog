/**
 * `pushOnce` when the hub rejects a chain: the cycle reports the rejection and
 * the event stays pending. No store records per-event sync failures in 0.1
 * (T28), so a rejection is logged and the chain is offered again next cycle.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import * as Registry from "../Registry.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"
import { PushSchedulerLive } from "../PushScheduler.js"
import { Sender, pushOnce } from "../SyncClient.js"
import { ChainValidationError } from "../SyncPorts.js"
import { pendingEvents } from "./pendingEvents.js"

const registry = Registry.define({
	Notes: {
		Noted: { payload: { text: S.String }, oneFactPer: ["text"] },
	},
})

const rejectingSender = Layer.succeed(Sender, {
	submit: (request) =>
		Effect.fail(new ChainValidationError({ chainId: request.chain.chainId, message: "refused" })),
	submitBatch: (chains) =>
		Effect.succeed(
			chains.map((chain) => ({
				chainId: chain.chainId,
				verdicts: chain.events.map((e) => ({ eventId: e.id, verdict: "refused" as const })),
				error: new ChainValidationError({ chainId: chain.chainId, message: "refused" }),
			}))
		),
})

/** Admits the first chain sent and refuses the others, answering in reverse order. */
const firstOnlySender = Layer.succeed(Sender, {
	submit: () => Effect.die("unused"),
	submitBatch: (chains) =>
		Effect.succeed(
			chains
				.map((chain, i) =>
					i === 0
						? {
								chainId: chain.chainId,
								verdicts: chain.events.map((e) => ({ eventId: e.id, verdict: "admitted" as const })),
							}
						: {
								chainId: chain.chainId,
								verdicts: chain.events.map((e) => ({ eventId: e.id, verdict: "refused" as const })),
								error: new ChainValidationError({ chainId: chain.chainId, message: "refused" }),
							}
				)
				.reverse()
		),
})

describe("pushOnce", () => {
	it.effect("a rejected chain is reported and stays pending", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(registry).add("note", {
					tag: "Noted",
					payload: { text: "hello" },
					backlinks: {},
				})
			)

			const cycle = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })

			expect(cycle).toMatchObject({ _tag: "Sent", acked: 0, rejectedChains: 1 })
			expect(yield* pendingEvents).toHaveLength(1)
		}).pipe(
			Effect.provide(
				Layer.mergeAll(PushSchedulerLive("device-1"), rejectingSender).pipe(
					Layer.provideMerge(Memory.layer(registry))
				)
			)
		)
	)

	it.effect("pairs the hub's replies with the chains by chainId, not by position", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			for (const text of ["first", "second"]) {
				yield* store.append(
					DraftEventChain.create(registry).add("note", { tag: "Noted", payload: { text }, backlinks: {} })
				)
			}
			const [first] = yield* pendingEvents

			const cycle = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })

			expect(cycle).toMatchObject({ _tag: "Sent", chains: 2, acked: 1, rejectedChains: 1 })
			const pending = yield* pendingEvents
			expect(pending).toHaveLength(1)
			expect(pending[0]?.id).not.toBe(first?.id)
		}).pipe(
			Effect.provide(
				Layer.mergeAll(PushSchedulerLive("device-1"), firstOnlySender).pipe(
					Layer.provideMerge(Memory.layer(registry))
				)
			)
		)
	)
})
