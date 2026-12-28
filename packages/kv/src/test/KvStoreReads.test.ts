/**
 * #537 (G6f: ST-1, ST-8): the key-value store's reads. `query` is a `Stream` that reads the store each time it
 * runs, `queryEncoded` streams each event as stored and decodes none, and `findById` answers an absent id as
 * `Option.none()`, a held one as `Option.some`, and fails on another tag as `getById` does.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S, SchemaTransformation, Stream } from "effect"

import { EventStore, Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"

import { Kv } from "../index.js"

import type { ReadFailure, StorageFailure, StoredEvent } from "causalog"
import type { EventTagMismatched, PositionFromAnotherInstance } from "causalog/store"
import type { EncodedEventNode, Resolved } from "causalog/store/authoring"

/** Payload decodes run so far, by {@link CountedNumber}. */
const decodes = { count: 0 }

/** A number stored as a string, counting its decodes (as `encodedReadContract.ts`'s `CountedNumber`). */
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

const countedRegistry = Registry.define({
	Test: {
		Ping: { payload: { n: CountedNumber }, oneFactPer: ["n"] },
	},
})

const registry = Registry.define({
	Test: {
		Ping: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Pong: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

/** The key-value store of `reg` over a fresh memory backing. */
const kv = (reg: Registry.Any) => Layer.fresh(Kv.layer(reg, { backing: Kv.Backing.memory() }))

const appendCounted = (n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(countedRegistry).add("event", { tag: "Ping", payload: { n: String(n) }, backlinks: {} }))
	)

const append = (tag: "Ping" | "Pong", n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("event", { tag, payload: { n }, backlinks: {} }))
	)

describe("#537: the key-value store's reads", () => {
	it.effect("#537: a key-value query is a Stream that reads each time it runs, and queryEncoded decodes none", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const filter = Model.kit(countedRegistry).Filter.tag("Ping")
			yield* appendCounted(1)
			const second = yield* appendCounted(2)

			const read: Stream.Stream<StoredEvent<typeof countedRegistry, "Ping">, ReadFailure | PositionFromAnotherInstance> = store.query(filter)
			expect(Array.from(yield* Stream.runCollect(read), (e) => e.payload.n)).toEqual([1, 2])
			yield* appendCounted(3)
			expect(Array.from(yield* Stream.runCollect(read), (e) => e.payload.n)).toEqual([1, 2, 3])

			const before = decodes.count
			const upToSecond: Stream.Stream<EncodedEventNode<"Ping">, StorageFailure | PositionFromAnotherInstance> = store.queryEncoded(filter, { upTo: second.position })
			expect(Array.from(yield* Stream.runCollect(upToSecond), (e) => e.encodedPayload)).toEqual([{ n: "1" }, { n: "2" }])
			const all: Stream.Stream<EncodedEventNode<"Ping">, StorageFailure | PositionFromAnotherInstance> = store.queryEncoded(filter)
			expect(Array.from(yield* Stream.runCollect(all), (e) => e.encodedPayload)).toEqual([{ n: "1" }, { n: "2" }, { n: "3" }])
			expect(decodes.count - before).toBe(0)

			// Control: the decoded read runs the payload's decode, so the counter can see one.
			const beforeDecoded = decodes.count
			yield* Stream.runCollect(read)
			expect(decodes.count - beforeDecoded).toBeGreaterThan(0)
		}).pipe(Effect.provide(kv(countedRegistry)))
	)

	it.effect("#537: a key-value findById answers none and some, and fails on another tag", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const pingId = (yield* append("Ping", 1)).ids.event
			const pongId = (yield* append("Pong", 2)).ids.event

			const absent: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById("bafkreinotheld")
			expect(yield* absent).toEqual(Option.none())
			const absentPing: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById("bafkreinotheld", "Ping")
			expect(yield* absentPing).toEqual(Option.none())

			const held: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pingId)
			expect(Option.getOrThrow(yield* held).payload).toEqual({ n: 1 })

			const pingAsPong = yield* Effect.flip(store.getById(pingId, "Pong"))
			expect(pingAsPong).toMatchObject({ _tag: "EventTagMismatched", id: pingId, expectedTag: "Pong", actualTag: "Ping" })
			const findPingAsPong: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pingId, "Pong")
			expect(yield* Effect.flip(findPingAsPong)).toEqual(pingAsPong)

			const pongAsPing = yield* Effect.flip(store.getById(pongId, "Ping"))
			expect(pongAsPing).toMatchObject({ _tag: "EventTagMismatched", id: pongId, expectedTag: "Ping", actualTag: "Pong" })
			const findPongAsPing: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pongId, "Ping")
			expect(yield* Effect.flip(findPongAsPing)).toEqual(pongAsPing)
		}).pipe(Effect.provide(kv(registry)))
	)
})
