/**
 * #371 (G8b, AP-8): an Api whose commands read an actor that nothing provides is refused in words that name the
 * commands and the two ways to provide one: at the type, where `Api.toWebHandler` is called, and at run time, when a
 * command runs anyway. The type-level checks compile snippets with the repository's tsgo against the source (the
 * `@causalog/source` condition), under the package's `build/` directory.
 */
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit } from "effect"
import { Memory } from "causalog/memory"

import { Api } from "../index.js"
import { internalOf } from "../Internal.js"
import { AddBook, JoinLibrary, library, libraryRegistry, Titles } from "./fixture.js"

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

const header = `import { Context, Effect, Layer } from "effect"
import { Actor } from "causalog"
import { Memory } from "causalog/memory"
import { Api } from "@causalog/api"
import { AddBook, JoinLibrary, LibraryActor, Titles, library, libraryRegistry } from "../../src/test/fixture.js"

const api = Api.make(library, { expose: { commands: [AddBook, JoinLibrary], queries: [Titles] } })
export const used = [Context, Effect, Layer, Actor, LibraryActor, api] as const
`

const snippets = {
	// C6, first set: JoinLibrary reads the actor, and the services are a store alone.
	"unprovided.ts": `${header}
export const web = Api.toWebHandler(api, Memory.layer(libraryRegistry))
`,
	// C6, second set: a request context that provides no service.
	"empty-context.ts": `${header}
const only = Api.make(library, { expose: { commands: [JoinLibrary] } })
export const web = Api.toWebHandler(
	Api.withRequestContext(only, () => Effect.succeed(Context.empty())),
	Memory.layer(libraryRegistry)
)
`,
	// G2: the actor provided by a layer, and by the request context.
	"provided.ts": `${header}
export const byLayer = Api.toWebHandler(
	api,
	Layer.mergeAll(Memory.layer(libraryRegistry), Actor.layer(Actor.test()))
)
export const byContext = Api.toWebHandler(
	Api.withRequestContext(api, () => Effect.succeed(Context.make(LibraryActor, Actor.test({ app: { name: "Ada" } })))),
	Memory.layer(libraryRegistry)
)
`,
}

let compiled: Record<string, ReadonlyArray<Diagnostic>> | undefined
const compilation = () => (compiled ??= compile("criteria-371-actor-unprovided", snippets))

/** POSTs `body` to the command `name` of a web handler, and reads the answer's status and text. */
const post = async (web: ReturnType<typeof Api.toWebHandler>, name: string, body: unknown) => {
	const response = await web.fetch(
		new Request(`http://library.test/commands/${name}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		})
	)
	return { status: response.status, text: await response.text() }
}

describe("#371: an actor nothing provides", () => {
	it(
		"#371: serving an Api whose commands read an actor nothing provides says which commands and how to provide it",
		() => {
			const diagnostics = compilation()
			for (const file of ["unprovided.ts", "empty-context.ts"]) {
				const found = diagnostics[file]!
				expect(found, file).toHaveLength(1)
				expect(found[0]!.firstLine, file).toContain("JoinLibrary")
				expect(found[0]!.firstLine, file).toContain("Api.withAuthentication")
				expect(found[0]!.firstLine, file).toContain("Api.withRequestContext")
				expect(found[0]!.firstLine, file).not.toContain("AddBook")
			}
		},
		60_000
	)

	it("#371: a command run with no actor fails in words that say how to provide one", async () => {
		const expose = { commands: [AddBook, JoinLibrary], queries: [Titles] } as const

		const withDetail = Api.toWebHandler(Api.make(library, { expose, debug: true }), Memory.layer(libraryRegistry) as never)
		try {
			const joined = await post(withDetail, "JoinLibrary", {})
			expect(joined.status).toBe(500)
			const message: unknown = (JSON.parse(joined.text) as { readonly message?: unknown }).message
			expect(typeof message).toBe("string")
			expect(message).toContain("JoinLibrary")
			expect(message).toContain("Api.withAuthentication")
			expect(message).not.toContain("Service not found")
		} finally {
			await withDetail.dispose()
		}

		const quiet = Api.toWebHandler(Api.make(library, { expose }), Memory.layer(libraryRegistry) as never)
		try {
			const joined = await post(quiet, "JoinLibrary", {})
			expect(joined.status).toBe(500)
			for (const detail of ["JoinLibrary", "Service not found", "causalog/Actor"]) {
				expect(joined.text).not.toContain(detail)
			}
			// A command that reads no actor is not refused.
			const added = await post(quiet, "AddBook", { title: "Seeing Like a State", member: "Mary" })
			expect(added.status).toBeLessThan(400)
		} finally {
			await quiet.dispose()
		}
	})

	it(
		"#371: an Api whose actor is provided by a layer or by its request context compiles",
		() => {
			expect(compilation()["provided.ts"]).toEqual([])
		},
		60_000
	)
})

/** The plan and run-plan handlers of `name` in `api` (what `Api.layerMcp`'s confirmation flow calls), run over a memory store. */
const planRoutes = (api: Api.Any, name: string) => {
	const handlers = internalOf(api)
	const run = (effect: Effect.Effect<unknown, unknown, unknown>) =>
		Effect.runPromiseExit(effect.pipe(Effect.provide(Memory.layer(libraryRegistry))) as Effect.Effect<unknown, unknown>)
	return {
		plan: run(handlers.planners[name]!({}, undefined as never) as never),
		runPlan: run(
			handlers.planRunners[name]!({ input: {}, plan: { events: [], requirements: [] } }, undefined as never) as never
		),
	}
}

/** The text of a failed exit's cause; a success fails the test. */
const causeOf = (exit: Exit.Exit<unknown, unknown>): string => {
	expect(Exit.isFailure(exit)).toBe(true)
	return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
}

describe("an actor nothing provides, beyond the criteria", () => {
	it("a plan and a run of a plan with no actor die in words that name the command, with debug only", async () => {
		const expose = { commands: [AddBook, JoinLibrary] } as const
		const withDetail = planRoutes(Api.make(library, { expose, debug: true }), "JoinLibrary")
		for (const exit of [await withDetail.plan, await withDetail.runPlan]) {
			const text = causeOf(exit)
			expect(text).toContain("JoinLibrary")
			expect(text).toContain("Api.withAuthentication")
			expect(text).toContain("Api.withRequestContext")
			expect(text).not.toContain("Service not found")
		}

		const quiet = planRoutes(Api.make(library, { expose }), "JoinLibrary")
		for (const exit of [await quiet.plan, await quiet.runPlan]) {
			const text = causeOf(exit)
			for (const detail of ["JoinLibrary", "Service not found", "causalog/Actor"]) expect(text).not.toContain(detail)
		}
	})

	it(
		"a services layer that provides no store is refused naming what it lacks",
		() => {
			const found = compile("actor-unprovided-store", {
				"no-store.ts": `${header}
const books = Api.make(library, { expose: { commands: [AddBook] } })
export const web = Api.toWebHandler(books, Layer.empty)
`,
			})["no-store.ts"]!
			expect(found).toHaveLength(1)
			expect(found[0]!.text).toContain("EventStore")
			expect(found[0]!.text).not.toContain("'any'")
		},
		60_000
	)
})
