/**
 * The memory store's `findById` is a lookup by id, never a scan: of a store holding many events it decodes the one
 * event asked for, and none for an id the store does not hold, where a read of the tag decodes every event.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S, SchemaTransformation, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import * as Filter from "../Filter.js"
import { Memory } from "../memory.js"
import * as Registry from "../Registry.js"

/** Payload decodes run so far, by {@link CountedNumber}. */
const decodes = { count: 0 }

/** A number stored as a string, counting its decodes. */
const CountedNumber = S.String.pipe(
	S.decodeTo(
		S.Number,
		SchemaTransformation.transform({
			decode: (s: string) => {
				decodes.count += 1
				return Number(s)
			},
			encode: (n: number) => String(n),
		})
	)
)

const registry = Registry.define({
	Test: {
		Ping: { payload: { n: CountedNumber }, oneFactPer: ["n"] },
		Pong: { payload: { n: CountedNumber }, oneFactPer: ["n"] },
	},
})

const append = (tag: "Ping" | "Pong", n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("event", { tag, payload: { n: String(n) }, backlinks: {} }))
	)

/** How many payloads `effect` decodes, and its result. */
const decoding = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const before = decodes.count
		const result = yield* effect
		return { result, decodes: decodes.count - before }
	})

describe("the memory store's findById", () => {
	it.effect("reads the one event asked for, and none for an absent id", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids: Array<string> = []
			for (let n = 1; n <= 20; n++) ids.push((yield* append("Ping", n)).ids.event)
			const pong = (yield* append("Pong", 99)).ids.event

			// Control: a read of the tag decodes every event, so the counter sees a scan.
			const scan = yield* decoding(Stream.runCollect(store.query(Filter.tag(registry, "Ping"))))
			expect(scan.decodes).toBe(20)

			const held = yield* decoding(store.findById(ids[7]!))
			expect(held.decodes).toBe(1)
			expect(Option.getOrThrow(held.result).payload).toEqual({ n: 8 })

			const tagged = yield* decoding(store.findById(ids[3]!, "Ping"))
			expect(tagged.decodes).toBe(1)
			expect(Option.getOrThrow(tagged.result).payload).toEqual({ n: 4 })

			const absent = yield* decoding(store.findById("bafkreinotheld", "Ping"))
			expect(absent.decodes).toBe(0)
			expect(absent.result).toEqual(Option.none())

			const mismatched = yield* decoding(Effect.flip(store.findById(pong, "Ping")))
			expect(mismatched.decodes).toBe(1)
			expect(mismatched.result).toMatchObject({ _tag: "EventTagMismatched", id: pong, expectedTag: "Ping", actualTag: "Pong" })
		}).pipe(Effect.provide(Layer.fresh(Memory.layer(registry))))
	)
})
