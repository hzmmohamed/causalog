/**
 * The key-value store's `findById` is a lookup by id, never a scan: of a store holding many events it decodes the
 * one event asked for and none for an id it does not hold, visits no index list (no query or count metric) and
 * lists no keys of its backing, where a read of the tag decodes every event and reports the entries it visited.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S, SchemaTransformation, Stream } from "effect"

import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"

import { Kv } from "../index.js"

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

/** What the store did: its measured calls' ops and its backing's `keys` listings. */
const seen = { ops: [] as Array<string>, listings: 0 }

/** A memory backing that counts its `keys` listings. */
const countingBacking = (): Kv.Backing => {
	const inner = Kv.Backing.memory()
	return Object.assign(Object.create(inner) as Kv.Backing, {
		keys: (prefix: string) => {
			seen.listings += 1
			return inner.keys(prefix)
		},
	})
}

const kv = () =>
	Layer.fresh(
		Kv.layer(registry, { backing: countingBacking(), onMetric: (metric) => void seen.ops.push(metric.op) })
	)

const append = (tag: "Ping" | "Pong", n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("event", { tag, payload: { n: String(n) }, backlinks: {} }))
	)

/** What `effect` cost: payloads decoded, measured ops and key listings; and its result. */
const measured = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const before = { decodes: decodes.count, ops: seen.ops.length, listings: seen.listings }
		const result = yield* effect
		return {
			result,
			decodes: decodes.count - before.decodes,
			ops: seen.ops.slice(before.ops),
			listings: seen.listings - before.listings,
		}
	})

describe("the key-value store's findById", () => {
	it.effect("reads the one event asked for, and none for an absent id", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids: Array<string> = []
			for (let n = 1; n <= 20; n++) ids.push((yield* append("Ping", n)).ids.event)
			const pong = (yield* append("Pong", 99)).ids.event

			// Control: a read of the tag decodes every event and reports its index visit.
			const scan = yield* measured(Stream.runCollect(store.query(Model.kit(registry).Filter.tag("Ping"))))
			expect(scan.decodes).toBe(20)
			expect(scan.ops).toContain("QUERY_STREAM")

			const held = yield* measured(store.findById(ids[7]!))
			expect({ decodes: held.decodes, ops: held.ops, listings: held.listings }).toEqual({ decodes: 1, ops: [], listings: 0 })
			expect(Option.getOrThrow(held.result).payload).toEqual({ n: 8 })

			const tagged = yield* measured(store.findById(ids[3]!, "Ping"))
			expect({ decodes: tagged.decodes, ops: tagged.ops, listings: tagged.listings }).toEqual({ decodes: 1, ops: [], listings: 0 })

			const absent = yield* measured(store.findById("bafkreinotheld"))
			expect({ decodes: absent.decodes, ops: absent.ops, listings: absent.listings }).toEqual({ decodes: 0, ops: [], listings: 0 })
			expect(absent.result).toEqual(Option.none())

			const mismatched = yield* measured(Effect.flip(store.findById(pong, "Ping")))
			expect(mismatched.ops).toEqual([])
			expect(mismatched.result).toMatchObject({ _tag: "EventTagMismatched", id: pong, expectedTag: "Ping", actualTag: "Pong" })
		}).pipe(Effect.provide(kv()))
	)
})
