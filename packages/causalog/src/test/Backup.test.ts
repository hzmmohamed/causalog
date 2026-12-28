/**
 * `Export` and `Import` (BK01, `docs/architecture/operations.md` §1): the directory binding, the chain of
 * footers, the pending state, and what an import refuses. The round trip on every store is in the criteria
 * tests of #229 and the conformance suite's export contract.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, FileSystem, Layer, Path, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import * as Export from "../Export.js"
import * as Filter from "../Filter.js"
import * as Import from "../Import.js"
import { Memory } from "../memory.js"
import { segmentText } from "../Segments.js"
import { SyncInbox, SyncQueue } from "../SyncPorts.js"
import { libraryRegistry } from "./libraryFixture.js"
import { stored } from "./registryEvolutionFixtures.js"

import type { Context } from "effect"
import type { EventIdBrand } from "../GraphNode.js"
import type { SegmentLine } from "../Segments.js"

/** A fresh memory store of the library, built in the test's scope. */
const memoryStore = Layer.build(Layer.fresh(Memory.layer(libraryRegistry)))

/** `count` members, one a chain, named from `first` on. */
const members = (count: number, first = 0) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.forEach(
			Array.from({ length: count }, (_, i) => first + i),
			(i) =>
				store.append(
					DraftEventChain.make(libraryRegistry).add("member", {
						tag: "MemberRegistered",
						payload: { name: `Member ${i}` },
						backlinks: {},
					})
				),
			{ discard: true }
		)
	)

const every = Filter.tag(libraryRegistry, ...(Object.keys(libraryRegistry.events) as Array<never>))

/** The ids of every event the store holds, in its order. */
const ids = Effect.flatMap(EventStore, (store) => Effect.flatMap(store.query(every, { decode: false }), Stream.runCollect)).pipe(
	Effect.map((nodes) => Array.from(nodes, (node) => String(node.id)))
)

/** The ids of the events the store still has to send. */
const pendingIds = Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("test")).pipe(
	Effect.map((chains) => chains.flatMap((chain) => chain.events.map((event) => String(event.id))).sort())
)

/** A file system in memory: what the directory binding uses of one. */
const memoryFileSystem = () => {
	const files = new Map<string, string>()
	const directories = new Set<string>()
	const layer = FileSystem.layerNoop({
		exists: (path) => Effect.sync(() => directories.has(path) || [...files.keys()].some((file) => file.startsWith(`${path}/`))),
		makeDirectory: (path) => Effect.sync(() => void directories.add(path)),
		writeFileString: (path, data) => Effect.sync(() => void files.set(path, data)),
		rename: (from, to) =>
			Effect.sync(() => {
				files.set(to, files.get(from)!)
				files.delete(from)
			}),
		readDirectory: (path) =>
			Effect.sync(() => [...files.keys()].filter((file) => file.startsWith(`${path}/`)).map((file) => file.slice(path.length + 1))),
		readFileString: (path) => Effect.sync(() => files.get(path)!),
	})
	return { files, directories, layer: Layer.merge(layer, Path.layer) }
}

/** The import of `segments` into `target` (a fresh memory store when absent): its exit. */
const importExit = (segments: ReadonlyMap<string, string>, target?: Context.Context<SyncInbox>) =>
	Effect.gen(function* () {
		const into = target ?? (yield* memoryStore)
		return yield* Effect.exit(Import.run(into, { from: Import.fromMemory(segments) }))
	})

/** The `SegmentRefused` an exit failed with. */
const refusal = (exit: Exit.Exit<unknown, unknown>) => {
	if (!Exit.isFailure(exit)) throw new Error("the import succeeded")
	const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")
	if (error === undefined) throw new Error(`the import did not fail with an error: ${String(exit.cause)}`)
	return (error as unknown as { readonly error: Import.SegmentRefused }).error
}

/** A segment's lines, without its footer. */
const linesOf = (text: string): Array<SegmentLine> =>
	text
		.split("\n")
		.filter((line) => line.length > 0)
		.slice(0, -1)
		.map((line) => JSON.parse(line) as SegmentLine)

/** Nine members exported in segments of three: `1-3.ndjson`, `4-6.ndjson` and `7-9.ndjson`. */
const nineInThrees = Effect.gen(function* () {
	const source = yield* memoryStore
	yield* Effect.provide(members(9), source)
	const backup = Export.toMemory()
	yield* Export.run(source, { to: backup.to, segmentSize: 3 })
	expect([...backup.segments.keys()]).toEqual(["1-3.ndjson", "4-6.ndjson", "7-9.ndjson"])
	return backup.segments
})

const without = (segments: ReadonlyMap<string, string>, key: string) => new Map([...segments].filter(([k]) => k !== key))

const changed = (segments: ReadonlyMap<string, string>, key: string, change: (text: string) => string) =>
	new Map([...segments].map(([k, text]) => [k, k === key ? change(text) : text]))

/** The footer of a segment's text. */
const footerOf = (text: string) => JSON.parse(text.trim().split("\n").at(-1)!) as Record<string, unknown>

describe("Export and Import", () => {
	it.effect("a directory: one file a segment, named by its key, and nothing half written; read back whole", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const source = yield* memoryStore
				yield* Effect.provide(members(5), source)
				const disk = memoryFileSystem()
				const exported = yield* Effect.gen(function* () {
					const to = yield* Export.toDirectory("/backups/library")
					return yield* Export.run(source, { to, segmentSize: 2 })
				}).pipe(Effect.provide(disk.layer))
				expect(exported.segments.map((segment) => segment.key)).toEqual(["1-2.ndjson", "3-4.ndjson", "5-5.ndjson"])
				expect(exported.events).toBe(5)
				expect([...disk.directories]).toEqual(["/backups/library"])
				expect([...disk.files.keys()].sort()).toEqual([
					"/backups/library/1-2.ndjson",
					"/backups/library/3-4.ndjson",
					"/backups/library/5-5.ndjson",
				])
				// Another file in the directory is not a segment.
				disk.files.set("/backups/library/README.txt", "not a segment")

				const target = yield* memoryStore
				const imported = yield* Effect.gen(function* () {
					const from = yield* Import.fromDirectory("/backups/library")
					return yield* Import.run(target, { from })
				}).pipe(Effect.provide(disk.layer))
				expect(imported).toEqual({ segments: 3, events: 5, pending: 5 })
				expect(yield* Effect.provide(ids, target)).toEqual(yield* Effect.provide(ids, source))
			})
		)
	)

	it.effect("a directory that holds anything is refused, and nothing is written into it", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const disk = memoryFileSystem()
				// An older export, of a store that has since grown and lost an event.
				disk.files.set("/backups/library/1-3.ndjson", "an older segment")
				const refused = yield* Effect.flip(Export.toDirectory("/backups/library")).pipe(Effect.provide(disk.layer))
				expect(refused).toMatchObject({
					_tag: "DestinationNotEmpty",
					directory: "/backups/library",
					entries: ["1-3.ndjson"],
				})
				expect([...disk.files.keys()]).toEqual(["/backups/library/1-3.ndjson"])
				// An empty directory is fine.
				disk.directories.add("/backups/empty")
				yield* Export.toDirectory("/backups/empty").pipe(Effect.provide(disk.layer))
			})
		)
	)

	it.effect("an empty store exports one empty, last segment, which imports as nothing", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const backup = Export.toMemory()
				const exported = yield* Export.run(yield* memoryStore, { to: backup.to })
				expect(exported).toMatchObject({ events: 0, pending: 0 })
				expect([...backup.segments.keys()]).toEqual(["0-0.ndjson"])
				expect(footerOf(backup.segments.get("0-0.ndjson")!)).toMatchObject({ from: 0, to: 0, after: 0, count: 0, last: true })
				const target = yield* memoryStore
				expect(yield* Import.run(target, { from: Import.fromMemory(backup.segments) })).toEqual({
					segments: 1,
					events: 0,
					pending: 0,
				})
				expect(yield* Effect.provide(ids, target)).toEqual([])
			})
		)
	)

	it.effect("events appended after the export starts are not in it", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const source = yield* memoryStore
				yield* Effect.provide(members(3), source)
				const later = Effect.orDie(Effect.provide(members(1, 3), source))
				const segments = new Map<string, string>()
				const to: Export.SegmentSink = {
					// The first write happens after the export read its position.
					write: (key, text) => Effect.andThen(later, () => Effect.sync(() => void segments.set(key, text))),
				}
				const exported = yield* Export.run(source, { to, segmentSize: 10 })
				expect(exported.events).toBe(3)
				expect([...segments.keys()]).toEqual(["1-3.ndjson"])
			})
		)
	)

	it.effect("a segment size that is not a positive integer is a defect", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const source = yield* memoryStore
				for (const segmentSize of [0, -1, 1.5]) {
					const exit = yield* Effect.exit(Export.run(source, { to: Export.toMemory().to, segmentSize }))
					expect(Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Die")).toBe(true)
				}
			})
		)
	)

	it.effect("the footers chain the segments: each names where the one before ended, and the last says so", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const segments = yield* nineInThrees
				expect([...segments.values()].map(footerOf).map(({ from, to, after, last }) => ({ from, to, after, last }))).toEqual([
					{ from: 1, to: 3, after: 0, last: undefined },
					{ from: 4, to: 6, after: 3, last: undefined },
					{ from: 7, to: 9, after: 6, last: true },
				])
			})
		)
	)

	describe("pending events", () => {
		it.effect("an event pending on the exporting store is pending on the importing one; a received one is received", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const source = yield* memoryStore
					// Received from a hub: a member another store wrote.
					yield* Effect.flatMap(SyncInbox, (inbox) =>
						inbox.insertReplicatedEvent(stored("MemberRegistered", { name: "Remote" }, {}))
					).pipe(Effect.provide(source))
					yield* Effect.provide(members(2), source)
					const pendingBefore = yield* Effect.provide(pendingIds, source)
					expect(pendingBefore).toHaveLength(2)

					const backup = Export.toMemory()
					const exported = yield* Export.run(source, { to: backup.to })
					expect(exported.pending).toBe(2)
					const lines = linesOf([...backup.segments.values()][0]!)
					expect(lines.map((line) => line.pending)).toEqual([undefined, true, true])

					const target = yield* memoryStore
					const imported = yield* Import.run(target, { from: Import.fromMemory(backup.segments) })
					expect(imported.pending).toBe(2)
					expect(yield* Effect.provide(pendingIds, target)).toEqual(pendingBefore)
					expect(yield* Effect.provide(ids, target)).toEqual(yield* Effect.provide(ids, source))
				})
			)
		)

		it.effect("an event the importing store holds already keeps its state", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const source = yield* memoryStore
					yield* Effect.provide(members(2), source)
					const backup = Export.toMemory()
					yield* Export.run(source, { to: backup.to })
					const target = yield* memoryStore
					// The target holds both as received before the import.
					yield* Import.run(target, { from: Import.fromMemory(new Map([...backup.segments].map(([k, t]) => [k, t.replaceAll(',"pending":true', "")]))) })
					expect(yield* Effect.provide(pendingIds, target)).toEqual([])
					yield* Import.run(target, { from: Import.fromMemory(backup.segments) })
					expect(yield* Effect.provide(pendingIds, target)).toEqual([])
				})
			)
		)
	})

	describe("an import refuses, naming the segment", () => {
		it.effect("a key that names no position range", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					const renamed = new Map([...segments].map(([key, text]) => [key === "4-6.ndjson" ? "latest.ndjson" : key, text]))
					const error = refusal(yield* importExit(renamed))
					expect(error.segment).toBe("latest.ndjson")
					expect(error.message).toContain("latest.ndjson")
				})
			)
		)

		it.effect("segments whose ranges overlap", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = new Map([...(yield* nineInThrees), ["3-5.ndjson", "{}\n"]])
					const error = refusal(yield* importExit(segments))
					expect(error.segment).toBe("3-5.ndjson")
					expect(error.reason).toContain("1-3.ndjson")
				})
			)
		)

		it.effect("a footer that names other positions than the key, or is missing", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					const moved = new Map([...segments].map(([key, text]) => [key === "7-9.ndjson" ? "7-10.ndjson" : key, text]))
					expect(refusal(yield* importExit(moved)).segment).toBe("7-10.ndjson")
					const footless = changed(segments, "4-6.ndjson", (text) => text.split("\n").slice(0, 3).join("\n"))
					expect(refusal(yield* importExit(footless)).segment).toBe("4-6.ndjson")
					expect(refusal(yield* importExit(changed(segments, "4-6.ndjson", () => ""))).reason).toContain("no footer")
				})
			)
		)

		it.effect("a line that is not JSON, or not an event, names its line", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					const broken = changed(segments, "1-3.ndjson", (text) => text.replace(/^\{/, "{{"))
					expect(refusal(yield* importExit(broken))).toMatchObject({ segment: "1-3.ndjson", line: 1 })
					const notEvent = changed(segments, "1-3.ndjson", (text) => {
						const lines = text.split("\n")
						lines[1] = JSON.stringify({ hello: "world" })
						return lines.join("\n")
					})
					expect(refusal(yield* importExit(notEvent))).toMatchObject({ segment: "1-3.ndjson", line: 2 })
				})
			)
		)

		it.effect("a line not in canonical form (U+0000, a lone surrogate) names its line, and nothing is stored", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					for (const bad of ["\\u0000", "\\ud800"]) {
						const target = yield* memoryStore
						const broken = changed(segments, "4-6.ndjson", (text) => text.replace("Member 4", `Member ${bad}`))
						const error = refusal(yield* importExit(broken, target))
						expect(error).toMatchObject({ segment: "4-6.ndjson", line: 2 })
						expect(error.reason).toContain("canonical")
						expect((error.cause as { readonly _tag?: unknown })._tag).toBe("PayloadNotCanonical")
						expect(yield* Effect.provide(ids, target)).toEqual([])
					}
				})
			)
		)

		it.effect("a tampered line: nothing is stored", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					const tampered = changed(segments, "4-6.ndjson", (text) => text.replace("Member 3", "Member 99"))
					const target = yield* memoryStore
					expect(refusal(yield* importExit(tampered, target))).toMatchObject({ segment: "4-6.ndjson", line: 1 })
					expect(yield* Effect.provide(ids, target)).toEqual([])
				})
			)
		)

		it.effect("a segment of another format", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					const other = changed(segments, "1-3.ndjson", (text) => text.replace("causalog-segment/1", "causalog-segment/2"))
					expect(refusal(yield* importExit(other)).reason).toContain("footer")
				})
			)
		)

		it.effect("a segment missing between two: the one after it names the positions, and nothing is stored", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					const target = yield* memoryStore
					const error = refusal(yield* importExit(without(segments, "4-6.ndjson"), target))
					expect(error.segment).toBe("7-9.ndjson")
					expect(error.reason).toContain("positions 4-6")
					expect(yield* Effect.provide(ids, target)).toEqual([])
				})
			)
		)

		it.effect("the first segment missing", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const error = refusal(yield* importExit(without(yield* nineInThrees, "1-3.ndjson")))
					expect(error.segment).toBe("4-6.ndjson")
					expect(error.reason).toContain("positions 1-3")
				})
			)
		)

		it.effect("the last segment missing: the one before it says the export's end is not there, and nothing is stored", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* nineInThrees
					const target = yield* memoryStore
					const error = refusal(yield* importExit(without(segments, "7-9.ndjson"), target))
					expect(error.segment).toBe("4-6.ndjson")
					expect(error.reason).toContain("last segment is missing")
					expect(error.reason).toContain("after position 6")
					expect(yield* Effect.provide(ids, target)).toEqual([])
				})
			)
		)

		it.effect("no segment at all", () =>
			Effect.scoped(
				Effect.gen(function* () {
					expect(refusal(yield* importExit(new Map())).reason).toContain("no segment")
				})
			)
		)

		it.effect("the store refuses an event after the first batch: the batches before it stay stored, a re-run goes on", () =>
			Effect.scoped(
				Effect.gen(function* () {
					// A book, 500 members, and a loan of the book to the first member: 502 events.
					const source = yield* memoryStore
					const book = yield* Effect.flatMap(EventStore, (store) =>
						store.append(
							DraftEventChain.make(libraryRegistry).add("book", {
								tag: "BookAdded",
								payload: { title: "Seeing Like a State", isbn: "978-0300078152" },
								backlinks: {},
							})
						)
					).pipe(Effect.provide(source))
					yield* Effect.provide(members(500), source)
					const first = (yield* Effect.provide(ids, source))[1]!
					yield* Effect.flatMap(EventStore, (store) =>
						store.append(
							DraftEventChain.make(libraryRegistry).add("loan", {
								tag: "BookLoaned",
								payload: {},
								backlinks: { book: book.ids.book, member: first as EventIdBrand<"MemberRegistered"> },
							})
						)
					).pipe(Effect.provide(source))
					const backup = Export.toMemory()
					yield* Export.run(source, { to: backup.to })
					expect([...backup.segments.keys()]).toEqual(["1-502.ndjson"])

					// The book's line dropped, the segment written again whole around what is left: its own checks pass,
					// and its 501st event, the loan, backlinks a book the target does not hold.
					const lines = linesOf(backup.segments.get("1-502.ndjson")!).slice(1)
					const bookless = new Map([["2-502.ndjson", segmentText({ from: 2, to: 502, after: 0, last: true }, lines)]])
					const target = yield* memoryStore
					const error = refusal(yield* importExit(bookless, target))
					expect(error.segment).toBe("2-502.ndjson")
					expect((error.cause as { readonly _tag?: unknown })._tag).toBe("CausalParentMissing")
					expect(error.reason).toContain("the batches before it are stored")
					expect(yield* Effect.provide(ids, target)).toHaveLength(500)

					// Repeated with the whole export, the import goes on where it stopped (the target's order is its own).
					expect(yield* Import.run(target, { from: Import.fromMemory(backup.segments) })).toMatchObject({ events: 502 })
					expect((yield* Effect.provide(ids, target)).sort()).toEqual((yield* Effect.provide(ids, source)).sort())
				})
			)
		)
	})
})
