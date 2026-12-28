/**
 * #532 (G4g): the registry's and ids' types have one public name each (RG-5, RG-12, RG-13). Signatures take a
 * registry by the one bound `Registry.Any`, an id is `EventId<Tag>` (`Registry.IdOf<typeof r, "Tag">`), and
 * `SealedEventRegistry`, `EventIdBrand` and `DistributedEventIdBrand` are gone from the API and from every
 * shipped file. A model holds its registry as `events`, the name `Model.make` takes it by (G-2). No guide page
 * or example writes an id's type with a literal tag, or casts to one.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import * as Model from "../Model.js"
import { LoanBook, OpenLoans } from "../../examples/library/commands-lending.js"
import { libraryRegistry } from "./libraryFixture.js"
import { company } from "./modelFixtures.js"

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: import.meta.dirname, encoding: "utf8" }).trim()

/** The repository's tracked paths. */
const tracked = (): Array<string> =>
	execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
		.split("\0")
		.filter((path) => path !== "")

/** Each line of `files` that `pattern` matches, as `path:line: text`. */
const matches = (
	pattern: RegExp,
	files: ReadonlyArray<{ readonly path: string; readonly text: string }>
): Array<string> =>
	files.flatMap(({ path, text }) =>
		text.split("\n").flatMap((line, i) => (pattern.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []))
	)

/** The section of a report from the line `heading` to the next line that starts with `## `. */
const section = (report: string, heading: string): string => {
	const lines = report.split("\n")
	const start = lines.indexOf(heading)
	expect(start, heading).toBeGreaterThanOrEqual(0)
	const end = lines.findIndex((line, i) => i > start && line.startsWith("## "))
	return lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
}

/** Whether a report section has a row for `name`: a line starting "| `name` |". */
const hasRow = (text: string, name: string): boolean => text.split("\n").some((line) => line.startsWith(`| \`${name}\` |`))

describe("#532: the registry's and ids' types", () => {
	it.fails("#532: the API names one registry bound and one id type, and the old names are gone", () => {
		const report = readFileSync(join(root, "api/causalog.api.md"), "utf8")
		const rootSection = section(report, "## `.`")
		const store = section(report, "## `./store`")
		const authoring = section(report, "## `./store/authoring`")
		const registry = readFileSync(join(root, "packages/causalog/src/Registry.ts"), "utf8")
		expect({
			eventId: hasRow(rootSection, "EventId"),
			definedRegistry: hasRow(rootSection, "DefinedRegistry"),
			eventIdBrand: hasRow(rootSection, "EventIdBrand"),
			sealedEventRegistry: hasRow(store, "SealedEventRegistry"),
			distributedEventIdBrand: hasRow(authoring, "DistributedEventIdBrand"),
			exportsAny: /^export\b[^\n]*\bAny\b/m.test(registry),
			exportsIdOf: /^export\b[^\n]*\bIdOf\b/m.test(registry),
		}).toEqual({
			eventId: true,
			definedRegistry: true,
			eventIdBrand: false,
			sealedEventRegistry: false,
			distributedEventIdBrand: false,
			exportsAny: true,
			exportsIdOf: true,
		})
	})

	it.fails("#532: a model holds its registry as events, the name Model.make takes it by", () => {
		const library = Model.make("Library", { events: libraryRegistry, commands: [LoanBook], queries: [OpenLoans] })
		// @ts-expect-error #532: not built yet
		expect(library.events).toBe(libraryRegistry)
		expect("registry" in library).toBe(false)
		expect(library.commands).toEqual({ LoanBook })
		expect(library.queries).toEqual([OpenLoans])

		// Second set: the company's model, with nothing over it.
		const companyModel = Model.make("Company", { events: company, commands: [], queries: [] })
		// @ts-expect-error #532: not built yet
		expect(companyModel.events).toBe(company)
		expect("registry" in companyModel).toBe(false)
	})

	/** The old names of the registry's and the id's types: `DistributedEventIdBrand` too. */
	const OLD_TYPE = /SealedEventRegistry|EventIdBrand/

	/** Whether a repository path is in #532's C5 walk: shipped files and sources, not tests. */
	const walked = (path: string): boolean =>
		(path.startsWith("packages/") || path.startsWith("examples/") || path.startsWith("docs-site/") || path === "README.md") &&
		!path.startsWith("docs-site/.vitepress/cache/") &&
		!path.startsWith("docs-site/reference/") &&
		!/^packages\/[^/]+\/docs\/history\//.test(path) &&
		!/(^|\/)CHANGELOG\.md$/.test(path) &&
		!/(^|\/)test\//.test(path) &&
		!path.endsWith(".test.ts") &&
		!path.endsWith(".test.types.ts")

	it.fails("#532: no shipped file or source names SealedEventRegistry or EventIdBrand", () => {
		// The matcher reports planted lines, so an empty result below is not a matcher that matches nothing.
		expect(
			matches(OLD_TYPE, [
				{ path: "planted.ts", text: 'first line\nregistry: SealedEventRegistry\ntype BookId = EventIdBrand<"BookAdded">' },
			])
		).toEqual(["planted.ts:2: registry: SealedEventRegistry", 'planted.ts:3: type BookId = EventIdBrand<"BookAdded">'])

		const paths = tracked().filter(walked)
		const files = paths.flatMap((path) => {
			const text = readFileSync(join(root, path), "utf8")
			return text.includes("\0") ? [] : [{ path, text }]
		})
		// The walk reaches each listed place and reads enough files, so an empty result is not an empty walk.
		for (const prefix of [
			"packages/causalog/src/",
			"packages/testing/src/",
			"packages/postgres/src/",
			"examples/",
			"docs-site/guide/",
		]) {
			expect(
				files.some((file) => file.path.startsWith(prefix)),
				prefix
			).toBe(true)
		}
		expect(files.length).toBeGreaterThanOrEqual(400)

		expect(matches(OLD_TYPE, files)).toEqual([])
	})

	/** An id's type written with a literal tag, or a cast to an id. */
	const HAND_ID = /\bEventId<\s*["'`]|\bas EventId\b|\bas Registry\.IdOf\b/

	it("#532: no guide page or example writes an id's type with a tag, or casts to one", () => {
		// The matcher reports the planted lines and spares the ways the guide names an id's type.
		expect(
			matches(HAND_ID, [
				{
					path: "planted.ts",
					text: [
						'const id = raw as EventId<"BookAdded">',
						"(book: EventId<'BookAdded'>) => book",
						"type BookId = typeof BookId.Type",
						'type Book = Registry.IdOf<typeof library, "BookAdded">',
					].join("\n"),
				},
			])
		).toEqual(['planted.ts:1: const id = raw as EventId<"BookAdded">', "planted.ts:2: (book: EventId<'BookAdded'>) => book"])

		const paths = tracked().filter(
			(path) =>
				(path.startsWith("docs-site/") || path.startsWith("examples/") || path.startsWith("packages/causalog/examples/")) &&
				!path.startsWith("docs-site/.vitepress/cache/") &&
				!path.startsWith("docs-site/reference/")
		)
		// The walk reaches the guide, the examples and the library example, so an empty result is not an empty walk.
		for (const prefix of ["docs-site/guide/", "examples/", "packages/causalog/examples/"]) {
			expect(
				paths.some((path) => path.startsWith(prefix)),
				prefix
			).toBe(true)
		}

		const files = paths.map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }))
		expect(matches(HAND_ID, files)).toEqual([])
	})
})
