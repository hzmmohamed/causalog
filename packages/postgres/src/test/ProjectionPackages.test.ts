/**
 * #511 (T45b): the projector code moves out of the core into four packages, `@causalog/projection` (pure),
 * `@causalog/projection-postgres` (with `./qb`), `@causalog/projection-postgraphile` and
 * `@causalog/projection-hosting`, and #354's entries (`Warm`, `Tombstone`, `QbTable` under `./qb`) are public.
 *
 * The tests land before the packages exist, so they live here and reach each package by relative source path
 * (batch 5's N13). Each entry is loaded as `import(/* @vite-ignore *\/ specifier)` (batch 2's N5): vite resolves a
 * literal import when it transforms the file, so an entry that does not exist yet would fail the whole file.
 *
 * C1 loads the five entries and reads their exports. C2 reads the packages' `package.json` files and the pure
 * package's sources, C3 the core's `package.json` and sources, C4 the API reports under `api/`. No test needs a
 * database. Controls show each reader reads what it claims to: the namespace check tells `@causalog/postgres`'s
 * `Postgres` namespace from its `applyStoreSchema` function, the import scan finds the forms an import is written in
 * and skips comments and look-alike packages, and the report reader finds the core's and `@causalog/postgres`'s
 * entries.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { Duration } from "effect"
import { describe, expect, it } from "vitest"

import * as PostgresEntry from "../index.js"

/** The repository's root, from this file (`packages/postgres/src/test/`). */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url))

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")

/** A source file of the repository, as a URL `import()` takes. */
const sourceEntry = (path: string): string => pathToFileURL(join(ROOT, path)).href

// ---------------------------------------------------------------------------------------------------------------
// Entries and namespaces

/** Whether a value is a module namespace object (what `export * as X from "./X.js"` exports). */
const isNamespace = (value: unknown): boolean =>
	typeof value === "object" && value !== null && Object.prototype.toString.call(value) === "[object Module]"

/** The entry's exports that are not namespace objects (a free function, a class, a constant at the top). */
const notNamespaces = (entry: Record<string, unknown>): ReadonlyArray<string> =>
	Object.keys(entry).filter((name) => !isNamespace(entry[name]))

/** Each named export is there and is a namespace object, and nothing else at the top is not one. */
const expectNamespaces = (label: string, entry: unknown, names: ReadonlyArray<string>) => {
	const values = entry as Record<string, unknown>
	expect(
		names.filter((name) => !isNamespace(values[name])),
		`${label}: these must be exported as namespaces`
	).toEqual([])
	expect(notNamespaces(values), `${label}: every export is a namespace`).toEqual([])
}

// ---------------------------------------------------------------------------------------------------------------
// package.json

interface Manifest {
	readonly name?: string
	readonly dependencies?: Record<string, string>
	readonly peerDependencies?: Record<string, string>
	readonly optionalDependencies?: Record<string, string>
	readonly devDependencies?: Record<string, string>
	readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>
}

const manifest = (dir: string): Manifest => JSON.parse(read(`${dir}/package.json`)) as Manifest

/** What a package depends on: its dependencies, optional dependencies and peers (not its dev dependencies). */
const dependsOn = (m: Manifest): ReadonlyArray<string> => [
	...Object.keys(m.dependencies ?? {}),
	...Object.keys(m.optionalDependencies ?? {}),
	...Object.keys(m.peerDependencies ?? {}),
]

/** Every package of `packages/*`, as its directory and its manifest. */
const workspacePackages = (): ReadonlyArray<{ readonly dir: string; readonly manifest: Manifest }> =>
	readdirSync(join(ROOT, "packages"), { withFileTypes: true })
		.filter((d) => d.isDirectory() && existsSync(join(ROOT, "packages", d.name, "package.json")))
		.map((d) => ({ dir: `packages/${d.name}`, manifest: manifest(`packages/${d.name}`) }))

const PROJECTION_PACKAGES = [
	"@causalog/projection",
	"@causalog/projection-postgres",
	"@causalog/projection-postgraphile",
	"@causalog/projection-hosting",
] as const

// ---------------------------------------------------------------------------------------------------------------
// Imports in source

/** The `.ts` files under a directory of the repository (tests included), relative to the root. */
const tsFilesUnder = (dir: string): ReadonlyArray<string> =>
	(readdirSync(join(ROOT, dir), { recursive: true }) as Array<string>)
		.filter((f) => f.endsWith(".ts"))
		.map((f) => `${dir}/${f}`)
		.sort()

/** The text without its comments (block comments, and lines that are a `//` comment). */
const withoutComments = (text: string): string =>
	text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

/** Every module specifier a source imports or re-exports: `from "x"`, `import "x"`, `import("x")`. */
const specifiers = (text: string): ReadonlyArray<string> => {
	const code = withoutComments(text)
	const found: Array<string> = []
	for (const pattern of [
		/\bfrom\s*["']([^"']+)["']/g,
		/\bimport\s*["']([^"']+)["']/g,
		/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
	]) {
		for (const match of code.matchAll(pattern)) found.push(match[1]!)
	}
	return found
}

/** Whether a specifier is the package `name` or one of its subpaths. */
const isOf = (specifier: string, name: string): boolean => specifier === name || specifier.startsWith(`${name}/`)

/** `file: specifier` for each import, by the files under `dir`, of a package in `banned`. */
const bannedImports = (dir: string, banned: ReadonlyArray<string>): ReadonlyArray<string> =>
	tsFilesUnder(dir).flatMap((file) =>
		specifiers(read(file))
			.filter((s) => banned.some((name) => isOf(s, name)))
			.map((s) => `${file}: ${s}`)
	)

/** The scan's control: each form an import is written in is found, and a comment or a look-alike is not. */
const expectScanFindsImports = () => {
	const sample = [
		`import type * as SqlError from "effect/sql/SqlError"`,
		`import {`,
		`\tColumn,`,
		`\tTable,`,
		`} from "effect-qb"`,
		`export { parse } from "pgsql-parser"`,
		`const lazy = () => import("pgsql-parser")`,
		`import "effect-qb/side-effect"`,
		`import { PgClient } from "@effect/sql-pg"`,
		`import { Effect } from "effect"`,
		`/** as \`import { parse } from "pgsql-parser"\` once did */`,
		`// import { Table } from "effect-qb"`,
	].join("\n")
	expect(
		specifiers(sample).filter((s) => ["effect/sql", "effect-qb", "pgsql-parser"].some((name) => isOf(s, name)))
	).toEqual(["effect/sql/SqlError", "effect-qb", "pgsql-parser", "effect-qb/side-effect", "pgsql-parser"])
	expect(specifiers(sample)).toContain("@effect/sql-pg")
	expect(specifiers(sample)).toContain("effect")
}

// ---------------------------------------------------------------------------------------------------------------
// API reports

/** A report's entries: each `## \`<entry>\`` section's table of names (the error catalogue is no entry). */
const reportEntries = (text: string): ReadonlyMap<string, ReadonlyArray<string>> => {
	const entries = new Map<string, Array<string>>()
	let current: Array<string> | undefined
	for (const line of text.split("\n")) {
		const heading = /^## (.*)$/.exec(line)
		if (heading) {
			const entry = /^`([^`]+)`$/.exec(heading[1]!.trim())
			current = entry ? [] : undefined
			if (entry) entries.set(entry[1]!, current!)
			continue
		}
		const row = /^\| `([^`]+)` \|/.exec(line)
		if (row && current) current.push(row[1]!)
	}
	return entries
}

/** The package a report is of, from its first line (`# API report: \`<package>\``). */
const reportPackage = (text: string): string | undefined => /^# API report: `([^`]+)`/.exec(text)?.[1]

interface Listing {
	readonly packageName: string
	readonly entry: string
	readonly names: ReadonlyArray<string>
}

/** Every entry of every `api/*.api.md`. */
const allListings = (): ReadonlyArray<Listing> =>
	readdirSync(join(ROOT, "api"))
		.filter((f) => f.endsWith(".api.md"))
		.sort()
		.flatMap((file) => {
			const text = read(`api/${file}`)
			const packageName = reportPackage(text) ?? file
			return [...reportEntries(text)].map(([entry, names]) => ({ packageName, entry, names }))
		})

/** `name: where, where` for each name whose listings `counts` says are too many. */
const sharedNames = (
	listings: ReadonlyArray<Listing>,
	counts: (where: ReadonlyArray<Listing>) => boolean
): ReadonlyArray<string> => {
	const byName = new Map<string, Array<Listing>>()
	for (const listing of listings) {
		for (const name of new Set(listing.names)) {
			const where = byName.get(name) ?? []
			where.push(listing)
			byName.set(name, where)
		}
	}
	return [...byName]
		.filter(([, where]) => counts(where))
		.map(([name, where]) => `${name}: ${where.map((l) => `${l.packageName} ${l.entry}`).join(", ")}`)
		.sort()
}

const isProjection = (l: Listing): boolean => (PROJECTION_PACKAGES as ReadonlyArray<string>).includes(l.packageName)
const isCore = (l: Listing): boolean => l.packageName === "causalog"

// ---------------------------------------------------------------------------------------------------------------

describe("The four projection packages (#511)", () => {
	it.fails("#511: each projection package loads alone and exports its namespaces", async () => {
		// The namespace check's control: a namespace export passes it and a function does not.
		expect(isNamespace(PostgresEntry.Postgres)).toBe(true)
		expect(isNamespace(PostgresEntry.applyStoreSchema)).toBe(false)
		expect(notNamespaces(PostgresEntry as unknown as Record<string, unknown>)).toContain("applyStoreSchema")

		// Variables, so vite does not resolve the entries when it transforms this file (batch 2's N5). Each is a
		// file URL: a relative specifier that leaves this package is read from vite's root, not from this file.
		const projectionEntry = sourceEntry("packages/projection/src/index.ts")
		const postgresEntry = sourceEntry("packages/projection-postgres/src/index.ts")
		const qbEntry = sourceEntry("packages/projection-postgres/src/qb/index.ts")
		const postgraphileEntry = sourceEntry("packages/projection-postgraphile/src/index.ts")
		const hostingEntry = sourceEntry("packages/projection-hosting/src/index.ts")

		// @ts-expect-error #511: not built yet
		const projection = (await import(/* @vite-ignore */ projectionEntry)) as typeof import("../../../projection/src/index.js")
		// @ts-expect-error #511: not built yet
		const projectionPostgres = (await import(/* @vite-ignore */ postgresEntry)) as typeof import("../../../projection-postgres/src/index.js")
		// @ts-expect-error #511: not built yet
		const qb = (await import(/* @vite-ignore */ qbEntry)) as typeof import("../../../projection-postgres/src/qb/index.js")
		// @ts-expect-error #511: not built yet
		const postgraphile = (await import(/* @vite-ignore */ postgraphileEntry)) as typeof import("../../../projection-postgraphile/src/index.js")
		// @ts-expect-error #511: not built yet
		const hosting = (await import(/* @vite-ignore */ hostingEntry)) as typeof import("../../../projection-hosting/src/index.js")

		expectNamespaces("@causalog/projection", projection, ["Intent", "Combine", "Freshness", "ModelTable"])
		expectNamespaces("@causalog/projection-postgres", projectionPostgres, [
			"Declaration",
			"Runtime",
			"CatchUp",
			"Tombstone",
			"Warm",
		])
		expectNamespaces("@causalog/projection-postgres/qb", qb, ["QbTable"])
		expectNamespaces("@causalog/projection-postgraphile", postgraphile, ["SmartTags"])
		expectNamespaces("@causalog/projection-hosting", hosting, ["Drain", "ReadFreshness"])

		// Controls: the namespaces are the projector's modules, read through the new entries.
		expect(projection.Freshness.Freshness.of("2 seconds").tier).toBe("NEAR")
		expect(Duration.toMillis(hosting.Drain.STEP_SLICE)).toBe(Duration.toMillis(Duration.minutes(2)))
	})

	it.fails("#511: the projection packages depend downward only", () => {
		const projection = manifest("packages/projection")
		const projectionPostgres = manifest("packages/projection-postgres")
		const postgraphile = manifest("packages/projection-postgraphile")
		const hosting = manifest("packages/projection-hosting")

		expect(projection.name).toBe("@causalog/projection")
		expect(projectionPostgres.name).toBe("@causalog/projection-postgres")
		expect(postgraphile.name).toBe("@causalog/projection-postgraphile")
		expect(hosting.name).toBe("@causalog/projection-hosting")

		// The pure package: its dependencies and peers are effect and the core.
		expect(
			dependsOn(projection).filter((name) => name !== "effect" && name !== "causalog"),
			"@causalog/projection depends on effect and causalog only"
		).toEqual([])

		// The Postgres package: on the pure package and the Postgres store, with effect-qb an optional peer.
		expect(dependsOn(projectionPostgres)).toEqual(
			expect.arrayContaining(["@causalog/projection", "@causalog/postgres"])
		)
		expect(Object.keys(projectionPostgres.peerDependencies ?? {})).toContain("effect-qb")
		expect(projectionPostgres.peerDependenciesMeta?.["effect-qb"]?.optional).toBe(true)

		// The two at the top: on the Postgres package.
		expect(dependsOn(postgraphile)).toContain("@causalog/projection-postgres")
		expect(dependsOn(hosting)).toContain("@causalog/projection-postgres")

		// Nothing depends on Alchemy's package, and the core on no projection package.
		const packages = workspacePackages()
		expect(packages.map((p) => p.manifest.name)).toEqual(expect.arrayContaining(["@causalog/alchemy", "causalog"]))
		expect(
			packages
				.filter((p) => p.manifest.name !== "@causalog/alchemy")
				.filter((p) =>
					[...dependsOn(p.manifest), ...Object.keys(p.manifest.devDependencies ?? {})].includes(
						"@causalog/alchemy"
					)
				)
				.map((p) => p.dir),
			"no package depends on @causalog/alchemy"
		).toEqual([])
		const core = packages.find((p) => p.manifest.name === "causalog")!.manifest
		expect(
			dependsOn(core).filter((name) => (PROJECTION_PACKAGES as ReadonlyArray<string>).includes(name)),
			"causalog depends on no projection package"
		).toEqual([])

		// The pure package's sources reach no SQL.
		expectScanFindsImports()
		expect(tsFilesUnder("packages/projection/src").length).toBeGreaterThan(0)
		expect(bannedImports("packages/projection/src", ["effect/sql", "pgsql-parser", "effect-qb"])).toEqual([])
	})

	it.fails("#511: the core holds no projector code and no SQL dependency for it", () => {
		// Control: the warm folds' port stays in the core.
		expect(existsSync(join(ROOT, "packages/causalog/src/WarmFolds.ts"))).toBe(true)

		expect(existsSync(join(ROOT, "packages/causalog/src/projector")), "packages/causalog/src/projector/").toBe(
			false
		)

		const core = manifest("packages/causalog")
		for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
			const names = Object.keys(core[field] ?? {})
			expect(names, `causalog's ${field}`).not.toContain("effect-qb")
			expect(names, `causalog's ${field}`).not.toContain("pgsql-parser")
		}

		expectScanFindsImports()
		expect(tsFilesUnder("packages/causalog/src").length).toBeGreaterThan(0)
		expect(bannedImports("packages/causalog/src", ["pgsql-parser", "effect-qb"])).toEqual([])
	})

	it.fails("#511: no export is in two entry points", () => {
		const listings = allListings()

		// The reader's control: it finds the core's entries and @causalog/postgres's names.
		expect(listings.filter(isCore).map((l) => l.entry)).toEqual(expect.arrayContaining([".", "./store"]))
		expect(listings.find((l) => l.packageName === "@causalog/postgres" && l.entry === ".")?.names).toContain(
			"Postgres"
		)

		// Each of the four packages has a report with at least one entry.
		for (const name of PROJECTION_PACKAGES) {
			const file = `api/${name.replace(/^@/, "").replace(/\//g, "-")}.api.md`
			expect(existsSync(join(ROOT, file)), file).toBe(true)
			expect(listings.filter((l) => l.packageName === name).length, `${name}'s entries`).toBeGreaterThan(0)
		}

		// First set: the projection entries and the core's. A name is in at most one projection entry, and not in
		// a projection entry and a core entry both.
		expect(
			sharedNames(listings.filter((l) => isProjection(l) || isCore(l)), (where) => {
				const projectionEntries = where.filter(isProjection).length
				return projectionEntries > 1 || (projectionEntries === 1 && where.some(isCore))
			})
		).toEqual([])

		// Second set: projection-postgres's two entries, `.` and `./qb`.
		const postgresEntries = listings.filter(
			(l) => l.packageName === "@causalog/projection-postgres" && (l.entry === "." || l.entry === "./qb")
		)
		expect(postgresEntries.map((l) => l.entry).sort()).toEqual([".", "./qb"])
		expect(sharedNames(postgresEntries, (where) => where.length > 1)).toEqual([])
	})
})
