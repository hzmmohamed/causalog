/**
 * #537 (G6f: ST-1, ST-8): the store's reads. `query` is a `Stream` that reads the store each time it runs, and
 * `queryEncoded` streams each event as stored, decoding none; `count` answers how many events a read would return.
 * `findById(id, tag?)` answers an absent id as `Option.none()` and a held one (or an id a rewrite replaced) as
 * `Option.some`, and fails on another tag as `getById` does; `getById` keeps failing for an absent id.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S, SchemaTransformation, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import * as Filter from "../Filter.js"
import { Memory } from "../memory.js"
import * as Registry from "../Registry.js"
import * as Rewrite from "../Rewrite.js"
import { aliasRegistry, dropAuthor, seedNotes } from "./aliasTableContract.js"

import type { StoredEvent } from "../Event.js"
import type { EncodedEventNode, Resolved } from "../EventStore.js"
import type { PositionFromAnotherInstance } from "../Position.js"
import type { EventTagMismatched, ReadFailure, StorageFailure } from "../StoreErrors.js"

const registry = Registry.define({
	Test: {
		Ping: { payload: { n: S.Number }, oneFactPer: ["n"] },
		Pong: { payload: { n: S.Number }, oneFactPer: ["n"] },
	},
})

type Reg = typeof registry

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

/** A fresh memory store of the Ping and Pong registry. */
const memory = () => Layer.fresh(Memory.layer(registry))

const pings = Filter.tag(registry, "Ping")
const pingsOrPongs = Filter.tag(registry, "Ping", "Pong")

const append = (tag: "Ping" | "Pong", n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(registry).add("event", { tag, payload: { n }, backlinks: {} }))
	)

const appendCounted = (n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(DraftEventChain.make(countedRegistry).add("event", { tag: "Ping", payload: { n: String(n) }, backlinks: {} }))
	)

/** The payloads' `n` of a read's events, in order. */
const ns = (events: Iterable<{ readonly payload: { readonly n: number } }>) => Array.from(events, (e) => e.payload.n)

describe("#537: the store's reads", () => {
	it.effect.fails("#537: a query is a Stream that reads the store each time it runs", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const first = yield* append("Ping", 1)
			const second = yield* append("Ping", 2)

			// @ts-expect-error #537: not built yet
			const read: Stream.Stream<StoredEvent<Reg, "Ping">, ReadFailure | PositionFromAnotherInstance> = store.query(pings)
			expect(ns(yield* Stream.runCollect(read))).toEqual([1, 2])

			// @ts-expect-error #537: not built yet
			const upToSecond: Stream.Stream<StoredEvent<Reg, "Ping">, ReadFailure | PositionFromAnotherInstance> = store.query(pings, { upTo: second.position })
			// @ts-expect-error #537: not built yet
			const fromFirst: Stream.Stream<StoredEvent<Reg, "Ping">, ReadFailure | PositionFromAnotherInstance> = store.query(pings, { from: first.position })
			expect(ns(yield* Stream.runCollect(upToSecond))).toEqual([1, 2])

			yield* append("Ping", 3)
			// The same values, run again: each run reads the store as it is now.
			expect(ns(yield* Stream.runCollect(read))).toEqual([1, 2, 3])
			expect(ns(yield* Stream.runCollect(upToSecond))).toEqual([1, 2])
			expect(ns(yield* Stream.runCollect(fromFirst))).toEqual([2, 3])
		}).pipe(Effect.provide(memory()))
	)

	it.effect.fails("#537: queryEncoded streams each event as stored and decodes none", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const filter = Filter.tag(countedRegistry, "Ping")
			yield* appendCounted(1)
			const second = yield* appendCounted(2)
			yield* appendCounted(3)

			// Control: the decoded read runs the payload's decode, so the counter can see one.
			const beforeDecoded = decodes.count
			// @ts-expect-error #537: not built yet
			const decodedRead: Stream.Stream<StoredEvent<typeof countedRegistry, "Ping">, ReadFailure | PositionFromAnotherInstance> = store.query(filter)
			const decoded = Array.from(yield* Stream.runCollect(decodedRead))
			expect(decodes.count - beforeDecoded).toBe(3)
			expect(ns(decoded)).toEqual([1, 2, 3])

			const before = decodes.count
			// @ts-expect-error #537: not built yet
			const all: Stream.Stream<EncodedEventNode<"Ping">, StorageFailure | PositionFromAnotherInstance> = store.queryEncoded(filter)
			const encoded = Array.from(yield* Stream.runCollect(all))
			expect(decodes.count - before).toBe(0)
			expect(encoded.map((e) => e.encodedPayload)).toEqual([{ n: "1" }, { n: "2" }, { n: "3" }])
			expect(encoded.map((e) => e.id)).toEqual(decoded.map((e) => e.id))
			expect(encoded.map((e) => e.stored.position)).toEqual(decoded.map((e) => e.stored.position))

			const beforeBounded = decodes.count
			// @ts-expect-error #537: not built yet
			const upToSecond: Stream.Stream<EncodedEventNode<"Ping">, StorageFailure | PositionFromAnotherInstance> = store.queryEncoded(filter, { upTo: second.position })
			const bounded = Array.from(yield* Stream.runCollect(upToSecond))
			expect(decodes.count - beforeBounded).toBe(0)
			expect(bounded.map((e) => e.encodedPayload)).toEqual([{ n: "1" }, { n: "2" }])
		}).pipe(Effect.provide(Layer.fresh(Memory.layer(countedRegistry))))
	)

	it.effect.fails("#537: findById answers an absent id as none and a held one as some", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const store = yield* EventStore
				const ping = yield* append("Ping", 1)
				const id = ping.ids.event

				// @ts-expect-error #537: not built yet
				const absent: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById("bafkreinotheld")
				expect(yield* absent).toEqual(Option.none())
				// @ts-expect-error #537: not built yet
				const absentPing: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById("bafkreinotheld", "Ping")
				expect(yield* absentPing).toEqual(Option.none())

				// @ts-expect-error #537: not built yet
				const held: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(id)
				const found = yield* held
				const got = yield* store.getById(id)
				expect(Option.isSome(found)).toBe(true)
				const event = Option.getOrThrow(found)
				expect({ id: event.id, tag: event.tag, payload: event.payload }).toEqual({
					id: got.id,
					tag: got.tag,
					payload: got.payload,
				})
			}).pipe(Effect.provide(memory()))

			// An id a rewrite replaced answers the event that replaced it, with aliasOf.
			yield* Effect.scoped(
				Effect.gen(function* () {
					const context = yield* Layer.build(Layer.fresh(Memory.layer(aliasRegistry)))
					const ids = yield* Effect.provide(seedNotes, context)
					const plan = yield* Rewrite.plan(context, dropAuthor)
					yield* Rewrite.swap(context, plan, { id: "rewrite-1", appliedAt: 1_000 })
					yield* Effect.gen(function* () {
						const store = yield* EventStore
						// @ts-expect-error #537: not built yet
						const replaced: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(ids.n1)
						const note = Option.getOrThrow(yield* replaced)
						expect(note.id).toBe(plan.aliases.get(ids.n1))
						expect(note.aliasOf).toBe(ids.n1)
						// @ts-expect-error #537: not built yet
						const unchanged: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(ids.n2)
						const other = Option.getOrThrow(yield* unchanged)
						expect(other.id).toBe(ids.n2)
						expect(other.aliasOf).toBeUndefined()
					}).pipe(Effect.provide(context))
				})
			)
		})
	)

	it.effect.fails("#537: findById with another tag fails as getById does", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const pingId = (yield* append("Ping", 1)).ids.event
			const pongId = (yield* append("Pong", 2)).ids.event

			const pingAsPong = yield* Effect.flip(store.getById(pingId, "Pong"))
			expect(pingAsPong).toMatchObject({ _tag: "EventTagMismatched", id: pingId, expectedTag: "Pong", actualTag: "Ping" })
			// @ts-expect-error #537: not built yet
			const findPingAsPong: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pingId, "Pong")
			expect(yield* Effect.flip(findPingAsPong)).toEqual(pingAsPong)

			const pongAsPing = yield* Effect.flip(store.getById(pongId, "Ping"))
			expect(pongAsPing).toMatchObject({ _tag: "EventTagMismatched", id: pongId, expectedTag: "Ping", actualTag: "Pong" })
			// @ts-expect-error #537: not built yet
			const findPongAsPing: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pongId, "Ping")
			expect(yield* Effect.flip(findPongAsPing)).toEqual(pongAsPing)

			// @ts-expect-error #537: not built yet
			const findPong: Effect.Effect<Option.Option<Resolved<StoredEvent<Registry.Any>>>, EventTagMismatched | ReadFailure> = store.findById(pongId, "Pong")
			expect(Option.getOrThrow(yield* findPong).payload).toEqual({ n: 2 })
		}).pipe(Effect.provide(memory()))
	)

	it.fails("#537: no shipped source, example or guide reads with the decode flag", () => {
		// Built from pieces, so this file's own source holds neither name.
		const flag = "decode" + ": false"
		const optionsName = "Encoded" + "QueryOptions"
		const patterns = [new RegExp("decode" + ":\\s*false"), new RegExp("\\b" + optionsName + "\\b")]
		const flagged = (text: string) => patterns.some((pattern) => pattern.test(text))

		const planted = [
			`yield* store.query(filter, { ${flag} })`,
			`const read = store.query(filter, { ...bounds, ${flag} })`,
			`import type { ${optionsName} } from "causalog/store/authoring"`,
		]
		const controls = ["decode: (s) => Number(s)", "S.decodeUnknownSync(schema)(x)", "store.queryEncoded(filter)"]
		expect(planted.filter((line) => !flagged(line))).toEqual([])
		expect(controls.filter(flagged)).toEqual([])

		const root = join(import.meta.dirname, "../../../..")
		const tracked = execFileSync("git", ["ls-files", "-z", "packages", "examples", "docs-site"], { cwd: root, encoding: "utf8" })
			.split("\0")
			.filter((path) => path !== "")
			.filter((path) => !/^packages\/[^/]+\/docs\/history\//.test(path) && !path.startsWith("docs-site/reference/"))
		const hits = tracked.filter((path) => {
			let text: string
			try {
				text = readFileSync(join(root, path), "utf8")
			} catch {
				return false
			}
			return flagged(text)
		})
		expect(hits).toEqual([])
	})

	it.effect("#537: count answers how many events match, within its bounds", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* append("Ping", 1)
			yield* append("Ping", 2)
			const p = yield* append("Pong", 1)
			yield* append("Ping", 3)

			expect(yield* store.count(pings)).toBe(3)
			expect(yield* store.count(pingsOrPongs)).toBe(4)
			expect(yield* store.count(pings, { upTo: p.position })).toBe(2)
			expect(yield* store.count(pingsOrPongs, { upTo: p.position })).toBe(3)
			expect(yield* store.count(pings, { from: p.position })).toBe(1)
		}).pipe(Effect.provide(memory()))
	)

	it.effect("#537: getById still fails for an absent id and for another tag", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const pingId = (yield* append("Ping", 1)).ids.event
			const pongId = (yield* append("Pong", 2)).ids.event

			expect((yield* Effect.flip(store.getById("bafkreinotheld")))._tag).toBe("EventNotFound")
			expect((yield* Effect.flip(store.getById("bafkreinotheld", "Ping")))._tag).toBe("EventNotFound")
			expect(yield* Effect.flip(store.getById(pingId, "Pong"))).toMatchObject({
				_tag: "EventTagMismatched",
				id: pingId,
				expectedTag: "Pong",
				actualTag: "Ping",
			})
			expect(yield* Effect.flip(store.getById(pongId, "Ping"))).toMatchObject({
				_tag: "EventTagMismatched",
				id: pongId,
				expectedTag: "Ping",
				actualTag: "Pong",
			})
			expect((yield* store.getById(pongId, "Pong")).payload).toEqual({ n: 2 })
		}).pipe(Effect.provide(memory()))
	)
})
