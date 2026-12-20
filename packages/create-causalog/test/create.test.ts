import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, it } from "vitest"

import { writeTemplate } from "../template.ts"
import { create, packageManager, packageName, TargetNotEmpty } from "../src/create.ts"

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
