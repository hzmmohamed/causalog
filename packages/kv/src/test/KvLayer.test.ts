// The key-value store's options (#504, G6c: KV-1, KV-3): `Kv.layer` takes its `backing` (`Kv.Backing.memory()`), and
// its call metrics are labelled through `Kv.Metrics`. The keys the store writes do not move.
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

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
	it.effect("#504: Kv.layer takes its backing, and two prefixes over one backing stay apart", () =>
		Effect.gen(function* () {
			const backing = Kv.Backing.memory()
			const shipping: StoreLayer = Kv.layer(registry, { backing, prefix: "shipping:" })
			const billing: StoreLayer = Kv.layer(registry, { backing, prefix: "billing:" })

			expect(yield* appendAndCount("shipping", 2).pipe(Effect.provide(shipping))).toBe(2)
			expect(yield* appendAndCount("billing", 3).pipe(Effect.provide(billing))).toBe(3)
			expect(yield* appendAndCount("shipping-again", 0).pipe(Effect.provide(shipping))).toBe(2)
			const keys: ReadonlyArray<string> = backing.keys("")
			expect(keys.length).toBeGreaterThan(0)
			expect(keys.filter((key) => !key.startsWith("shipping:") && !key.startsWith("billing:"))).toEqual([])
			expect(backing.get("shipping:meta:instance")).toBeDefined()

			// The default prefix: the stored keys do not move.
			const plain = Kv.Backing.memory()
			const plainLayer: StoreLayer = Kv.layer(registry, { backing: plain })
			expect(yield* appendAndCount("plain", 1).pipe(Effect.provide(plainLayer))).toBe(1)
			expect(plain.get("causalog:meta:instance")).toBeDefined()
			expect(plain.keys("").some((key: string) => key.startsWith("causalog:event:"))).toBe(true)
		})
	)

	it.effect("#504: the key-value store's call metrics are labelled through Kv.Metrics", () =>
		Effect.gen(function* () {
			const withLabel: (label: string) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = Kv.Metrics.withLabel
			const unlabelled: string = Kv.Metrics.UNLABELLED
			expect(unlabelled).toBe("UNLABELLED")

			const run = (labelled: boolean) =>
				Effect.gen(function* () {
					const metrics: Array<Metric> = []
					const label = (name: string) => <A, E, R>(self: Effect.Effect<A, E, R>) => (labelled ? withLabel(name)(self) : self)
					const layer: StoreLayer = Kv.layer(registry, { backing: Kv.Backing.memory(), onMetric: (m: Metric) => metrics.push(m) })
					yield* Effect.gen(function* () {
						const events = yield* EventStore
						yield* events.append(threeEvents())
						yield* events.count(parts).pipe(label("parts"))
						yield* Stream.runCollect(events.query(parts)).pipe(label("rows"))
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

	it("#504: the key-value package exports its backing and metrics in the Kv namespace", async () => {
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

		// The exports the report lists, without its source paths (a source file may keep its name).
		const report = readFileSync(new URL("../../../../api/causalog-kv.api.md", import.meta.url), "utf8").replaceAll(/`src\/[^`]*`/g, "")
		for (const word of ["ListenableKeyValueStore", "StoreCallLabel", "withStoreCallLabel", "KvStoreMetric", "KvStoreOp"]) {
			expect(report).not.toMatch(new RegExp(`\\b${word}\\b`))
		}
		expect(report).toContain("| `Kv` |")
		expect(report).toContain("| `KvStoreOptions` |")
	})
})

/** A consumer of `@causalog/kv`'s published declarations, every `.d.ts` checked (`skipLibCheck: false`). */
const backingConsumer = `import { Kv } from "@causalog/kv"

export const own: Kv.Backing = {
	get: (key: string) => (key === "k" ? "v" : undefined),
	set: () => {},
	delete: () => false,
	keys: () => [],
	listen: () => () => {},
}

export class Mine implements Kv.Backing {
	get(key: string): string | undefined {
		return key === "k" ? "v" : undefined
	}
	set(_key: string, _value: string): void {}
	delete(_key: string): boolean {
		return false
	}
	keys(_prefix: string): ReadonlyArray<string> {
		return []
	}
	listen(_listener: (key: string) => void): () => void {
		return () => {}
	}
}

export const kept: Kv.Backing = Kv.Backing.memory()
`

describe("the backing's type (#582)", () => {
	it.fails(
		"#584: Kv.Backing is a plain type with a memory constructor, not a class",
		() => {
			expect(typeof Kv.Backing).toBe("object")
			const backing = Kv.Backing.memory()
			backing.set("k", "a value")
			expect(backing.get("k")).toBe("a value")

			// Under the package, so `@causalog/kv` resolves to its own published declarations through `exports`.
			const pkg = join(import.meta.dirname, "..", "..")
			const tsgo = join(pkg, "..", "..", "node_modules", ".bin", "tsgo")
			const dir = join(pkg, "build", "consumer-backing")
			rmSync(dir, { recursive: true, force: true })
			mkdirSync(dir, { recursive: true })
			const compilerOptions = {
				strict: true,
				skipLibCheck: false,
				noEmit: true,
				module: "NodeNext",
				moduleResolution: "NodeNext",
				target: "ES2022",
				lib: ["ES2022", "DOM", "DOM.Iterable"],
				types: ["node"],
			}
			writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["consumer.ts"] }, null, "\t"))
			const run = () => {
				const result = spawnSync(tsgo, ["-p", join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" })
				return { status: result.status, output: `${result.stdout}${result.stderr}` }
			}
			writeFileSync(join(dir, "consumer.ts"), backingConsumer)
			expect(run()).toEqual({ status: 0, output: "" })

			// The check is a real one: an object literal missing `listen` fails it.
			writeFileSync(
				join(dir, "consumer.ts"),
				`${backingConsumer}\nexport const partial: Kv.Backing = { get: () => undefined, set: () => {}, delete: () => false, keys: () => [] }\n`
			)
			const wrong = run()
			expect(wrong.status).not.toBe(0)
			expect(wrong.output).toContain("listen")
		},
		60_000
	)
})
