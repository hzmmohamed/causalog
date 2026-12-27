// #208 (L05b): the AWS example wires the store and the wake from the resources the stack declares, with no
// environment variable written by hand. Read from the repository's files: the deploy itself is the owner's check.
import { describe, expect, it } from "@effect/vitest"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const repository = fileURLToPath(new URL("../../../../", import.meta.url))
const example = join(repository, "examples/aws")

/** The example's own `.ts` files: not its dependencies, build output or Alchemy's local state. */
const sourcesOf = (directory: string): Array<string> =>
	readdirSync(directory).flatMap((name) => {
		if (name === "node_modules" || name === "dist" || name === ".alchemy") return []
		const path = join(directory, name)
		if (statSync(path).isDirectory()) return sourcesOf(path)
		return name.endsWith(".ts") ? [path] : []
	})

/** The source without its comments, so a comment that names a call is not read as one. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")

/** A hand-written read of the environment. */
const readsEnvironment = /\bprocess\.env\b|\bConfig\.(string|redacted|url)\s*\(/

/** The namespace a file imports `@causalog/alchemy/Aws` as (`import * as CausalogAws from …`), if it does. */
const awsNamespaceOf = (source: string): string | undefined =>
	/import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']@causalog\/alchemy\/Aws["']/.exec(source)?.[1]

describe("the AWS example (#208)", () => {
	it("#208: the AWS example wires the store and the wake with no environment variable", () => {
		// Controls: the scans read what they claim to.
		expect(readsEnvironment.test('const url = process.env["DATABASE_URL"]')).toBe(true)
		expect(readsEnvironment.test('yield* Config.redacted("DATABASE_URL")')).toBe(true)
		expect(readsEnvironment.test("Effect.provide(CausalogAws.layerPostgres(registry, Events.cluster))")).toBe(false)
		expect(awsNamespaceOf('import * as CausalogAws from "@causalog/alchemy/Aws"')).toBe("CausalogAws")
		expect(code("a() // b()\n/* c() */ d()")).toBe("a() \n d()")

		expect(existsSync(example), "examples/aws exists").toBe(true)
		const files = sourcesOf(example)
		const sources = new Map(files.map((path) => [relative(example, path), code(readFileSync(path, "utf8"))]))
		expect(sources.has("alchemy.run.ts"), "the stack: examples/aws/alchemy.run.ts").toBe(true)

		// No hand-written environment variable anywhere in the example.
		expect([...sources].filter(([, source]) => readsEnvironment.test(source)).map(([path]) => path)).toEqual([])

		// A function module: it imports @causalog/alchemy/Aws as a namespace and calls its layerPostgres and wake.
		const functionModules = [...sources].filter(([path, source]) => {
			const namespace = awsNamespaceOf(source)
			if (path === "alchemy.run.ts" || namespace === undefined) return false
			const calls = (name: string) => new RegExp(`\\b${namespace}\\.${name}\\s*\\(`).test(source)
			return calls("layerPostgres") && calls("wake")
		})
		expect(functionModules.length, "a function module calls CausalogAws.layerPostgres and CausalogAws.wake").toBeGreaterThan(0)

		// wakeQueues is called once in the stack, so the writer and the drain name the same queues.
		const wakeQueuesCalls = [...sources].flatMap(([path, source]) =>
			[...source.matchAll(/\bwakeQueues\s*\(/g)].map(() => path)
		)
		expect(wakeQueuesCalls, "one wakeQueues call in the example").toHaveLength(1)
	})
})
