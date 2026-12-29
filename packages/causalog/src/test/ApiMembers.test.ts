/**
 * The member list (`scripts/api-members.ts`, #615): every public name of every
 * published package, namespace members and the kit's included, the TypeScript
 * blocks in their comments type-checked in memory, and the API report and the
 * budget counting the members.
 *
 * The script is spawned, as `ErrorNames.test.ts` spawns `docs-site.ts`: no
 * package's `tsconfig.json` can import a script from outside the package. Its
 * `--json` output, as these tests read it:
 *
 * ```text
 * {
 *   "members": [{ "package", "entry", "name", "kind", "callable", "internal", "file", "line",
 *                 "examples"?: [Block] }],          // examples: with --examples, one per **Example** block
 *   "blocks"?: [Block]                              // with --examples or --planted: every block checked
 * }
 * Block = { "package", "file", "line", "member": string | null, "diagnostics": [{ "message", ... }] }
 * ```
 *
 * `file` is the declaring (or holding) file, relative to the repository root
 * or absolute; `line` is its 1-based line, so two names with the same `file`
 * and `line` are one declaration. A kit member is named `kit.<path>`.
 */
import { execFile, spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { promisify } from "node:util"

import { describe, expect, it } from "@effect/vitest"

const root = resolve(import.meta.dirname, "../../../..")

interface Diagnostic {
	readonly message: string
}

interface Block {
	readonly package: string
	readonly file: string
	readonly line: number
	readonly member: string | null
	readonly diagnostics: ReadonlyArray<Diagnostic>
}

interface Member {
	readonly package: string
	readonly entry: string
	readonly name: string
	readonly kind: string
	readonly callable: boolean
	readonly internal: boolean
	readonly file: string
	readonly line: number
	readonly examples?: ReadonlyArray<Block>
}

interface Listing {
	readonly members: ReadonlyArray<Member>
	readonly blocks?: ReadonlyArray<Block>
}

/** Runs `node scripts/api-members.ts <args>` from the root; it must exit 0 and print its JSON. */
const apiMembers = (args: ReadonlyArray<string>): Listing => {
	const run = spawnSync(process.execPath, [join(root, "scripts", "api-members.ts"), ...args], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024
	})
	expect(run.status, run.stderr).toBe(0)
	return JSON.parse(run.stdout) as Listing
}

/** The whole walk (`--json`), run once for the tests that read it. */
let walk: Listing | undefined
const allMembers = (): Listing => (walk ??= apiMembers(["--json"]))

/** The same path, relative to the root, whether the script gave it relative or absolute. */
const fromRoot = (file: string): string => relative(root, resolve(root, file)).split("\\").join("/")

/** The members of a package's public entries (not internal). */
const publicMembers = (listing: Listing, pkg: string): ReadonlyArray<Member> =>
	listing.members.filter((m) => m.package === pkg && !m.internal)

const find = (listing: Listing, pkg: string, entry: string, name: string): Member => {
	const found = listing.members.filter((m) => m.package === pkg && m.entry === entry && m.name === name)
	expect(found.map((m) => `${m.package} ${m.entry} ${m.name}`)).toEqual([`${pkg} ${entry} ${name}`])
	return found[0]!
}

/** The API reports, each with its package's name and text. */
const reports = (): ReadonlyArray<{ readonly file: string; readonly pkg: string; readonly text: string }> =>
	readdirSync(join(root, "api"))
		.filter((file) => file.endsWith(".api.md"))
		.sort()
		.map((file) => {
			const text = readFileSync(join(root, "api", file), "utf8")
			return { file, pkg: /^# API report: `([^`]+)`/m.exec(text)?.[1] ?? "", text }
		})

/** One entry's section of a report (`## \`<entry>\``), up to the next section. */
const section = (text: string, entry: string): string => {
	const start = text.indexOf(`\n## \`${entry}\`\n`)
	expect(start, `no section ${entry}`).toBeGreaterThanOrEqual(0)
	const next = text.indexOf("\n## ", start + 1)
	return text.slice(start, next < 0 ? text.length : next)
}

/** A report's row for a name: `| \`name\` | kind | source |`, its cells. */
const rowOf = (sectionText: string, name: string): ReadonlyArray<string> | undefined => {
	const line = sectionText.split("\n").find((l) => l.startsWith(`| \`${name}\` |`))
	return line
		?.split("|")
		.slice(1, -1)
		.map((cell) => cell.trim())
}

/** The members count a report's summary line gives (`… N members …`, the first such count on the line). */
const membersCountOf = (text: string): number | undefined => {
	const summary = text.split("\n").find((line) => line.includes("distinct exported declarations"))
	const match = summary === undefined ? null : /([0-9][0-9,]*) members\b/.exec(summary)
	return match === null ? undefined : Number(match[1]!.replace(/,/g, ""))
}

/** The fenced ts blocks in the comments of a package's `src` (tests excluded): per file, the fences' lines. */
const fencesIn = (srcDir: string): Map<string, ReadonlyArray<number>> => {
	const out = new Map<string, ReadonlyArray<number>>()
	const visit = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name)
			if (entry.isDirectory()) {
				if (entry.name !== "test") visit(path)
			} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
				const lines = readFileSync(path, "utf8").split("\n")
				const fences = lines.flatMap((line, i) => (/^\s*\*\s*```(ts|typescript)\s*$/.test(line) ? [i + 1] : []))
				if (fences.length > 0) out.set(fromRoot(path), fences)
			}
		}
	}
	visit(srcDir)
	return out
}

const kitCallable = [
	"kit.Id",
	"kit.Id.existing",
	"kit.Command.make",
	"kit.Command.record",
	"kit.Requirement.make",
	"kit.Requirement.refuse",
	"kit.Requirement.isRefusal",
	"kit.Rule.always",
	"kit.Rule.stable",
	"kit.Rule.sometimes",
	"kit.refuse",
	"kit.Filter.tag",
	"kit.Filter.or",
	"kit.Filter.and",
	"kit.Query.make",
	"kit.Query.toCypher"
]

describe("the member list (scripts/api-members.ts)", () => {
	it(
		"#615: the member list names every public member, the namespaces' and the kit's included",
		() => {
			const listing = allMembers()
			for (const m of listing.members) {
				expect(typeof m.package).toBe("string")
				expect(typeof m.entry).toBe("string")
				expect(m.name.length).toBeGreaterThan(0)
				expect(m.kind.length, m.name).toBeGreaterThan(0)
				expect(typeof m.callable).toBe("boolean")
				expect(typeof m.internal).toBe("boolean")
				expect(m.file.length, m.name).toBeGreaterThan(0)
				expect(typeof m.line, m.name).toBe("number")
			}

			// Every published package (one API report each) is listed, under the entries its report has.
			for (const { pkg, text } of reports()) {
				const entries = [...text.matchAll(/^## `([^`]+)`$/gm)].map((match) => match[1]!).sort()
				const listed = [...new Set(listing.members.filter((m) => m.package === pkg).map((m) => m.entry))].sort()
				expect(listed, pkg).toEqual(entries)
			}

			const run = find(listing, "causalog", ".", "Queries.run")
			expect(run.callable).toBe(true)
			expect(run.internal).toBe(false)
			expect(fromRoot(run.file)).toBe("packages/causalog/src/Queries.ts")
			expect(find(listing, "@causalog/sync", "./hub", "Sync.layerHub").callable).toBe(true)
			expect(find(listing, "@causalog/sync", "./hub", "Admission.make").callable).toBe(true)
			// The root exports Rule as types only: its members are listed, and none is callable there.
			expect(find(listing, "causalog", ".", "Rule.always").callable).toBe(false)

			const kit = listing.members.filter((m) => m.package === "causalog" && m.name.startsWith("kit."))
			expect(kit.every((m) => m.entry === ".")).toBe(true)
			expect(
				kit
					.filter((m) => m.callable)
					.map((m) => m.name)
					.sort()
			).toEqual([...kitCallable].sort())

			const evaluate = find(listing, "json-logic-effect", ".", "JsonLogic.evaluate")
			const direct = find(listing, "json-logic-effect", "./JsonLogic", "evaluate")
			expect([fromRoot(direct.file), direct.line]).toEqual([fromRoot(evaluate.file), evaluate.line])

			const internal = listing.members.filter((m) => m.package === "causalog" && m.entry === "./internal")
			expect(internal.length).toBeGreaterThan(0)
			expect(internal.every((m) => m.internal)).toBe(true)

			const open = listing.members.filter((m) => !m.internal)
			expect(open.length).toBeGreaterThanOrEqual(1700)
			expect(open.filter((m) => m.callable).length).toBeGreaterThanOrEqual(540)
			expect(publicMembers(listing, "causalog").filter((m) => m.callable).length).toBeGreaterThanOrEqual(130)
			expect(publicMembers(listing, "@causalog/sync").filter((m) => m.callable).length).toBeGreaterThanOrEqual(70)
		},
		120_000
	)

	it(
		"#615: the member list finds each member's examples and type-checks them",
		() => {
			const fixture = "scripts/fixtures/api-members"
			const listing = apiMembers(["--root", fixture, "--examples", "--json"])
			const named = (name: string): Member => {
				const found = listing.members.filter((m) => m.name === name)
				expect(found.map((m) => m.name)).toEqual([name])
				return found[0]!
			}
			const circle = named("Shapes.circle")
			const square = named("Shapes.square")
			const area = named("Shapes.area")
			expect([circle.callable, square.callable, area.callable, named("Shapes.Shape").callable]).toEqual([
				true,
				true,
				true,
				false
			])

			expect(circle.examples?.length).toBe(1)
			expect(circle.examples![0]!.diagnostics).toEqual([])
			expect(square.examples?.length).toBe(1)
			expect(square.examples![0]!.diagnostics.length).toBe(1)
			expect(square.examples![0]!.diagnostics[0]!.message).toContain("nope")
			expect(area.examples).toEqual([])

			// The module header's block is not under an **Example** line: reported, checked, and nobody's.
			const header = (listing.blocks ?? []).filter((b) => b.member === null)
			expect(header.length).toBeGreaterThanOrEqual(1)
			for (const block of header) {
				expect(fromRoot(block.file).startsWith(`${fixture}/`), block.file).toBe(true)
				expect(Array.isArray(block.diagnostics)).toBe(true)
			}
		},
		60_000
	)

	it(
		"#615: the member list type-checks the blocks already in the packages' comments",
		() => {
			const listing = apiMembers(["--package", "causalog", "--package", "@causalog/sync", "--examples", "--json"])
			const blocks = listing.blocks ?? []
			for (const block of blocks) {
				expect(typeof block.line).toBe("number")
				expect(Array.isArray(block.diagnostics)).toBe(true)
			}
			const perFile = (pkg: string): Map<string, number> => {
				const out = new Map<string, number>()
				for (const b of blocks.filter((b) => b.package === pkg))
					out.set(fromRoot(b.file), (out.get(fromRoot(b.file)) ?? 0) + 1)
				return out
			}
			const counted = (fences: Map<string, ReadonlyArray<number>>): Map<string, number> =>
				new Map([...fences].map(([file, lines]) => [file, lines.length]))

			// Every fenced ts block in a comment of the two packages' sources, tests excluded: main has 19 and 15.
			const core = fencesIn(join(root, "packages/causalog/src"))
			const sync = fencesIn(join(root, "packages/sync/src"))
			expect(perFile("causalog")).toEqual(counted(core))
			expect(perFile("@causalog/sync")).toEqual(counted(sync))
			expect(blocks.filter((b) => b.package === "causalog").length).toBeGreaterThanOrEqual(19)
			expect(blocks.filter((b) => b.package === "@causalog/sync").length).toBeGreaterThanOrEqual(15)

			// A block that compiles: ReplicationStream's header (its first comment).
			const stream = "packages/sync/src/device/ReplicationStream.ts"
			const headerEnd =
				readFileSync(join(root, stream), "utf8")
					.split("\n")
					.findIndex((line) => line.includes("*/")) + 1
			const header = blocks.filter((b) => fromRoot(b.file) === stream && b.line <= headerEnd)
			expect(header.length).toBe(1)
			expect(header[0]!.diagnostics).toEqual([])

			// A fragment that does not: the block in Registry.define's comment.
			const registry = "packages/causalog/src/RegistryDefine.ts"
			const lines = readFileSync(join(root, registry), "utf8").split("\n")
			const defineAt = lines.findIndex((line) => line.startsWith("export const define =")) + 1
			let commentAt = defineAt - 1
			while (commentAt > 0 && !lines[commentAt - 1]!.startsWith("/**")) commentAt--
			const define = blocks.filter(
				(b) => fromRoot(b.file) === registry && b.line > commentAt && b.line < defineAt
			)
			expect(define.length).toBe(1)
			expect(define[0]!.diagnostics.length).toBeGreaterThanOrEqual(1)
		},
		60_000
	)

	it(
		"#615: an example may import the guide's model as ./library.js",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "api-members-"))
			const planted = (name: string, source: string): ReadonlyArray<Diagnostic> => {
				const file = join(dir, name)
				writeFileSync(file, source)
				const listing = apiMembers(["--package", "causalog", "--planted", file, "--json"])
				const found = (listing.blocks ?? []).filter((b) => resolve(root, b.file) === file)
				expect(found.length, name).toBe(1)
				return found[0]!.diagnostics
			}

			expect(
				planted(
					"model.ts",
					[
						`import { Queries } from "causalog"`,
						`import { library, LoansOfBook } from "./library.js"`,
						``,
						`export const tags = Object.keys(library.events)`,
						`export const query = LoansOfBook.name`,
						``
					].join("\n")
				)
			).toEqual([])

			const nope = planted("nope.ts", [`import { nope } from "./library.js"`, ``, `export const it = nope`, ``].join("\n"))
			expect(nope.length).toBe(1)
			expect(nope[0]!.message).toContain("nope")

			const other = planted("other.ts", [`import { other } from "./other.js"`, ``, `export const it = other`, ``].join("\n"))
			expect(other.length).toBe(1)
		},
		60_000
	)

	it(
		"#615: the API report lists every namespace member",
		() => {
			const all = reports()
			const byPackage = new Map(all.map((r) => [r.pkg, r.text]))
			const syncReport = readFileSync(join(root, "api", "causalog-sync.api.md"), "utf8")
			const coreReport = readFileSync(join(root, "api", "causalog.api.md"), "utf8")
			const hub = section(syncReport, "./hub")
			const rootEntry = section(coreReport, ".")
			for (const [text, namespace, member] of [
				[hub, "Sync", "Sync.layerHub"],
				[hub, "Admission", "Admission.make"],
				[rootEntry, "Queries", "Queries.run"]
			] as const) {
				expect(rowOf(text, namespace)?.[1], namespace).toBe("namespace")
				const row = rowOf(text, member)
				expect(row?.length, member).toBe(3)
				expect(row![1]!.length, member).toBeGreaterThan(0)
				expect(row![2]!, member).toMatch(/^`src\/.+\.ts`$/)
			}

			const listing = allMembers()
			for (const pkg of ["causalog", "@causalog/sync", "@causalog/testing"]) {
				expect(membersCountOf(byPackage.get(pkg) ?? ""), pkg).toBe(publicMembers(listing, pkg).length)
			}
			const total = all.reduce((sum, r) => sum + (membersCountOf(r.text) ?? 0), 0)
			expect(total).toBeGreaterThanOrEqual(1700)
		},
		120_000
	)

	it(
		"#615: the budget caps each package's members",
		async () => {
			const listing = allMembers()
			const budget = JSON.parse(readFileSync(join(root, "api", "budget.json"), "utf8")) as Record<
				string,
				number | Record<string, number>
			>
			const capOf = (pkg: string): number | undefined => {
				const entry = budget[pkg]
				return typeof entry === "object" ? entry["members"] : undefined
			}
			for (const pkg of Object.keys(budget)) {
				expect(capOf(pkg), pkg).toBeGreaterThanOrEqual(publicMembers(listing, pkg).length)
			}

			const dir = mkdtempSync(join(tmpdir(), "api-budget-"))
			const copy = (name: string, lower: string | undefined): string => {
				const changed = structuredClone(budget)
				if (lower !== undefined) {
					changed[lower] = { ...(changed[lower] as Record<string, number>), members: publicMembers(listing, lower).length - 1 }
				}
				const file = join(dir, name)
				writeFileSync(file, `${JSON.stringify(changed, null, "\t")}\n`)
				return file
			}
			const check = (file: string) =>
				promisify(execFile)(process.execPath, [join(root, "scripts", "api-report.ts"), "--check", "--budget", file], {
					cwd: root,
					encoding: "utf8",
					maxBuffer: 64 * 1024 * 1024
				}).then(
					({ stderr, stdout }) => ({ code: 0, output: stdout + stderr }),
					(error: { code?: number; stdout?: string; stderr?: string }) => ({
						code: error.code ?? -1,
						output: (error.stdout ?? "") + (error.stderr ?? "")
					})
				)

			const [core, sync, same] = await Promise.all([
				check(copy("core.json", "causalog")),
				check(copy("sync.json", "@causalog/sync")),
				check(copy("same.json", undefined))
			])
			expect(core.code, core.output).toBe(1)
			expect(core.output).toContain("causalog")
			expect(core.output).toContain("members")
			expect(sync.code, sync.output).toBe(1)
			expect(sync.output).toContain("@causalog/sync")
			expect(same.code, same.output).toBe(0)
		},
		240_000
	)
})

describe("the member list's checks (not criteria)", () => {
	const fixture = "scripts/fixtures/api-members"

	/** Runs a script from the root on the fixture, its exit status and its output. */
	const run = (script: string, args: ReadonlyArray<string>) => {
		const done = spawnSync(process.execPath, [join(root, "scripts", script), ...args], {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024
		})
		return { code: done.status, output: done.stdout + done.stderr }
	}

	it(
		"docs:examples fails on a member's example that does not compile, and names it",
		() => {
			// The same entry `pnpm docs:examples` runs, on the fixture's comments only.
			const { code, output } = run("docs-site.ts", ["examples", "--root", fixture])
			expect(code, output).toBe(1)
			expect(output).toContain("the example of Shapes.square does not type-check")
			expect(output).not.toContain("the example of Shapes.circle")
		},
		60_000
	)

	it(
		"a member's own comment may sit above a line comment, and a module header is nobody's",
		() => {
			const listing = apiMembers(["--root", fixture, "--examples", "--json"])
			const named = (name: string) => listing.members.filter((m) => m.name === name)
			// The header's **Example** block, above a declaration with no comment of its own.
			expect(named("Points.origin").map((m) => m.examples)).toEqual([[]])
			// A comment, then `// eslint-disable-next-line …`, then the function: the example is the function's.
			const distance = named("Points.distance")
			expect(distance.map((m) => m.examples?.map((e) => e.diagnostics))).toEqual([[[]]])
			const points = (listing.blocks ?? []).filter((b) => fromRoot(b.file) === `${fixture}/src/Points.ts`)
			expect(points.map((b) => b.member)).toEqual([null, "Points.distance"])
		},
		60_000
	)

	it(
		"api-report --check names the package whose members cap is missing",
		() => {
			const file = join(mkdtempSync(join(tmpdir(), "api-budget-")), "no-members.json")
			writeFileSync(file, `${JSON.stringify({ "api-members-fixture": { total: 5 } }, null, "\t")}\n`)
			const { code, output } = run("api-report.ts", ["--check", "--root", fixture, "--budget", file])
			expect(code, output).toBe(1)
			expect(output).toContain("has no members cap for api-members-fixture")
		},
		60_000
	)
})
