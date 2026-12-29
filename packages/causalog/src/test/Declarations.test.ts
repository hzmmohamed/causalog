/**
 * #584 (G8a): the published declarations keep their names. A library that emits its own declarations exports what
 * it builds from causalog, a type error names the core's types by their own names and files, an id typed through
 * `import` is the one typed through `require`, and a CommonJS consumer still compiles. The library that emits
 * declarations is written outside the package, under the repository's `build/`, and reaches causalog as an
 * installed package, through a `node_modules` link, as a user's library would. The other consumers are written
 * under the package's `build/`, so `causalog` resolves to its own `dist` through `exports`. Each is compiled with
 * the repository's tsgo. The checks read `dist/`, which CI builds before it tests.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

import { describe, expect, it } from "@effect/vitest"

const pkg = join(import.meta.dirname, "..", "..")
const tsgo = join(pkg, "..", "..", "node_modules", ".bin", "tsgo")

/** Each consumer compiles once or twice, about half a second each against `dist`; more on a loaded runner. */
const timeout = 60_000

const base = {
	strict: true,
	skipLibCheck: true,
	module: "NodeNext",
	moduleResolution: "NodeNext",
	target: "ES2022",
	lib: ["ES2022", "DOM", "DOM.Iterable"],
	types: ["node"],
}

const emit = { ...base, declaration: true, emitDeclarationOnly: true, outDir: "out" }
const check = { ...base, noEmit: true }

/**
 * Writes `files` into a fresh `build/<name>`, with a tsconfig of `options` that includes them, and compiles it:
 * tsgo's exit status and everything it printed. A consumer given a `package.json` of its own is outside the
 * package's scope, so it reaches causalog as an installed one: `node_modules/causalog` links the package.
 */
const compile = (
	name: string,
	files: Record<string, string>,
	options: Record<string, unknown>,
	packageJson?: Record<string, unknown>
) => {
	const dir = join(pkg, "build", name)
	rmSync(dir, { recursive: true, force: true })
	mkdirSync(dir, { recursive: true })
	for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text)
	if (packageJson !== undefined) {
		writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson, null, "\t"))
		mkdirSync(join(dir, "node_modules"))
		symlinkSync(pkg, join(dir, "node_modules", "causalog"), "dir")
	}
	writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: options, include: Object.keys(files) }, null, "\t"))
	const run = spawnSync(tsgo, ["-p", join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" })
	return { dir, status: run.status, output: `${run.stdout}${run.stderr}` }
}

/** Every `import("…")` specifier in the `.d.ts` files under `dir`. */
const importSpecifiers = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".d.ts"))
		.flatMap((file) => [...readFileSync(join(dir, file), "utf8").matchAll(/import\("([^"]+)"\)/g)].map((m) => m[1]!))

/** The specifiers that are not a package's: relative, or holding `node_modules` or `dist/`. */
const notAPackage = (specifiers: ReadonlyArray<string>, packages: RegExp) =>
	specifiers.filter((s) => !packages.test(s) || s.includes("node_modules") || s.includes("dist/"))

const corePackages = /^(causalog|effect)(\/|$)/

/** The `.d.ts` files of the core's `dist` whose text holds `needle`, by file name. */
const declaredIn = (needle: string): ReadonlyArray<string> => {
	const dist = join(pkg, "dist")
	return readdirSync(dist, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".d.ts"))
		.filter((file) => readFileSync(join(dist, file), "utf8").includes(needle))
		.map((file) => basename(file))
}

const registry = `import { Schema as S } from "effect"
import { Registry } from "causalog"

export const library = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})
`

const model = `${registry}import { Model } from "causalog"

export const { Command, Query, Filter, Id } = Model.kit(library)

export const AddBook = Command.record("BookAdded", { offline: true })

export const Titles = Query.make("Titles", {
	description: "The catalogue's titles.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
	bound: { events: 1_000 },
})

export const Library = Model.make("Library", { events: library, commands: [AddBook], queries: [Titles], rules: [] })
`

const chain = `${registry}import { DraftEventChain } from "causalog/store"
import { Memory } from "causalog/memory"

export const lend = DraftEventChain.make(library).add("book", {
	tag: "BookAdded",
	payload: { title: "Dune", isbn: "978-0441013593" },
	backlinks: {},
})

export const store = Memory.layer(library)
`

const wrongEmits = `${registry}import { Model } from "causalog"
import { DraftEventChain } from "causalog/store"

const { Command } = Model.kit(library)

const foreign = DraftEventChain.make(library).add("m", { tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} })

export const Register = Command.make("Register", {
	description: "Declares a book.",
	offline: true,
	input: { name: S.String },
	emits: ["BookAdded"],
	handle: () => foreign,
})
`

/** The same registry in a CommonJS file: no effect import, since effect ships ESM only. */
const plainRegistry = `export const library = Registry.define({
	Catalog: {
		BookAdded: { payload: {}, oneFactPer: [] },
		MemberRegistered: { payload: {}, oneFactPer: [] },
	},
})
`

describe("Declarations that keep their names (#584)", () => {
	it(
		"#584: a library that emits declarations exports a kit, a model and a chain built from causalog",
		() => {
			// Outside the causalog package (under the repository's build/), reaching causalog as an installed package
			// does: node_modules/causalog links the package, so it resolves through exports to dist. Inside its own
			// package, TypeScript writes a relative specifier for a type no entry names.
			for (const [name, text] of [
				["declarations-model", model],
				["declarations-chain", chain],
			] as const) {
				const dir = join(pkg, "..", "..", "build", name)
				rmSync(dir, { recursive: true, force: true })
				mkdirSync(join(dir, "node_modules", "@types"), { recursive: true })
				symlinkSync(pkg, join(dir, "node_modules", "causalog"), "dir")
				symlinkSync(realpathSync(join(pkg, "node_modules", "effect")), join(dir, "node_modules", "effect"), "dir")
				symlinkSync(realpathSync(join(pkg, "node_modules", "@types", "node")), join(dir, "node_modules", "@types", "node"), "dir")
				writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }, null, "\t"))
				writeFileSync(join(dir, "library.ts"), text)
				writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: emit, include: ["library.ts"] }, null, "\t"))
				const run = spawnSync(tsgo, ["-p", join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" })
				const output = `${run.stdout}${run.stderr}`
				expect({ set: name, status: run.status, output }).toEqual({ set: name, status: 0, output: "" })
				expect(notAPackage(importSpecifiers(join(dir, "out")), corePackages)).toEqual([])
			}
		},
		timeout
	)

	it(
		"#584: a type error and a go-to-definition name the core's types by their own names",
		() => {
			const run = compile("declarations-message", { "library.ts": wrongEmits }, check)
			expect(run.status).not.toBe(0)
			expect(run.output).toContain("DraftEventChain")
			expect(run.output).not.toMatch(/\/dist\/[\w-]*-[\w-]{8}"\)/)
			expect(run.output).not.toMatch(/"\)\.[\w$]{1,3}</)

			// Go to definition: each type is declared in a file of its own name.
			const chainFiles = declaredIn("class DraftEventChain<")
			expect(chainFiles.length).toBeGreaterThan(0)
			for (const file of chainFiles) expect(file).toBe("DraftEventChain.d.ts")
			const modelFiles = declaredIn("interface Model<")
			expect(modelFiles.length).toBeGreaterThan(0)
			for (const file of modelFiles) expect(file).toBe("Model.d.ts")
		},
		timeout
	)

	it(
		"#584: an id typed through import is the same id typed through require",
		() => {
			const sets = [
				{
					name: "declarations-formats-id",
					cjs: `import type { EventId } from "causalog"

export const take = (id: EventId<"BookAdded">) => id
`,
					esm: `import type { EventId } from "causalog"
import { take } from "./cjs.cjs"

declare const id: EventId<"BookAdded">
export const taken = take(id)
`,
				},
				{
					name: "declarations-formats-idof",
					cjs: `import { Registry } from "causalog"

${plainRegistry}
export const take = (id: Registry.IdOf<typeof library, "MemberRegistered">) => id
`,
					esm: `import { Registry } from "causalog"
import { take } from "./cjs.cjs"

${plainRegistry}
declare const id: Registry.IdOf<typeof library, "MemberRegistered">
export const taken = take(id)
`,
				},
			]
			for (const set of sets) {
				const run = compile(set.name, { "cjs.cts": set.cjs, "esm.mts": set.esm }, check, { type: "module" })
				expect({ set: set.name, status: run.status, output: run.output }).toEqual({ set: set.name, status: 0, output: "" })
			}

			// EventId's JSDoc links what the root exports (GraphNode.ts itself still defines DistributedEventId).
			const graphNode = readFileSync(join(pkg, "src", "GraphNode.ts"), "utf8")
			const eventIdDoc = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*export type EventId\b/.exec(graphNode)?.[1]
			expect(eventIdDoc).toBeDefined()
			expect(eventIdDoc).not.toContain("DistributedEventId")
		},
		timeout
	)

	it(
		"#584: a CommonJS consumer under node16 compiles against the published declarations",
		() => {
			const consumer = `import { Registry } from "causalog"
import { DraftEventChain } from "causalog/store"
import type { EventId } from "causalog"

export const values = [Registry.define, DraftEventChain.make]
export function bookOf(id: EventId<"BookAdded">): string {
	return id
}
`
			const node16 = { ...check, module: "node16", moduleResolution: "node16" }
			const run = compile("declarations-commonjs", { "consumer.ts": consumer }, node16, { type: "commonjs" })
			expect({ status: run.status, output: run.output }).toEqual({ status: 0, output: "" })

			// The check is a real one: a name no entry exports fails it.
			const wrong = compile(
				"declarations-commonjs",
				{ "consumer.ts": consumer, "wrong.ts": `import { NoSuchExport } from "causalog"\n\nexport const wrong = NoSuchExport\n` },
				node16,
				{ type: "commonjs" }
			)
			expect(wrong.status).not.toBe(0)
			expect(wrong.output).toContain("NoSuchExport")
		},
		timeout
	)

	it(
		"#584: a schema a namespace re-exports is a value in the published declarations, and a type-only namespace is not",
		() => {
			const digest = `import { Schema as S } from "effect"
import { Actor } from "causalog"

export const digest = S.decodeUnknownSync(Actor.Digest)("sha256:9f86d081884c7d65")
`
			const value = compile("declarations-values", { "digest.ts": digest }, check)
			expect({ status: value.status, output: value.output }).toEqual({ status: 0, output: "" })

			const rule = `import { Rule } from "causalog"

export const always = Rule.always
`
			const typeOnly = compile("declarations-type-only", { "rule.ts": rule }, check)
			expect(typeOnly.status).not.toBe(0)
			expect(typeOnly.output).toContain("Rule")
		},
		timeout
	)
})
