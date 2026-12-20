/**
 * `Export` and `Import` (BK01, `docs/architecture/operations.md` §1): the directory binding, and what an
 * import refuses. The format and the round trip on every store are in the criteria tests of #229 and the
 * conformance suite's export contract.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, FileSystem, Layer, Path, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import * as Export from "../Export.js"
import * as Filter from "../Filter.js"
import * as Import from "../Import.js"
import { Memory } from "../memory.js"
import { libraryRegistry } from "./libraryFixture.js"

/** A fresh memory store of the library, built in the test's scope. */
const memoryStore = Layer.build(Layer.fresh(Memory.layer(libraryRegistry)))

/** `count` members, one a chain. */
const members = (count: number) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.forEach(
			Array.from({ length: count }, (_, i) => i),
			(i) =>
				store.append(
					DraftEventChain.create(libraryRegistry).add("member", {
						tag: "MemberRegistered",
						payload: { name: `Member ${i}` },
						backlinks: {},
					})
				),
			{ discard: true }
		)
	)

const ids = Effect.flatMap(EventStore, (store) =>
	Effect.flatMap(store.query(Filter.tag(libraryRegistry, "MemberRegistered"), { decode: false }), Stream.runCollect)
).pipe(Effect.map((nodes) => Array.from(nodes, (node) => String(node.id))))

/** A file system in memory: what the directory binding uses of one. */
const memoryFileSystem = () => {
	const files = new Map<string, string>()
	const directories = new Set<string>()
	const layer = FileSystem.layerNoop({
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

/** The import of `segments` into a fresh memory store: its exit. */
const importExit = (segments: ReadonlyMap<string, string>) =>
	Effect.gen(function* () {
		const target = yield* memoryStore
		return yield* Effect.exit(Import.run(target, { from: Import.fromMemory(segments) }))
	})

/** The `SegmentRefused` an exit failed with. */
const refusal = (exit: Exit.Exit<unknown, unknown>) => {
	if (!Exit.isFailure(exit)) throw new Error("the import succeeded")
	const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")
	return (error as unknown as { readonly error: Import.SegmentRefused }).error
}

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
				expect(imported).toEqual({ segments: 3, events: 5 })
				expect(yield* Effect.provide(ids, target)).toEqual(yield* Effect.provide(ids, source))
			})
		)
	)

	it.effect("an empty store exports no segment, and importing none stores nothing", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const backup = Export.toMemory()
				expect(yield* Export.run(yield* memoryStore, { to: backup.to })).toEqual({ events: 0, segments: [] })
				const target = yield* memoryStore
				expect(yield* Import.run(target, { from: Import.fromMemory(backup.segments) })).toEqual({ segments: 0, events: 0 })
				expect(yield* Effect.provide(ids, target)).toEqual([])
			})
		)
	)

	it.effect("events appended after the export starts are not in it", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const source = yield* memoryStore
				yield* Effect.provide(members(3), source)
				const later = Effect.orDie(Effect.provide(members(1), source))
				const to: Export.SegmentSink = {
					// The first write happens after the export read its position.
					write: (key, text) => Effect.andThen(later, () => Effect.sync(() => void segments.set(key, text))),
				}
				const segments = new Map<string, string>()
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

	describe("an import refuses, naming the segment", () => {
		/** Six members exported in segments of three: `1-3.ndjson` and `4-6.ndjson`. */
		const exported = Effect.gen(function* () {
			const source = yield* memoryStore
			yield* Effect.provide(members(6), source)
			const backup = Export.toMemory()
			yield* Export.run(source, { to: backup.to, segmentSize: 3 })
			expect([...backup.segments.keys()]).toEqual(["1-3.ndjson", "4-6.ndjson"])
			return backup.segments
		})

		const changed = (segments: ReadonlyMap<string, string>, key: string, change: (text: string) => string) =>
			new Map([...segments].map(([k, text]) => [k, k === key ? change(text) : text]))

		it.effect("a key that names no position range", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* exported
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
					const segments = new Map([...(yield* exported), ["3-5.ndjson", "{}\n"]])
					const error = refusal(yield* importExit(segments))
					expect(error.segment).toBe("3-5.ndjson")
					expect(error.reason).toContain("1-3.ndjson")
				})
			)
		)

		it.effect("a footer that names other positions than the key, or is missing", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* exported
					const moved = new Map([...segments].map(([key, text]) => [key === "4-6.ndjson" ? "4-7.ndjson" : key, text]))
					expect(refusal(yield* importExit(moved)).segment).toBe("4-7.ndjson")
					const footless = changed(segments, "4-6.ndjson", (text) => text.split("\n").slice(0, 3).join("\n"))
					expect(refusal(yield* importExit(footless)).segment).toBe("4-6.ndjson")
					expect(refusal(yield* importExit(changed(segments, "4-6.ndjson", () => ""))).reason).toContain("no footer")
				})
			)
		)

		it.effect("a line that is not JSON, or not an event, names its line", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* exported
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

		it.effect("a tampered line: nothing of its segment is stored, the segments before it are", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* exported
					const tampered = changed(segments, "4-6.ndjson", (text) => text.replace("Member 3", "Member 9"))
					const target = yield* memoryStore
					const exit = yield* Effect.exit(Import.run(target, { from: Import.fromMemory(tampered) }))
					expect(refusal(exit)).toMatchObject({ segment: "4-6.ndjson", line: 1 })
					expect(yield* Effect.provide(ids, target)).toHaveLength(3)
					// Repeated with the segment whole, the import goes on where it stopped.
					yield* Import.run(target, { from: Import.fromMemory(segments) })
					expect(yield* Effect.provide(ids, target)).toHaveLength(6)
				})
			)
		)

		it.effect("a segment of another format", () =>
			Effect.scoped(
				Effect.gen(function* () {
					const segments = yield* exported
					const other = changed(segments, "1-3.ndjson", (text) => text.replace("causalog-segment/1", "causalog-segment/2"))
					expect(refusal(yield* importExit(other)).reason).toContain("footer")
				})
			)
		)
	})
})
