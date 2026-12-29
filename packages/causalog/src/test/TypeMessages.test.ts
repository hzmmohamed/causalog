/**
 * #371 (G8b, CH-2 and CH-3): what a chain's and a command's type errors say, and where. Each snippet is compiled
 * with the repository's tsgo against the source (the `@causalog/source` condition), under the package's `build/`
 * directory so that `causalog` resolves to the package itself, and the test reads each diagnostic's text and line.
 */
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"

const pkg = join(import.meta.dirname, "..", "..")
const tsgo = join(pkg, "..", "..", "node_modules", ".bin", "tsgo")

interface Diagnostic {
	readonly line: number
	readonly code: string
	/** The whole message, every line of it. */
	readonly text: string
	/** The message up to its first newline. */
	readonly firstLine: string
}

/** Compiles the snippets once, as one project, and returns each file's diagnostics. */
const compile = (name: string, files: Record<string, string>): Record<string, ReadonlyArray<Diagnostic>> => {
	// A directory of this run alone, removed after it, so runs in parallel in one checkout cannot collide.
	const dir = join(pkg, "build", `${name}-${process.pid}-${randomUUID().slice(0, 8)}`)
	const run = (() => {
		try {
			mkdirSync(dir, { recursive: true })
			for (const [file, source] of Object.entries(files)) writeFileSync(join(dir, file), source)
			const tsconfig = {
				compilerOptions: {
					strict: true,
					noEmit: true,
					module: "NodeNext",
					moduleResolution: "NodeNext",
					target: "ES2022",
					lib: ["ES2022", "DOM"],
					types: ["node"],
					customConditions: ["@causalog/source"],
					skipLibCheck: true,
				},
				include: Object.keys(files),
			}
			writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig, null, "\t"))
			return spawnSync(tsgo, ["-p", "tsconfig.json", "--pretty", "false"], { cwd: dir, encoding: "utf8" })
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})()
	if (run.error) throw run.error
	if (run.stderr.trim() !== "") throw new Error(`tsgo wrote to stderr: ${run.stderr}`)
	const found: Record<string, Array<{ line: number; code: string; lines: Array<string> }>> = {}
	for (const file of Object.keys(files)) found[file] = []
	let current: { line: number; code: string; lines: Array<string> } | undefined
	for (const output of run.stdout.split("\n")) {
		const start = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(output)
		if (start) {
			const file = start[1]!.replace(/\\/g, "/").split("/").pop()!
			current = { line: Number(start[2]), code: start[4]!, lines: [start[5]!] }
			;(found[file] ??= []).push(current)
		} else if (current && output.startsWith(" ")) {
			current.lines.push(output.trim())
		} else if (output.trim() !== "") {
			throw new Error(`tsgo printed a line that is not a diagnostic: ${output}`)
		}
	}
	return Object.fromEntries(
		Object.entries(found).map(([file, diagnostics]) => [
			file,
			diagnostics.map(({ line, code, lines }) => ({ line, code, text: lines.join("\n"), firstLine: lines[0]! })),
		])
	)
}

/** The 1-based line of `source` whose text, trimmed, is `line`; the snippet holds it exactly once. */
const lineOf = (source: string, line: string): number => {
	const lines = source.split("\n").map((text) => text.trim())
	const at = lines.indexOf(line)
	if (at === -1 || lines.indexOf(line, at + 1) !== -1) throw new Error(`the snippet does not hold ${line} once`)
	return at + 1
}

const header = `import { Effect, Schema as S } from "effect"
import { Model, Registry } from "causalog"
import { DraftEventChain } from "causalog/store"

const library = Registry.define({
	Catalog: {
		BookAdded: { payload: { title: S.String }, oneFactPer: ["title"] },
		MemberRegistered: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
	Lending: {
		BookLoaned: {
			payload: {},
			backlinks: { book: "BookAdded", member: "MemberRegistered" },
			oneFactPer: ["book", "member"],
		},
	},
})
const { Command } = Model.kit(library)
export const used = [Effect, Command, DraftEventChain] as const
`

const snippets = {
	// C2, first set: a node name used twice.
	"twice.ts": `${header}
export const twice = DraftEventChain.make(library)
	.add("a", { tag: "BookAdded", payload: { title: "Dune" }, backlinks: {} })
	.add("a", { tag: "BookAdded", payload: { title: "Emma" }, backlinks: {} })
`,
	// C2, second set: a mapping key that names no slot of the chain composed (it requires none).
	"compose.ts": `${header}
const register = DraftEventChain.make(library).add("member", { tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} })
const other = DraftEventChain.make(library).add("book", { tag: "BookAdded", payload: { title: "Dune" }, backlinks: {} })
export const composed = register.compose(other, { nope: "member" })
`,
	// C2's control: the same calls without a mistake.
	"clean.ts": `${header}
const register = DraftEventChain.make(library).add("member", { tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} })
const other = DraftEventChain.make(library)
	.add("a", { tag: "BookAdded", payload: { title: "Dune" }, backlinks: {} })
	.add("b", { tag: "BookAdded", payload: { title: "Emma" }, backlinks: {} })
	.add("loan", (ctx) => ({
		tag: "BookLoaned",
		payload: {},
		backlinks: { book: ctx.refs.a, member: ctx.input("borrower", "MemberRegistered") },
	}))
export const composed = register.compose(other, { borrower: "member" })
`,
	// C3, first set: emits BookAdded, adds a MemberRegistered.
	"outside-first.ts": `${header}
export const AddBook = Command.make("AddBook", {
	description: "Adds a book.",
	offline: true,
	input: { title: S.String },
	emits: ["BookAdded"],
	handle: (input, chain) =>
		chain.add("m", {
			tag: "MemberRegistered",
			payload: { name: input.title },
			backlinks: {},
		}),
})
`,
	// C3, second set: emits MemberRegistered, adds one, then a BookAdded.
	"outside-second.ts": `${header}
export const Register = Command.make("Register", {
	description: "Registers a member.",
	offline: true,
	input: { name: S.String },
	emits: ["MemberRegistered"],
	handle: (input, chain) =>
		chain
			.add("m", { tag: "MemberRegistered", payload: { name: input.name }, backlinks: {} })
			.add("b", {
				tag: "BookAdded",
				payload: { title: input.name },
				backlinks: {},
			}),
})
`,
	// G1: a handler within its emits.
	"within.ts": `${header}
export const AddBook = Command.make("AddBook", {
	description: "Adds a book.",
	offline: true,
	input: { title: S.String },
	emits: ["BookAdded"],
	handle: (input, chain) =>
		chain.add("book", { tag: "BookAdded", payload: { title: input.title }, backlinks: {} }),
})
`,
	// G1: a handler that returns a chain built outside it, of a tag outside its emits.
	"foreign.ts": `${header}
const foreign = DraftEventChain.make(library).add("m", { tag: "MemberRegistered", payload: { name: "Ada" }, backlinks: {} })
export const Foreign = Command.make("Foreign", {
	description: "Returns a chain built elsewhere.",
	offline: true,
	input: { title: S.String },
	emits: ["BookAdded"],
	handle: () => foreign,
})
`,
}

let compiled: Record<string, ReadonlyArray<Diagnostic>> | undefined
const compilation = () => (compiled ??= compile("criteria-371-type-messages", snippets))

describe("#371: type errors aimed at what the user wrote", () => {
	it.fails(
		"#371: a chain's type errors name the problem as a property, as a command's do",
		() => {
			const diagnostics = compilation()

			const twice = diagnostics["twice.ts"]!
			expect(twice).toHaveLength(1)
			expect(twice[0]!.text).toMatch(/\\?["']a\\?["']/)
			expect(twice[0]!.text).toContain("already defined")
			expect(twice[0]!.text).not.toContain("ChainTypeError")
			expect(twice[0]!.text).not.toContain("__error")

			const compose = diagnostics["compose.ts"]!
			expect(compose).toHaveLength(1)
			expect(compose[0]!.text).toMatch(/\\?["']nope\\?["']/)
			expect(compose[0]!.text).not.toContain("ChainTypeError")
			expect(compose[0]!.text).not.toContain("__error")

			// The check is a real one: a snippet with no mistake has no diagnostic.
			expect(diagnostics["clean.ts"]).toEqual([])
		},
		60_000
	)

	it.fails(
		"#371: a tag outside emits is refused at the tag the handler wrote, on the message's first line",
		() => {
			const diagnostics = compilation()

			const first = diagnostics["outside-first.ts"]!
			expect(first).toHaveLength(1)
			expect(first[0]!.line).toBe(lineOf(snippets["outside-first.ts"], `tag: "MemberRegistered",`))
			expect(first[0]!.firstLine).toMatch(/\\?["']MemberRegistered\\?["']/)

			const second = diagnostics["outside-second.ts"]!
			expect(second).toHaveLength(1)
			expect(second[0]!.line).toBe(lineOf(snippets["outside-second.ts"], `tag: "BookAdded",`))
			expect(second[0]!.firstLine).toMatch(/\\?["']BookAdded\\?["']/)
		},
		60_000
	)

	it(
		"#371: a handler within its emits compiles, and a chain built outside the handler is still refused",
		() => {
			const diagnostics = compilation()

			expect(diagnostics["within.ts"]).toEqual([])

			const foreign = diagnostics["foreign.ts"]!
			expect(foreign).toHaveLength(1)
			expect(foreign[0]!.text).toMatch(/\\?["']MemberRegistered\\?["']/)
		},
		60_000
	)
})
