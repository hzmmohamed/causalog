/**
 * #584 (G8a): a library that emits its own declarations exports an Api built from its model, and the MCP layer
 * whose `confirm` hands out proposals. The consumer is written under the package's `build/`, so `causalog` and
 * `@causalog/api` resolve to their `dist` through `exports`, and compiled with the repository's tsgo. The check reads
 * `dist/`, which CI builds before it tests.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"

const pkg = join(import.meta.dirname, "..", "..")
const tsgo = join(pkg, "..", "..", "node_modules", ".bin", "tsgo")

/** Each set compiles once, about half a second against `dist`; more on a loaded runner. */
const timeout = 60_000

const emit = {
	strict: true,
	skipLibCheck: true,
	declaration: true,
	emitDeclarationOnly: true,
	outDir: "out",
	module: "NodeNext",
	moduleResolution: "NodeNext",
	target: "ES2022",
	lib: ["ES2022", "DOM", "DOM.Iterable"],
	types: ["node"],
}

/** Writes `library.ts` into a fresh `build/<name>` and emits its declarations: tsgo's exit status and output. */
const compile = (name: string, text: string) => {
	const dir = join(pkg, "build", name)
	rmSync(dir, { recursive: true, force: true })
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, "library.ts"), text)
	writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: emit, include: ["library.ts"] }, null, "\t"))
	const run = spawnSync(tsgo, ["-p", join(dir, "tsconfig.json")], { cwd: dir, encoding: "utf8" })
	return { dir, status: run.status, output: `${run.stdout}${run.stderr}` }
}

/** Every `import("…")` specifier in the `.d.ts` files under `dir`. */
const importSpecifiers = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".d.ts"))
		.flatMap((file) => [...readFileSync(join(dir, file), "utf8").matchAll(/import\("([^"]+)"\)/g)].map((m) => m[1]!))

/** The specifiers that are not a package's (causalog, @causalog/api or effect): relative, or into a `dist`. */
const notAPackage = (specifiers: ReadonlyArray<string>) =>
	specifiers.filter(
		(s) => !/^(causalog|@causalog\/api|effect)(\/|$)/.test(s) || s.includes("node_modules") || s.includes("dist/")
	)

const model = `import { Schema as S } from "effect"
import { Model, Registry } from "causalog"
import { Api } from "@causalog/api"

export const library = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String, isbn: S.String }, oneFactPer: ["isbn"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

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

export const LibraryApi = Api.make(Library, { expose: { commands: [AddBook], queries: [Titles] } })
`

const mcp = `${model}
export const mcp = Api.layerMcp(LibraryApi, { tools: { confirm: "all" } })

export const confirmAdd = (id: string) => Api.confirm(LibraryApi, id)
`

describe("Declarations that keep their names (#584)", () => {
	it.fails(
		"#584: a library exports an Api and its MCP layer, with declarations",
		() => {
			for (const [name, text] of [
				["declarations-api", model],
				["declarations-mcp", mcp],
			] as const) {
				const run = compile(name, text)
				expect({ set: name, status: run.status, output: run.output }).toEqual({ set: name, status: 0, output: "" })
				expect(notAPackage(importSpecifiers(join(run.dir, "out")))).toEqual([])
			}
		},
		timeout
	)
})
