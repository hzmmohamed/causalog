/**
 * The checks over the whole error catalogue (#496, D-1): no tag breaks the
 * naming rule (`docs/architecture/error-names.md`, rule 2), every exported
 * error class is a schema class (so it can travel), and every error links its
 * row of the catalogue's page (ST-9).
 */
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"

import { LoanBook } from "../../examples/library/commands-lending.js"
import { libraryRegistry } from "../../examples/library/registry.js"
import * as Actor from "../Actor.js"
import * as Commands from "../Commands.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { ErrorCatalogue } from "../ErrorCatalogue.js"
import { EventStore } from "../EventStore.js"
import { Memory } from "../memory.js"

const root = resolve(import.meta.dirname, "../../../..")

/** The tags of `api/errors.md`'s tables, one per row. */
const catalogueTags = (): ReadonlyArray<string> =>
	readFileSync(join(root, "api", "errors.md"), "utf8")
		.split("\n")
		.flatMap((line) => {
			const row = /^\| `([A-Za-z0-9]+)` \|/.exec(line)
			return row === null ? [] : [row[1]!]
		})

/** Rule 2: a tag says what happened, so it ends in none of these. */
const breaksRule2 = (tag: string): boolean =>
	/(Error|Exception|Failure|Failed|Mismatch|Violation|Contradiction|Dependence)$/.test(tag)

/** Every exported error class the API reports list (`## Error catalogue`), with its package's directory and source. */
const exportedClasses = (): ReadonlyArray<{ readonly name: string; readonly file: string }> => {
	const directories = new Map<string, string>()
	for (const dir of readdirSync(join(root, "packages"))) {
		try {
			const pkg = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")) as { name: string }
			directories.set(pkg.name, join(root, "packages", dir))
		} catch {
			// not a package
		}
	}
	return readdirSync(join(root, "api"))
		.filter((file) => file.endsWith(".api.md"))
		.flatMap((file) => {
			const text = readFileSync(join(root, "api", file), "utf8")
			const pkg = /^# API report: `([^`]+)`/m.exec(text)?.[1] ?? ""
			const dir = directories.get(pkg)
			if (dir === undefined) throw new Error(`api/${file}: no package named ${pkg}`)
			const at = text.indexOf("\n## Error catalogue\n")
			return text
				.slice(at < 0 ? text.length : at)
				.split("\n")
				.flatMap((line) => {
					const row = /^\| `([^`]+)` \| [^|]* \| `([^`]+)` \|/.exec(line)
					return row === null ? [] : [{ name: row[1]!, file: join(dir, row[2]!) }]
				})
		})
}

/** The anchors of a Markdown page: its headings as VitePress slugs them, and explicit ids. */
const anchorsOf = (page: string): ReadonlySet<string> => {
	const anchors = new Set<string>()
	for (const line of page.split("\n")) {
		const heading = /^#{1,6}\s+(.*?)\s*$/.exec(line)
		if (heading !== null) {
			const custom = /\{#([^}\s]+)\}$/.exec(heading[1]!)
			if (custom !== null) anchors.add(custom[1]!)
			else
				anchors.add(
					heading[1]!
						.replace(/`/g, "")
						.trim()
						.toLowerCase()
						.replace(/[^\p{L}\p{N}]+/gu, "-")
						.replace(/^-+|-+$/g, "")
				)
		}
		for (const id of line.matchAll(/\bid="([^"]+)"/g)) anchors.add(id[1]!)
	}
	return anchors
}

describe("The error catalogue's checks (#496)", () => {
	it.effect.fails(
		"#496: no error's name breaks the rule, and every one can travel",
		() =>
			Effect.gen(function* () {
				// The check itself: a planted name it flags, and one it does not.
				expect(breaksRule2("BookLoanFailed")).toBe(true)
				expect(breaksRule2("BookLoaned")).toBe(false)

				const tags = catalogueTags()
				expect(tags.length).toBeGreaterThan(50)
				expect(tags.filter(breaksRule2)).toEqual([])

				// Every class of the errors that travel (the append, read, command, query and surface layers' entries)
				// that a package entry exports is a schema class.
				const travelling = new Set(
					Object.entries(ErrorCatalogue as Record<string, { readonly layer: string }>)
						.filter(([, entry]) => ["append", "read", "command", "query", "surface"].includes(entry.layer))
						.map(([tag]) => tag)
				)
				const classes = exportedClasses().filter(({ name }) => travelling.has(name))
				expect(classes.length).toBeGreaterThan(30)
				const notSchemas: Array<string> = []
				for (const { name, file } of classes) {
					const module = (yield* Effect.promise(() => import(pathToFileURL(file).href))) as Record<string, unknown>
					expect(module[name], `${name} in ${file}`).toBeDefined()
					if (!Schema.isSchema(module[name])) notSchemas.push(name)
				}
				expect(notSchemas).toEqual([])
			}),
		60_000
	)

	it.effect.fails("#496: every error links its row of the catalogue", () =>
		Effect.gen(function* () {
			const tags = Object.keys(ErrorCatalogue)
			// @ts-expect-error #496: not built yet
			const links = new Map(Object.entries(ErrorCatalogue).map(([tag, entry]) => [tag, String(entry.link)]))
			expect(tags.filter((tag) => !links.get(tag)!.endsWith(`/reference/errors#${tag.toLowerCase()}`))).toEqual([])

			// The docs site's errors page, generated from `api/errors.md`, has an anchor for each.
			const generated = spawnSync(process.execPath, [join(root, "scripts", "docs-site.ts"), "reference"], {
				cwd: root,
				encoding: "utf8",
			})
			expect(generated.status, generated.stderr).toBe(0)
			const anchors = anchorsOf(readFileSync(join(root, "docs-site", "reference", "errors.md"), "utf8"))
			expect(tags.filter((tag) => !anchors.has(tag.toLowerCase()))).toEqual([])

			// A refusal's class, made by `refuse` with no JSDoc of its own, links the refusals' row.
			const refused = yield* Effect.gen(function* () {
				const store = yield* EventStore.for(libraryRegistry)
				const { ids } = yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.add("book", { tag: "BookAdded", payload: { title: "Metis", isbn: "978-0000000002" }, backlinks: {} })
						.add("member", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
				)
				yield* Commands.run(LoanBook, ids)
				return yield* Effect.flip(Commands.run(LoanBook, ids))
			}).pipe(Actor.provide(Actor.test()), Effect.provide(Memory.layer(libraryRegistry)))
			expect(refused._tag).toBe("BookAlreadyLoaned")
			// On the instance or as a static of the class `refuse` built: either carries it.
			const link = String(
				(refused as { readonly link?: unknown }).link ?? (refused.constructor as { readonly link?: unknown }).link ?? ""
			)
			expect(link).toMatch(/\/reference\/errors#[a-z0-9-]+$/)
			expect(link.endsWith("#bookalreadyloaned")).toBe(false)
			expect([...links.values()]).toContain(link)
		})
	)
})
