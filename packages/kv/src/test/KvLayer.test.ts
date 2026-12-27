// The key-value store's options (#504, G6c: KV-1, KV-3): `Kv.layer` takes its `backing` (`Kv.Backing.memory()`), and
// its call metrics are labelled through `Kv.Metrics`. The keys the store writes do not move.
import { readFileSync } from "node:fs"

import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"
import type { Layer } from "effect"

import { EventStore, Registry } from "causalog"
import { DraftEventChain, makeLineageEventFilter } from "causalog/store"

import { Kv } from "../index.js"

const registry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
		Part: { payload: { name: S.String }, backlinks: { thing: "Thing" }, oneFactPer: ["name"] },
	},
})

const things = makeLineageEventFilter(registry, "Thing")
const parts = makeLineageEventFilter(registry, "Part")

/** A backing, as far as the tests read it. */
interface Backing {
	readonly get: (key: string) => string | undefined
	readonly keys: (prefix: string) => ReadonlyArray<string>
}

/** A measured store call, as far as the tests read it. */
interface Metric {
	readonly op: string
	readonly label: string
}

type StoreLayer = Layer.Layer<EventStore, unknown>

/** Appends `count` Things named `<prefix>-<i>` in one chain, then counts the Things the store holds. */
const appendAndCount = (prefix: string, count: number) =>
	Effect.gen(function* () {
		const events = yield* EventStore
		let chain = DraftEventChain.make(registry)
		for (let i = 0; i < count; i++) chain = chain.add(`t${i}`, { tag: "Thing", payload: { name: `${prefix}-${i}` }, backlinks: {} })
		if (count > 0) yield* events.append(chain)
		return yield* events.count(things)
	})

/** A thing and two parts of it. */
const threeEvents = () =>
	DraftEventChain.make(registry)
		.add("thing", { tag: "Thing", payload: { name: "a" }, backlinks: {} })
		.add("p1", (ctx) => ({ tag: "Part", payload: { name: "p1" }, backlinks: { thing: ctx.refs.thing } }))
		.add("p2", (ctx) => ({ tag: "Part", payload: { name: "p2" }, backlinks: { thing: ctx.refs.thing } }))

describe("key-value store options (#504)", () => {
	it.effect.fails("#504: Kv.layer takes its backing, and two prefixes over one backing stay apart", () =>
		Effect.gen(function* () {
			// @ts-expect-error #504: not built yet
			const backing: Backing = Kv.Backing.memory()
			// @ts-expect-error #504: not built yet
			const shipping: StoreLayer = Kv.layer(registry, { backing, prefix: "shipping:" })
			// @ts-expect-error #504: not built yet
			const billing: StoreLayer = Kv.layer(registry, { backing, prefix: "billing:" })

			expect(yield* appendAndCount("shipping", 2).pipe(Effect.provide(shipping))).toBe(2)
			expect(yield* appendAndCount("billing", 3).pipe(Effect.provide(billing))).toBe(3)
			expect(yield* appendAndCount("shipping-again", 0).pipe(Effect.provide(shipping))).toBe(2)
			const keys = backing.keys("")
			expect(keys.length).toBeGreaterThan(0)
			expect(keys.filter((key) => !key.startsWith("shipping:") && !key.startsWith("billing:"))).toEqual([])
			expect(backing.get("shipping:meta:instance")).toBeDefined()

			// The default prefix: the stored keys do not move.
			// @ts-expect-error #504: not built yet
			const plain: Backing = Kv.Backing.memory()
			// @ts-expect-error #504: not built yet
			const plainLayer: StoreLayer = Kv.layer(registry, { backing: plain })
			expect(yield* appendAndCount("plain", 1).pipe(Effect.provide(plainLayer))).toBe(1)
			expect(plain.get("causalog:meta:instance")).toBeDefined()
			expect(plain.keys("").some((key) => key.startsWith("causalog:event:"))).toBe(true)
		})
	)

	it.effect.fails("#504: the key-value store's call metrics are labelled through Kv.Metrics", () =>
		Effect.gen(function* () {
			// @ts-expect-error #504: not built yet
			const withLabel: (label: string) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = Kv.Metrics.withLabel
			// @ts-expect-error #504: not built yet
			const unlabelled: string = Kv.Metrics.UNLABELLED
			expect(unlabelled).toBe("UNLABELLED")

			const run = (labelled: boolean) =>
				Effect.gen(function* () {
					const metrics: Array<Metric> = []
					const label = (name: string) => <A, E, R>(self: Effect.Effect<A, E, R>) => (labelled ? withLabel(name)(self) : self)
					// @ts-expect-error #504: not built yet
					const layer: StoreLayer = Kv.layer(registry, { backing: Kv.Backing.memory(), onMetric: (m: Metric) => metrics.push(m) })
					yield* Effect.gen(function* () {
						const events = yield* EventStore
						yield* events.append(threeEvents())
						yield* events.count(parts).pipe(label("parts"))
						yield* Effect.flatMap(events.query(parts), Stream.runCollect).pipe(label("rows"))
					}).pipe(Effect.provide(layer))
					return metrics
				})

			const labelled = yield* run(true)
			expect(labelled.map((m) => m.op)).toEqual(["INDEX_BUILD", "PUBLISH", "APPEND", "QUERY_COUNT", "QUERY_STREAM"])
			expect(labelled.find((m) => m.op === "QUERY_COUNT")?.label).toBe("parts")
			expect(labelled.find((m) => m.op === "QUERY_STREAM")?.label).toBe("rows")

			const plain = yield* run(false)
			expect(plain.map((m) => m.op)).toEqual(["INDEX_BUILD", "PUBLISH", "APPEND", "QUERY_COUNT", "QUERY_STREAM"])
			expect(plain.find((m) => m.op === "QUERY_COUNT")?.label).toBe(unlabelled)
			expect(plain.find((m) => m.op === "QUERY_STREAM")?.label).toBe(unlabelled)
		})
	)

	it.fails("#504: the key-value package exports its backing and metrics in the Kv namespace", async () => {
		const pkg: Record<string, unknown> = await import("../index.js")
		const keys = Object.keys(pkg)
		expect(keys).toContain("Kv")
		expect(keys).toContain("streamStateBacking")
		for (const gone of ["ListenableKeyValueStore", "StoreCallLabel", "withStoreCallLabel"]) expect(keys).not.toContain(gone)

		const kv = pkg["Kv"] as Record<string, unknown>
		const namespace = Object.keys(kv)
		for (const name of ["layer", "layerTest", "Backing", "Metrics"]) expect(namespace).toContain(name)
		expect(typeof (kv["Backing"] as Record<string, unknown> | undefined)?.["memory"]).toBe("function")
		expect(typeof (kv["Metrics"] as Record<string, unknown> | undefined)?.["withLabel"]).toBe("function")

		const report = readFileSync(new URL("../../../../api/causalog-kv.api.md", import.meta.url), "utf8")
		for (const word of ["ListenableKeyValueStore", "StoreCallLabel", "withStoreCallLabel", "KvStoreMetric", "KvStoreOp"]) {
			expect(report).not.toMatch(new RegExp(`\\b${word}\\b`))
		}
		expect(report).toContain("| `Kv` |")
		expect(report).toContain("| `KvStoreOptions` |")
	})
})
