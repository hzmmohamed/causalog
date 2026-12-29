/**
 * #371 (G8b, AP-5): a command's wire types are named by its definition, `Api.InputOf`, `Api.SuccessOf` and
 * `Api.FailureOf`, and a client call's types read without the model. Each snippet is compiled with the repository's
 * tsgo against the source (the `@causalog/source` condition), under the package's `build/` directory so that
 * `@causalog/api` resolves to the package itself, and the test reads each diagnostic's text.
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

const header = `import type { Effect } from "effect"
import type { RpcClientError } from "effect/rpc"
import { Api } from "@causalog/api"
import { AddBook, LoanBook, library } from "../../src/test/fixture.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

const api = Api.make(library, { expose: { commands: [AddBook, LoanBook] } })
declare const client: Api.Client<typeof api>
type LoanCall = ReturnType<typeof client.LoanBook>
type AddCall = ReturnType<typeof client.AddBook>
declare const book: string
declare const member: string
declare const title: string
export type Used = [Effect.Effect<never>, RpcClientError.RpcClientError, Equal<1, 1>, LoanCall, AddCall]
export const values = [book, member, title] as const
`

const snippets = {
	// C4: the three helpers name what the client's calls take and give, for LoanBook and for AddBook.
	"helpers.ts": `${header}
export const loanInput: Equal<Api.InputOf<typeof LoanBook>, Parameters<typeof client.LoanBook>[0]> = true
export const loanSuccess: Equal<Api.SuccessOf<typeof LoanBook>, Effect.Success<LoanCall>> = true
export const loanFailure: Equal<Api.FailureOf<typeof LoanBook> | RpcClientError.RpcClientError, Effect.Error<LoanCall>> = true
export const addInput: Equal<Api.InputOf<typeof AddBook>, Parameters<typeof client.AddBook>[0]> = true
export const addSuccess: Equal<Api.SuccessOf<typeof AddBook>, Effect.Success<AddCall>> = true
export const addFailure: Equal<Api.FailureOf<typeof AddBook> | RpcClientError.RpcClientError, Effect.Error<AddCall>> = true
`,
	// C4's control: LoanBook can be refused, AddBook cannot, so their failures differ.
	"control.ts": `${header}
export const same: Equal<Api.FailureOf<typeof LoanBook>, Api.FailureOf<typeof AddBook>> = true
`,
	// C5, first set: a LoanBook call assigned to the wrong failure.
	"loan-call.ts": `${header}
export const call: Effect.Effect<unknown, "wrong"> = client.LoanBook({ book, member })
`,
	// C5, second set: an AddBook call assigned to the wrong success.
	"add-call.ts": `${header}
export const added: Effect.Effect<"wrong"> = client.AddBook({ title, member })
`,
}

let compiled: Record<string, ReadonlyArray<Diagnostic>> | undefined
const compilation = () => (compiled ??= compile("criteria-371-api-types", snippets))

const model = ["EventsOf<", "CommandsByName<", "DefinedRegistry<"]

describe("#371: a command's wire types by its definition", () => {
	it.fails(
		"#371: Api.InputOf, Api.SuccessOf and Api.FailureOf name a command's wire types by its definition",
		() => {
			const diagnostics = compilation()
			expect(diagnostics["helpers.ts"]).toEqual([])
			// The check is a real one: two failures that differ are not Equal.
			expect(diagnostics["control.ts"]).toHaveLength(1)
		},
		60_000
	)

	it.fails(
		"#371: a client call's types read without the model",
		() => {
			const diagnostics = compilation()

			const call = diagnostics["loan-call.ts"]!
			expect(call).toHaveLength(1)
			expect(call[0]!.text).toContain("RpcClientError")
			expect(call[0]!.text).toContain("BookAlreadyLoaned")
			for (const name of model) expect(call[0]!.text).not.toContain(name)

			const added = diagnostics["add-call.ts"]!
			expect(added).toHaveLength(1)
			for (const name of model) expect(added[0]!.text).not.toContain(name)
		},
		60_000
	)
})
