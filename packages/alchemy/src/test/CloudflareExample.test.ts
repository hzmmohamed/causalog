// #684 (L09b): the Cloudflare example puts the shipping model on one unit, with the stack's resources and no
// environment variable written by hand. Read from the repository's files, as AwsExample.test.ts reads examples/aws:
// running it under `alchemy dev` is its own test (examples/cloudflare/test/dev.test.ts), and the deploy is the owner's
// check.
import { describe, expect, it } from "@effect/vitest"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repository = fileURLToPath(new URL("../../../../", import.meta.url))
const example = join(repository, "examples/cloudflare")

/** The example's own `.ts` files: not its dependencies, build output or Alchemy's local state. */
const sourcesOf = (directory: string): Array<string> =>
	readdirSync(directory).flatMap((name) => {
		if (name === "node_modules" || name === "dist" || name === ".alchemy" || name === ".wrangler") return []
		const path = join(directory, name)
		if (statSync(path).isDirectory()) return sourcesOf(path)
		return name.endsWith(".ts") ? [path] : []
	})

/** The source without its comments, so a comment that names a call is not read as one. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")

/** A hand-written read of the environment. */
const readsEnvironment = /\bprocess\.env\b|\bimport\.meta\.env\b|\bConfig\.(string|redacted|url)\s*\(/

/** The switch a test run is asked with (`GES_ALCHEMY_DEV=1 pnpm test`), as examples/company's dev test reads it. */
const runSwitch = /process\.env\[\s*["']GES_ALCHEMY_DEV["']\s*\]/g

/** A database named by hand: a connection string, a Postgres or D1 binding, a SQL client. */
const namesDatabase = /postgres(ql)?:\/\/|\bDATABASE_URL\b|@causalog\/postgres|@effect\/sql-pg|\bHyperdrive\b|\bD1Database\b|\bPgClient\b|\blayerPostgres\b/

/** The namespace a file imports `module` as (`import * as Name from "module"`), if it does. */
const namespaceOf = (source: string, module: string): string | undefined =>
	new RegExp(`import\\s+\\*\\s+as\\s+([A-Za-z_$][\\w$]*)\\s+from\\s+["']${module.replace(/[/.]/g, "\\$&")}["']`).exec(source)?.[1]

/** The modules a source imports or re-exports. */
const importsOf = (source: string): Array<string> =>
	[...source.matchAll(/(?:^|[;\s])(?:import|export)\s[^"';]*?from\s+["']([^"']+)["']|(?:^|[;\s])import\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map(
		(match) => (match[1] ?? match[2] ?? match[3])!
	)

/** A package of causalog's or effect's own: `causalog`, `@causalog/…`, `effect`, `effect/…`. */
const isCausalogOrEffect = (module: string): boolean => /^(causalog|effect)(\/|$)|^@causalog\//.test(module)

/** A call of `name` in `source`, through the namespace `namespace`. */
const calls = (source: string, namespace: string, name: string): boolean => new RegExp(`\\b${namespace}\\.${name}\\s*\\(`).test(source)

/** The arguments of the first call `callee` matches (it ends at the call's `(`), up to the `)` that closes it. */
const argumentsOf = (source: string, callee: RegExp): string | undefined => {
	const match = callee.exec(source)
	if (match === null) return undefined
	const start = match.index + match[0].length
	let depth = 1
	for (let i = start; i < source.length; i++) {
		if ("([{".includes(source[i]!)) depth++
		else if (")]}".includes(source[i]!) && --depth === 0) return source.slice(start, i)
	}
	return source.slice(start)
}

describe("the Cloudflare example (#684)", () => {
	it.fails("#684: the Cloudflare example puts the shipping model on a unit with no environment variable", () => {
		// Controls: the scans read what they claim to.
		expect(readsEnvironment.test('const url = process.env["DATABASE_URL"]')).toBe(true)
		expect(readsEnvironment.test('yield* Config.redacted("DATABASE_URL")')).toBe(true)
		expect(readsEnvironment.test("CausalogCloudflare.unit(ShippingApi, { sync: {}, sockets: {} })")).toBe(false)
		expect('const enabled = process.env["GES_ALCHEMY_DEV"] === "1"'.replace(runSwitch, "")).not.toMatch(readsEnvironment)
		expect(namesDatabase.test('const url = "postgres://postgres@localhost:5432/ges"')).toBe(true)
		expect(namesDatabase.test('import { Postgres } from "@causalog/postgres"')).toBe(true)
		expect(namesDatabase.test('import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"')).toBe(false)
		expect(namespaceOf('import * as CausalogCloudflare from "@causalog/alchemy/Cloudflare"', "@causalog/alchemy/Cloudflare")).toBe("CausalogCloudflare")
		expect(importsOf('import { Schema as S } from "effect"\nimport type { X } from "./x.js"\nexport { Y } from "causalog"')).toEqual(["effect", "./x.js", "causalog"])
		expect(isCausalogOrEffect("@causalog/do")).toBe(true)
		expect(isCausalogOrEffect("alchemy")).toBe(false)
		expect(code("a() // b()\n/* c() */ d()")).toBe("a() \n d()")

		expect(existsSync(example), "examples/cloudflare exists").toBe(true)
		const files = sourcesOf(example)
		const sources = new Map(files.map((path) => [relative(example, path), code(readFileSync(path, "utf8"))]))
		const isTest = (path: string) => path.startsWith("test/") || path.endsWith(".test.ts")

		// The stack: Causalog.Gate and Causalog.UnitLayout, from @causalog/alchemy's root.
		const stack = sources.get("alchemy.run.ts")
		expect(stack, "the stack: examples/cloudflare/alchemy.run.ts").toBeDefined()
		const causalog = namespaceOf(stack!, "@causalog/alchemy")
		expect(causalog, "the stack imports @causalog/alchemy as a namespace").toBeDefined()
		expect(calls(stack!, causalog!, "Gate"), "the stack declares Causalog.Gate").toBe(true)
		expect(calls(stack!, causalog!, "UnitLayout"), "the stack declares Causalog.UnitLayout").toBe(true)

		// A Worker that calls CausalogCloudflare.unit with sync and sockets.
		const workers = [...sources].filter(([path, source]) => {
			const cloudflare = namespaceOf(source, "@causalog/alchemy/Cloudflare")
			if (isTest(path) || cloudflare === undefined || !calls(source, cloudflare, "unit")) return false
			const call = argumentsOf(source, new RegExp(`\\b${cloudflare}\\.unit\\s*\\(`))!
			return /\bsync\s*[:,}]/.test(call) && /\bsockets\s*[:,}]/.test(call)
		})
		expect(workers.map(([path]) => path), "a Worker calls CausalogCloudflare.unit with sync and sockets").toHaveLength(1)

		// And a test.
		expect([...sources.keys()].filter((path) => path.startsWith("test/") && path.endsWith(".test.ts")).length, "a test under test/").toBeGreaterThan(0)

		// No file reads the environment (a test's run switch aside) or names a database.
		expect([...sources].filter(([path, source]) => readsEnvironment.test(isTest(path) ? source.replace(runSwitch, "") : source)).map(([path]) => path)).toEqual([])
		expect([...sources].filter(([, source]) => namesDatabase.test(source)).map(([path]) => path)).toEqual([])

		// The model: the shipping model, and it imports only causalog packages and effect, its own modules included.
		const models = [...sources].filter(([path, source]) => !isTest(path) && /\bModel\.make\(\s*["']Shipping["']/.test(source))
		expect(models.map(([path]) => path), "one module makes the Shipping model").toHaveLength(1)
		const seen = new Set<string>()
		const outside: Array<string> = []
		const visit = (path: string) => {
			if (seen.has(path)) return
			seen.add(path)
			const source = sources.get(path)
			expect(source, `${path} is a file of the example`).toBeDefined()
			for (const module of importsOf(source!)) {
				if (module.startsWith(".")) visit(relative(example, resolve(example, dirname(path), module.replace(/\.js$/, ".ts"))))
				else if (!isCausalogOrEffect(module)) outside.push(`${path}: ${module}`)
			}
		}
		visit(models[0]![0])
		expect(outside).toEqual([])
	})
})
