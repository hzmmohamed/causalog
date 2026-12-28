/**
 * The memory store, the reference every other store is compared with, under the conformance suite and the
 * differential test; and the differential test catching a store that diverges.
 */
import { createHash } from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Layer, Stream } from "effect"
import * as fc from "fast-check"
import * as Store from "causalog/store"
import { EventStore, Model } from "causalog"
import { toWireEventId } from "causalog/internal"
import { Memory } from "causalog/memory"
import { DraftEventChain } from "causalog/store"
import { hashEvent } from "causalog/store/authoring"

import {
	compare,
	Conformance,
	differential,
	libraryRegistry,
	runDifferential,
	StoreDifferedFromMemory,
} from "../store.js"
import * as History from "../laws/History.js"

import type { Registry } from "causalog"
import type { EncodedEventNode } from "causalog/store/authoring"

Conformance.suite({
	name: "in-memory store",
	layer: Memory.layer,
	capabilities: Conformance.everyCapability,
	views: (registry) => Memory.layer(registry),
})

describe("in-memory store: differential", () => {
	runDifferential("in-memory store", (registry) => Memory.layer(registry))
})

/** The memory store with its reads changed by `change`: a store that diverges, for the test to catch. */
const divergent = (change: <A>(read: ReadonlyArray<A>) => ReadonlyArray<A>) => (registry: Registry.Any) =>
	Layer.effect(
		EventStore,
		Effect.map(EventStore, (store) => ({
			...store,
			query: ((filter: Parameters<typeof store.query>[0], options: Parameters<typeof store.query>[1]) =>
				Stream.fromIterableEffect(Effect.map(Stream.runCollect(store.query(filter, options)), (all) => change(all)))
			) as unknown as typeof store.query,
			queryEncoded: ((filter: Parameters<typeof store.queryEncoded>[0], options: Parameters<typeof store.queryEncoded>[1]) =>
				Stream.fromIterableEffect(Effect.map(Stream.runCollect(store.queryEncoded(filter, options)), (all) => change(all)))
			) as unknown as typeof store.queryEncoded,
		}))
	).pipe(Layer.provide(Memory.layer(registry)))

describe("the differential test catches a divergent store", () => {
	// Histories with at least one backlink, so order and parents can differ.
	const histories = History.accepted(libraryRegistry, { maxEvents: 8 }).arbitrary.filter((plan) =>
		plan.events.some((event) => Object.keys(event.parents).length > 0)
	)
	const plan = fc.sample(histories, { numRuns: 1, seed: 7 })[0]

	it.effect("a store that reads children before parents", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(compare(divergent((read) => [...read].reverse()), plan))
			expect(Exit.isFailure(exit)).toBe(true)
			expect(String(Exit.isFailure(exit) && exit.cause)).toContain("before its parent")
		})
	)

	it.effect("a store that loses an event", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(compare(divergent((read) => read.slice(0, -1)), plan))
			expect(Exit.isFailure(exit)).toBe(true)
			expect(String(Exit.isFailure(exit) && exit.cause)).toContain("missing")
		})
	)

	it.effect("the memory store itself", () => compare((registry) => Memory.layer(registry), plan))
})

describe("#505: differential", () => {
	it.effect("#505: differential is an Effect that fails with the smallest history a store differs on", () =>
		Effect.gen(function* () {
			const memory = (registry: Registry.Any) => Memory.layer(registry)
			for (const seed of [1, 2]) {
				const run: Effect.Effect<void, unknown> = differential(memory, { runs: 3, seed })
				expect(Effect.isEffect(run)).toBe(true)
				yield* run
			}
			// The store that reads children before parents, above.
			const reversed = divergent((read) => [...read].reverse())
			for (const seed of [1, 2]) {
				const run: Effect.Effect<void, unknown> = differential(reversed, { runs: 20, seed })
				const error = yield* Effect.flip(run)
				expect(error).toBeInstanceOf(StoreDifferedFromMemory)
				expect((error as StoreDifferedFromMemory).message).toContain("before its parent")
			}
		})
	)
})

// ============================================================================
// #229: export and import (operations.md §1)
// ============================================================================

/** A member, a book and the member's loan of it: three events, the loan backlinking the other two. */
const loanChain = (i: number) =>
	DraftEventChain.make(libraryRegistry)
		.add("member", { tag: "MemberRegistered", payload: { name: `Member ${i}` }, backlinks: {} })
		.add("book", { tag: "BookAdded", payload: { title: `Title ${i}`, isbn: `isbn-${i}` }, backlinks: {} })
		.add("loan", (ctx) => ({
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: ctx.refs.book, member: ctx.refs.member },
		}))

/** The library fixture's history of `count` events: chains of four (the loan returned), then one of three. */
const libraryHistory = (count: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		for (let i = 0; i < Math.floor(count / 4); i++) {
			yield* store.append(
				loanChain(i).add("return", (ctx) => ({ tag: "BookReturned", payload: {}, backlinks: { loan: ctx.refs.loan } }))
			)
		}
		if (count % 4 === 3) yield* store.append(loanChain(count))
		else if (count % 4 !== 0) return yield* Effect.die(`no history of ${count} events`)
	})

/** A fresh memory store of the library, built in the test's scope. */
const memoryStore = Layer.build(Layer.fresh(Memory.layer(libraryRegistry)))

const everything = Model.kit(libraryRegistry).Filter.tag(...(Object.keys(libraryRegistry.events) as Array<never>))

/** Every event the store holds, as stored, in its read's (position) order. */
const readNodes = Effect.flatMap(EventStore, (store) =>
	Stream.runCollect(store.queryEncoded(everything))
).pipe(Effect.map((nodes): ReadonlyArray<EncodedEventNode> => Array.from(nodes)))

const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: v
	)

/** Every event the store holds, in position order: id, tag, stored payload and parents. */
const readAll = Effect.map(readNodes, (nodes) =>
	nodes.map((node) => ({
		id: String(node.id),
		tag: node.tag,
		payload: canonical(node.encodedPayload),
		parents: canonical(node.parents),
	}))
)

const countAll = Effect.flatMap(EventStore, (store) => store.count(everything))

/** A destination the test collects: each segment's text by its key. */
const collected = () => {
	const segments = new Map<string, string>()
	return { segments, to: { write: (key: string, text: string) => Effect.sync(() => void segments.set(key, text)) } }
}

/** A source over collected segments. */
const sourceOf = (segments: ReadonlyMap<string, string>) => ({
	keys: Effect.sync(() => [...segments.keys()]),
	read: (key: string) => Effect.sync(() => segments.get(key) ?? ""),
})

/** The position range a segment's key names. */
const rangeOf = (key: string): readonly [number, number] => {
	const match = /(\d+)-(\d+)/.exec(key)
	if (match === null) throw new Error(`the segment key ${key} names no position range`)
	return [Number(match[1]), Number(match[2])]
}

/** The segments' keys, by the start of their ranges. */
const keysInOrder = (segments: ReadonlyMap<string, string>) =>
	[...segments.keys()].sort((a, b) => rangeOf(a)[0] - rangeOf(b)[0])

const linesOf = (text: string) => text.split("\n").filter((line) => line.length > 0)

const digestOf = (ids: ReadonlyArray<string>) => createHash("sha256").update(ids.join("\n")).digest("hex")

/** Checks every segment: its range, each line the stored form of the event at that position, the footer's digest. */
const checkSegments = (segments: ReadonlyMap<string, string>, held: ReadonlyArray<EncodedEventNode>) => {
	for (const key of keysInOrder(segments)) {
		const [from, to] = rangeOf(key)
		const lines = linesOf(segments.get(key)!)
		const events = lines.slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>)
		const footer = JSON.parse(lines[lines.length - 1]!) as { readonly digest?: unknown }
		expect(events).toHaveLength(to - from + 1)
		events.forEach((event, i) => {
			const node = held[from - 1 + i]!
			expect({ id: event["id"], tag: event["tag"], payload: event["payload"], backlinks: event["backlinks"] }).toEqual({
				id: String(node.id),
				tag: node.tag,
				payload: node.encodedPayload,
				backlinks: node.parents,
			})
			// The stored form: the line hashes to its id.
			const rehashed = hashEvent({
				tag: event["tag"] as string,
				payload: event["payload"],
				occurredAt: DateTime.makeUnsafe(event["occurredAt"] as string),
				backlinks: event["backlinks"] as Record<string, string>,
			})
			expect(String(toWireEventId(rehashed))).toBe(event["id"])
		})
		expect(footer.digest).toBe(digestOf(events.map((event) => String(event["id"]))))
	}
}

/** The segments with the line `at` of segment `key` changed by `change` (removed when it answers undefined). */
const withLine = (
	segments: ReadonlyMap<string, string>,
	key: string,
	at: (lines: ReadonlyArray<string>) => number,
	change: (line: string) => string | undefined
) => {
	const lines = linesOf(segments.get(key)!)
	const index = at(lines)
	const changed = change(lines[index]!)
	const next = changed === undefined ? lines.filter((_, i) => i !== index) : lines.map((l, i) => (i === index ? changed : l))
	expect(next.join("\n")).not.toBe(lines.join("\n"))
	return new Map([...segments, [key, next.join("\n") + "\n"]])
}

const lineOfTag = (tag: string) => (lines: ReadonlyArray<string>) =>
	lines.findIndex((line) => (JSON.parse(line) as { readonly tag?: unknown }).tag === tag)

describe("#229: export and import", () => {
	it.effect("#229: memory: export then import into an empty store holds the same events in the same order", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const source = yield* memoryStore
				yield* Effect.provide(libraryHistory(40), source)
				const { segments, to } = collected()
				const exporting: Effect.Effect<unknown, unknown> = Store.Export.run(source, { to })
				yield* exporting
				const target = yield* memoryStore
				const importing: Effect.Effect<unknown, unknown> = Store.Import.run(target, { from: sourceOf(segments) })
				yield* importing
				const before = yield* Effect.provide(readAll, source)
				expect(before).toHaveLength(40)
				expect(yield* Effect.provide(readAll, target)).toEqual(before)
				expect(yield* Effect.provide(countAll, source)).toBe(40)
				expect(yield* Effect.provide(countAll, target)).toBe(40)
			})
		)
	)

	it.effect("#229: segments name their position ranges and end with the digest of their ids", () =>
		Effect.scoped(
			Effect.gen(function* () {
				// 40 events, 16 a segment: three segments covering 1..40.
				const forty = yield* memoryStore
				yield* Effect.provide(libraryHistory(40), forty)
				const exported = collected()
				const exportForty: Effect.Effect<unknown, unknown> = Store.Export.run(forty, { to: exported.to, segmentSize: 16 })
				yield* exportForty
				const keys = keysInOrder(exported.segments)
				expect(keys.map(rangeOf)).toEqual([
					[1, 16],
					[17, 32],
					[33, 40],
				])
				checkSegments(exported.segments, yield* Effect.provide(readNodes, forty))

				// 7 events: one segment.
				const seven = yield* memoryStore
				yield* Effect.provide(libraryHistory(7), seven)
				const small = collected()
				const exportSeven: Effect.Effect<unknown, unknown> = Store.Export.run(seven, { to: small.to, segmentSize: 16 })
				yield* exportSeven
				expect(keysInOrder(small.segments).map(rangeOf)).toEqual([[1, 7]])
				checkSegments(small.segments, yield* Effect.provide(readNodes, seven))

				// A payload byte altered in one line of the second segment: the import fails, naming it.
				const second = keys[1]!
				const altered = withLine(exported.segments, second, lineOfTag("BookAdded"), (line) =>
					line.replace("Title", "Titlf")
				)
				const target = yield* memoryStore
				const importAltered: Effect.Effect<unknown, unknown> = Store.Import.run(target, { from: sourceOf(altered) })
				const alteredExit = yield* Effect.exit(importAltered)
				expect(Exit.isFailure(alteredExit)).toBe(true)
				expect(String(Exit.isFailure(alteredExit) && alteredExit.cause)).toContain(second)

				// A line dropped from the third segment: the import fails, naming it.
				const third = keys[2]!
				const dropped = withLine(exported.segments, third, lineOfTag("BookReturned"), () => undefined)
				const other = yield* memoryStore
				const importDropped: Effect.Effect<unknown, unknown> = Store.Import.run(other, { from: sourceOf(dropped) })
				const droppedExit = yield* Effect.exit(importDropped)
				expect(Exit.isFailure(droppedExit)).toBe(true)
				expect(String(Exit.isFailure(droppedExit) && droppedExit.cause)).toContain(third)
			})
		)
	)
})
