import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import ts from "typescript"
import { afterAll, describe, expect, it } from "vitest"

import { writeTemplate } from "../template.ts"
import { create, packageManager, packageName, parseArgs, TargetNotEmpty } from "../src/create.ts"

const work = mkdtempSync(join(tmpdir(), "create-causalog-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))
const template = join(work, "template")
writeTemplate(template)

const files = (dir: string, prefix = ""): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? files(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]
	)

describe("the template", () => {
	it("is the guide's end state: its sources, the memory-store tests, and the project files", () => {
		expect(files(template).sort()).toEqual([
			"AGENTS.md",
			"CLAUDE.md",
			"README.md",
			"gitignore",
			"package.json",
			"src/api.ts",
			"src/commands.ts",
			"src/database.ts",
			"src/events.ts",
			"src/first.ts",
			"src/migrate.ts",
			"src/model.ts",
			"src/offline.ts",
			"src/queries.ts",
			"src/server.ts",
			"test/commands.test.ts",
			"test/events.test.ts",
			"test/offline.test.ts",
			"test/queries.test.ts",
			"test/serve.test.ts",
			"test/verify.test.ts",
			"tsconfig.json",
			"vitest.config.ts",
		])
	})

	it("names the published packages by version, not by workspace range", () => {
		const manifest = readFileSync(join(template, "package.json"), "utf8")
		expect(manifest).not.toContain("workspace:")
		const deps = (JSON.parse(manifest) as { dependencies: Record<string, string> }).dependencies
		expect(deps["causalog"]).toMatch(/^\^\d+\.\d+\.\d+/)
	})

	it("points at the published guide, without the pages' region markers", () => {
		const commands = readFileSync(join(template, "src", "commands.ts"), "utf8")
		expect(commands).toContain("https://hzmmohamed.github.io/causalog/guide/commands")
		expect(commands).not.toContain("docs-site/")
		expect(commands).not.toContain("#region")
	})
})

describe("create", () => {
	it("copies the template and names the package after the folder", () => {
		const target = join(work, "My App")
		expect(create({ template, target })).toBe("my-app")
		const manifest = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string }
		expect(manifest.name).toBe("my-app")
		expect(files(target)).toContain(".gitignore")
		expect(files(target)).not.toContain("gitignore")
		expect(readFileSync(join(target, "README.md"), "utf8")).toMatch(/^# my-app\n/)
	})

	it("refuses a folder that is not empty", () => {
		const target = join(work, "taken")
		mkdirSync(target)
		writeFileSync(join(target, "keep.txt"), "mine")
		expect(() => create({ template, target })).toThrow(TargetNotEmpty)
		expect(readdirSync(target)).toEqual(["keep.txt"])
	})

	it("names packages and package managers", () => {
		expect(packageName("/x/.Hidden Thing!")).toBe("hidden-thing")
		expect(packageName("/x/___")).toBe("causalog-app")
		expect(packageManager("pnpm/12.16.0 npm/? node/v24.0.0 linux x64")).toBe("pnpm")
		expect(packageManager(undefined)).toBe("npm")
	})
})

describe("#365: agent files", () => {
	it("#365: a new app has AGENTS.md, and a CLAUDE.md that points to it", () => {
		const first = join(work, "agents-first")
		const second = join(work, "Agents Second")
		expect(create({ template, target: first })).toBe("agents-first")
		expect(create({ template, target: second })).toBe("agents-second")
		for (const target of [first, second]) {
			const written = readFileSync(join(target, "AGENTS.md"), "utf8")
			// One source (CC-1): the guide causalog ships.
			expect(written, target).toBe(readFileSync(resolve(import.meta.dirname, "..", "..", "causalog", "AGENTS.md"), "utf8"))
			expect(readFileSync(join(target, "CLAUDE.md"), "utf8"), target).toContain("AGENTS.md")
		}
	})
})

const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8")

/** A template's dependencies and devDependencies, by name. */
const dependsOn = (dir: string): ReadonlyArray<string> => {
	const manifest = JSON.parse(read(dir, "package.json")) as {
		dependencies?: Record<string, string>
		devDependencies?: Record<string, string>
	}
	return [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]
}

/** The calls `<object>.<method>(…)` in a source file, read with the TypeScript parser. */
const calls = (source: string, object: string, method: string): ReadonlyArray<ts.CallExpression> => {
	const found: Array<ts.CallExpression> = []
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			ts.isIdentifier(node.expression.expression) &&
			node.expression.expression.text === object &&
			node.expression.name.text === method
		)
			found.push(node)
		ts.forEachChild(node, visit)
	}
	visit(ts.createSourceFile("file.ts", source, ts.ScriptTarget.Latest, true))
	return found
}

/** The keys of an object literal, in order. */
const keys = (node: ts.Node | undefined): ReadonlyArray<string> => {
	if (node === undefined || !ts.isObjectLiteralExpression(node)) throw new Error("not an object literal")
	return node.properties.map((property) => {
		if (property.name === undefined || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)))
			throw new Error("a property with no plain name")
		return property.name.text
	})
}

describe("#460: templates", () => {
	it("#460: a template per store: postgres, memory and sqlite", () => {
		const dirs = {
			postgres: join(work, "store-postgres"),
			memory: join(work, "store-memory"),
			sqlite: join(work, "store-sqlite"),
		}
		writeTemplate(dirs.postgres, { store: "postgres" })
		writeTemplate(dirs.memory, { store: "memory" })
		writeTemplate(dirs.sqlite, { store: "sqlite" })

		// postgres is today's template (the default, the guide's end state), file for file and byte for byte.
		expect(files(dirs.postgres).sort()).toEqual(files(template).sort())
		for (const file of files(template)) expect(read(dirs.postgres, file), file).toBe(read(template, file))
		// Today's template is the guide's example, its region markers dropped and its page links published.
		const example = resolve(import.meta.dirname, "..", "..", "..", "examples", "getting-started")
		for (const file of files(dirs.postgres).filter((file) => file.startsWith("src/") || file.startsWith("test/")))
			expect(read(dirs.postgres, file), file).toBe(
				read(example, file)
					.split("\n")
					.filter((line) => !/^\s*\/\/ #(end)?region\b/.test(line))
					.join("\n")
					.replace(/docs-site\/guide\/([\w-]+)\.md/g, (_, page: string) => `https://hzmmohamed.github.io/causalog/guide/${page}`)
			)
		expect([...dependsOn(dirs.postgres)].sort()).toEqual([...dependsOn(example)].sort())

		const stores = ["@causalog/postgres", "@effect/sql-pg", "pg"]
		expect(dependsOn(dirs.sqlite)).toContain("@causalog/sqlite")
		for (const name of stores) expect(dependsOn(dirs.sqlite), name).not.toContain(name)
		expect(read(dirs.sqlite, "src/server.ts")).toMatch(/import \{[^}]*\bSqlite\b[^}]*\} from "@causalog\/sqlite"/)

		for (const name of stores) expect(dependsOn(dirs.memory), name).not.toContain(name)
		expect(read(dirs.memory, "src/server.ts")).toContain("Memory.layer")
		expect(files(dirs.memory)).not.toContain("src/database.ts")
		expect(files(dirs.memory)).not.toContain("src/migrate.ts")

		const shared = ["api.ts", "commands.ts", "events.ts", "first.ts", "model.ts", "offline.ts", "queries.ts"].map(
			(file) => `src/${file}`
		)
		const tests = files(join(dirs.postgres, "test")).map((file) => `test/${file}`)
		expect(tests.length).toBeGreaterThan(0)
		for (const dir of [dirs.memory, dirs.sqlite]) {
			expect(files(join(dir, "test")).map((file) => `test/${file}`).sort(), dir).toEqual([...tests].sort())
			for (const file of [...shared, ...tests]) expect(read(dir, file), `${dir}: ${file}`).toBe(read(dirs.postgres, file))
		}

		const unknown = () => writeTemplate(join(work, "store-mongo"), { store: "mongo" as never })
		expect(unknown).toThrow(/postgres/)
		expect(unknown).toThrow(/memory/)
		expect(unknown).toThrow(/sqlite/)
	})

	it("#460: --empty starts from one event, one command, one query and one test", () => {
		const empty = join(work, "empty")
		writeTemplate(empty, { empty: true })

		const events = read(empty, "src/events.ts")
		const defined = calls(events, "Registry", "define")
		expect(defined).toHaveLength(1)
		const domains = defined[0]!.arguments[0] as ts.ObjectLiteralExpression
		expect(keys(domains)).toHaveLength(1)
		const domain = domains.properties[0]
		expect(domain !== undefined && ts.isPropertyAssignment(domain)).toBe(true)
		expect(keys((domain as ts.PropertyAssignment).initializer)).toHaveLength(1)

		const commands = read(empty, "src/commands.ts")
		expect(calls(commands, "Command", "record")).toHaveLength(1)
		expect(calls(commands, "Command", "make")).toHaveLength(0)
		expect(calls(read(empty, "src/queries.ts"), "Query", "make")).toHaveLength(1)
		expect(files(join(empty, "test"))).toHaveLength(1)

		for (const file of files(empty).filter((file) => file.startsWith("src/") || file.startsWith("test/")))
			expect(read(empty, file), file).not.toContain("BookAdded")
		for (const file of ["src/events.ts", "src/commands.ts", "src/queries.ts"])
			expect(read(empty, file), file).toMatch(/^\/\/ Next:/m)

		// Without empty, the template is the guide's end state.
		const full = join(work, "not-empty")
		writeTemplate(full, { empty: false })
		expect(files(full).sort()).toEqual(files(template).sort())
		for (const file of files(template)) expect(read(full, file), file).toBe(read(template, file))
	})
})

describe("#488: the creator's arguments", () => {
	it("#488: reads a folder, --template and --empty in any order, and skips a bare --", () => {
		expect(parseArgs(["app"])).toEqual({ _tag: "Create", folder: "app", template: "postgres" })
		expect(parseArgs(["app", "--template", "sqlite"])).toEqual({ _tag: "Create", folder: "app", template: "sqlite" })
		expect(parseArgs(["--template=memory", "app"])).toEqual({ _tag: "Create", folder: "app", template: "memory" })
		expect(parseArgs(["app", "--empty"])).toEqual({ _tag: "Create", folder: "app", template: "empty" })
		expect(parseArgs(["app", "--empty", "--template", "memory"])).toEqual({ _tag: "Create", folder: "app", template: "empty" })
		// `pnpm dlx create-causalog app -- --template memory` and `npm exec` pass the `--` through.
		expect(parseArgs(["app", "--", "--template", "memory"])).toEqual({ _tag: "Create", folder: "app", template: "memory" })
		expect(parseArgs(["--", "app", "--empty"])).toEqual({ _tag: "Create", folder: "app", template: "empty" })
		expect(parseArgs(["app", "--help"])).toEqual({ _tag: "Help" })
		expect(parseArgs(["-h"])).toEqual({ _tag: "Help" })
	})

	it("#488: refuses an unknown option, a second folder, --template with no store, and --empty with a store", () => {
		const refusals: ReadonlyArray<readonly [ReadonlyArray<string>, RegExp]> = [
			[["app", "--yes"], /^unknown option --yes$/],
			[["app", "-y"], /^unknown option -y$/],
			[["app", "other"], /^one folder, not app and other$/],
			[["app", "--", "other"], /^one folder, not app and other$/],
			[["app", "--template"], /^--template needs a store$/],
			[["app", "--template", "--empty"], /^--template needs a store$/],
			[["app", "--template", "mongo"], /^no store mongo: the stores are postgres, memory, sqlite$/],
			[["app", "--empty", "--template", "sqlite"], /^--empty runs on the memory store, not on sqlite/],
			[["app", "--empty", "--template=postgres"], /^--empty runs on the memory store, not on postgres/],
			[[], /^no folder given$/],
			[["--empty"], /^no folder given$/],
		]
		for (const [args, message] of refusals) {
			const parsed = parseArgs(args)
			expect(parsed._tag, args.join(" ")).toBe("Refused")
			expect(parsed._tag === "Refused" ? parsed.message : "", args.join(" ")).toMatch(message)
		}
	})

	// Each case starts a Node process.
	it("#488: the creator exits 1 on a refusal, with the message and the usage, and writes nothing", { timeout: 60_000 }, () => {
		const cli = join(import.meta.dirname, "..", "src", "cli.ts")
		const run = (args: ReadonlyArray<string>) =>
			spawnSync(process.execPath, [cli, ...args], { cwd: work, encoding: "utf8", timeout: 20_000 })
		for (const [args, message] of [
			[["refused-a", "--yes"], "unknown option --yes"],
			[["refused-b", "refused-c"], "one folder, not refused-b and refused-c"],
			[["refused-d", "--template"], "--template needs a store"],
			[["refused-e", "--empty", "--template", "sqlite"], "--empty runs on the memory store, not on sqlite"],
		] as const) {
			const exit = run(args)
			expect(exit.status, args.join(" ")).toBe(1)
			expect(exit.stderr, args.join(" ")).toContain(message)
			expect(exit.stderr, args.join(" ")).toContain("usage: npm create causalog@latest <folder>")
			expect(exit.stdout, args.join(" ")).toBe("")
			for (const arg of args) expect(existsSync(join(work, arg)), arg).toBe(false)
		}
		const help = run(["--help"])
		expect(help.status).toBe(0)
		expect(help.stdout).toContain("usage: npm create causalog@latest <folder>")
	})
})
