/**
 * #213 (C02): `@causalog/do`'s testing entry is a Durable Object's SQL storage over `node:sqlite`. It has the shape
 * of Cloudflare's `DurableObjectStorage` (`sql.exec`, `sql.databaseSize`, `transactionSync`, `transaction`) and
 * refuses what a Durable Object refuses: a transaction statement, more than 100 bound parameters, a statement over
 * 100,000 bytes, a value or a row over 8 MB.
 *
 * The tests land before the package exists, so they live here and reach it by relative source path (batch 5's N13).
 * The shim is loaded as `import(/* @vite-ignore *\/ specifier)` (batch 2's N5): vite resolves a literal import when it
 * transforms the file, so a module that does not exist yet would fail the whole file. C4 reads the package's files
 * and `scripts/workers-check.ts`, with controls that its import scan finds a planted import.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath, pathToFileURL } from "node:url"

import ts from "typescript"
import { describe, expect, it } from "vitest"

/** The repository's root, from this file (`packages/sqlite/src/test/`). */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url))

const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")

/** A file of the repository, as a URL `import()` takes. */
const sourceEntry = (path: string): string => pathToFileURL(join(ROOT, path)).href

/** The shim's module, as a variable so vite does not resolve it when it transforms this file (batch 2's N5). */
const SHIM = sourceEntry("packages/do/src/testing.ts")

// ---------------------------------------------------------------------------------------------------------------
// Values

/** An `ArrayBuffer` holding `bytes`. */
const buffer = (bytes: ReadonlyArray<number>): ArrayBuffer => new Uint8Array(bytes).buffer

const isArrayBuffer = (value: unknown): value is ArrayBuffer =>
	Object.prototype.toString.call(value) === "[object ArrayBuffer]"

/**
 * A value as the tests compare it: an `ArrayBuffer` becomes `{ blob: [bytes] }`, anything else stays as it is (so a
 * `Uint8Array` where an `ArrayBuffer` is due does not compare equal).
 */
const plain = (value: unknown): unknown => (isArrayBuffer(value) ? { blob: Array.from(new Uint8Array(value)) } : value)

const plainRow = (row: Record<string, unknown>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(row).map(([key, value]) => [key, plain(value)]))

/** The size of a statement as a Durable Object counts it: UTF-8 bytes. */
const bytesOf = (text: string): number => new TextEncoder().encode(text).length

/** `SELECT '…' AS s`, exactly `bytes` bytes long. */
const statementOfBytes = (bytes: number): string => {
	const statement = `SELECT '${"a".repeat(bytes - "SELECT '' AS s".length)}' AS s`
	expect(bytesOf(statement)).toBe(bytes)
	return statement
}

/** `SELECT 1 WHERE 1 = 1 OR 1 = 1 …`, with `ors` ORs joining its terms. */
const joinedOrs = (ors: number): string =>
	`SELECT 1 AS one WHERE ${Array.from({ length: ors + 1 }, () => "1 = 1").join(" OR ")}`

/**
 * Whether this Node's `node:sqlite` takes `limits`: an expression depth of 10 refuses a WHERE of 20 ORs. Probed,
 * since the version it came in is not the contract.
 */
const nodeTakesLimits = (): boolean => {
	let db: DatabaseSync
	try {
		db = new DatabaseSync(":memory:", { limits: { exprDepth: 10 } } as ConstructorParameters<typeof DatabaseSync>[1])
	} catch {
		return false
	}
	try {
		db.prepare(joinedOrs(20)).all()
		return false
	} catch {
		return true
	} finally {
		db.close()
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Imports in source

/**
 * The module specifiers a source loads at run time: `import … from`, `import "…"`, `export … from`, `import("…")`,
 * `require("…")` and `import x = require("…")`. A type-only import or export is left out (it is erased), and so is
 * anything in a comment or a string.
 */
const runtimeSpecifiers = (file: string, text: string): ReadonlyArray<string> => {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
	const found: Array<string> = []
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node)) {
			if (node.importClause?.isTypeOnly !== true && ts.isStringLiteral(node.moduleSpecifier)) {
				found.push(node.moduleSpecifier.text)
			}
		} else if (ts.isExportDeclaration(node)) {
			if (!node.isTypeOnly && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
				found.push(node.moduleSpecifier.text)
			}
		} else if (ts.isImportEqualsDeclaration(node)) {
			const reference = node.moduleReference
			if (!node.isTypeOnly && ts.isExternalModuleReference(reference) && ts.isStringLiteral(reference.expression)) {
				found.push(reference.expression.text)
			}
		} else if (ts.isCallExpression(node)) {
			const callee = node.expression
			const isLoad =
				callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")
			const first = node.arguments[0]
			if (isLoad && first !== undefined && ts.isStringLiteralLike(first)) found.push(first.text)
		}
		ts.forEachChild(node, visit)
	}
	visit(source)
	return found
}

/** The `.ts` file a relative specifier names from `from`: `./x.js` is `./x.ts`, a directory is its `index.ts`. */
const resolveRelative = (from: string, specifier: string): string | undefined => {
	const base = resolve(dirname(from), specifier)
	const candidates = [base.replace(/\.js$/, ".ts"), base, `${base}.ts`, join(base, "index.ts")]
	return candidates.find((candidate) => {
		try {
			return candidate.endsWith(".ts") && readFileSync(candidate) !== undefined
		} catch {
			return false
		}
	})
}

interface Reach {
	/** The files reached, relative to `root`. */
	readonly files: ReadonlyArray<string>
	/** `file: specifier` for each Node built-in a reached file loads. */
	readonly builtins: ReadonlyArray<string>
	/** `file: specifier` for each load of the testing entry (`testing`, or the package's `/testing` subpath). */
	readonly testing: ReadonlyArray<string>
	/** `file: specifier` for each relative specifier that names no file. */
	readonly unresolved: ReadonlyArray<string>
}

/**
 * Every module reachable from `entry` through relative specifiers (absolute paths), and what those modules load: the
 * Node built-ins, the testing entry (`testing`, or `testingSpecifier`) and what does not resolve. A package
 * specifier is not followed: workers-check bundles the dependencies.
 */
const reach = (root: string, entry: string, testing: string, testingSpecifier: string): Reach => {
	const seen = new Set<string>()
	const builtins: Array<string> = []
	const testingLoads: Array<string> = []
	const unresolved: Array<string> = []
	const queue = [entry]
	while (queue.length > 0) {
		const file = queue.shift()!
		if (seen.has(file)) continue
		seen.add(file)
		const name = relative(root, file)
		for (const specifier of runtimeSpecifiers(file, readFileSync(file, "utf8"))) {
			if (specifier.startsWith(".")) {
				const target = resolveRelative(file, specifier)
				if (target === undefined) unresolved.push(`${name}: ${specifier}`)
				else {
					if (target === testing) testingLoads.push(`${name}: ${specifier}`)
					queue.push(target)
				}
			} else if (specifier === testingSpecifier) testingLoads.push(`${name}: ${specifier}`)
			else if (isBuiltin(specifier)) builtins.push(`${name}: ${specifier}`)
		}
	}
	return { files: [...seen].map((file) => relative(root, file)).sort(), builtins, testing: testingLoads, unresolved }
}

/** The scan's control: a planted tree whose entry reaches `node:fs`, `fs` and the testing entry. */
const expectScanFindsPlantedImports = () => {
	const dir = mkdtempSync(join(tmpdir(), "causalog-do-scan-"))
	try {
		const write = (name: string, text: string) => writeFileSync(join(dir, name), text)
		write("index.ts", [`export * from "./a.js"`, `export type { Shape } from "./types.js"`].join("\n"))
		write(
			"a.ts",
			[
				`import type { IncomingMessage } from "node:http"`,
				`import { Effect } from "effect"`,
				`// import { homedir } from "node:os"`,
				`/** as \`import { cpus } from "node:os"\` once did */`,
				`const text = 'import "node:os"'`,
				`export { b } from "./b.js"`,
				`export const lazy = () => import("node:fs")`,
			].join("\n")
		)
		write("b.ts", [`import { readFileSync } from "fs"`, `import * as Shim from "./testing.js"`, `export const b = 1`].join("\n"))
		write("types.ts", `import { DatabaseSync } from "node:sqlite"\nexport type Shape = DatabaseSync`)
		write("testing.ts", `import { DatabaseSync } from "node:sqlite"\nexport const t = DatabaseSync`)
		write("clean.ts", `import { Effect } from "effect"\nexport { Effect }`)
		write("sub.ts", `import { t } from "@planted/do/testing"\nexport { t }`)

		const planted = reach(dir, join(dir, "index.ts"), join(dir, "testing.ts"), "@planted/do/testing")
		expect(planted.files).toEqual(["a.ts", "b.ts", "index.ts", "testing.ts"])
		expect(planted.builtins).toEqual(["a.ts: node:fs", "b.ts: fs", "testing.ts: node:sqlite"])
		expect(planted.testing).toEqual(["b.ts: ./testing.js"])
		expect(planted.unresolved).toEqual([])

		const clean = reach(dir, join(dir, "clean.ts"), join(dir, "testing.ts"), "@planted/do/testing")
		expect(clean).toEqual({ files: ["clean.ts"], builtins: [], testing: [], unresolved: [] })

		const bySubpath = reach(dir, join(dir, "sub.ts"), join(dir, "testing.ts"), "@planted/do/testing")
		expect(bySubpath.testing).toEqual(["sub.ts: @planted/do/testing"])

		write("broken.ts", `export * from "./missing.js"`)
		expect(reach(dir, join(dir, "broken.ts"), join(dir, "testing.ts"), "").unresolved).toEqual([
			"broken.ts: ./missing.js",
		])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

/** What `scripts/workers-check.ts` exports to classify the published entries. */
interface WorkersCheck {
	readonly repositoryEntries: () => {
		readonly entries: ReadonlyArray<{ readonly name: string; readonly kind: string }>
		readonly skipped: ReadonlyArray<string>
		readonly failures: ReadonlyArray<string>
	}
}

// ---------------------------------------------------------------------------------------------------------------

describe("#213: the Durable Object's SQL storage, in Node", () => {
	it.fails("#213: the shim stores and reads back a table as a Durable Object does", async () => {
		// @ts-expect-error #213: not built yet
		const { DurableObjectStorage } = (await import(/* @vite-ignore */ SHIM)) as typeof import("../../../do/src/testing.js")

		const storage = DurableObjectStorage.make()
		const sql = storage.sql
		sql.exec("CREATE TABLE parcels (id TEXT PRIMARY KEY, weight REAL, pieces INTEGER, note TEXT, label BLOB)")
		const rows = [
			{ id: "p1", weight: 2.5, pieces: 3, note: "fragile", label: [1, 2, 3] },
			{ id: "p2", weight: 0.75, pieces: 1, note: null, label: [255, 0] },
			{ id: "p3", weight: 12, pieces: 0, note: "été", label: [7] },
		]
		for (const row of rows) {
			sql.exec("INSERT INTO parcels VALUES (?, ?, ?, ?, ?)", row.id, row.weight, row.pieces, row.note, buffer(row.label))
		}
		const expected = rows.map((row) => ({ ...row, label: { blob: row.label } }))
		const select = "SELECT id, weight, pieces, note, label FROM parcels ORDER BY id"

		expect(sql.exec(select).columnNames).toEqual(["id", "weight", "pieces", "note", "label"])
		expect([...sql.exec(select)].map(plainRow)).toEqual(expected)
		expect(sql.exec(select).toArray().map(plainRow)).toEqual(expected)
		expect([...sql.exec(select).raw()].map((values) => [...values].map(plain))).toEqual(
			expected.map((row) => [row.id, row.weight, row.pieces, row.note, row.label])
		)
		expect(plainRow(sql.exec("SELECT id, weight, pieces, note, label FROM parcels WHERE id = ?", "p2").one())).toEqual(
			expected[1]
		)
		expect(() => sql.exec(select).one()).toThrow()

		const label = sql.exec("SELECT label FROM parcels WHERE id = ?", "p1").one()["label"]
		expect(isArrayBuffer(label), "a blob comes back as an ArrayBuffer").toBe(true)

		const before = sql.databaseSize
		expect(before).toBeGreaterThan(0)
		sql.exec("CREATE TABLE payloads (body BLOB)")
		sql.exec("INSERT INTO payloads VALUES (?)", new ArrayBuffer(1_000_000))
		expect(sql.databaseSize).toBeGreaterThanOrEqual(before + 1_000_000)

		// Second set: a file, closed and made again, still holds its rows.
		const dir = mkdtempSync(join(tmpdir(), "causalog-do-shim-"))
		try {
			const filename = join(dir, "object.sqlite")
			const first = DurableObjectStorage.make({ filename })
			first.sql.exec("CREATE TABLE scans (parcel TEXT, at INTEGER, image BLOB)")
			first.sql.exec("INSERT INTO scans VALUES (?, ?, ?)", "p9", 1_700_000_000_000, buffer([9, 8]))
			first.sql.exec("INSERT INTO scans VALUES (?, ?, ?)", "p10", -4, null)
			first.sql.exec("INSERT INTO scans VALUES (?, ?, ?)", "", 0.5, buffer([0]))
			first.close()

			const again = DurableObjectStorage.make({ filename })
			expect(again.sql.exec("SELECT parcel, at, image FROM scans ORDER BY at").toArray().map(plainRow)).toEqual([
				{ parcel: "p10", at: -4, image: null },
				{ parcel: "", at: 0.5, image: { blob: [0] } },
				{ parcel: "p9", at: 1_700_000_000_000, image: { blob: [9, 8] } },
			])
			again.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it.fails(
		"#213: the shim refuses what a Durable Object refuses",
		async () => {
			// @ts-expect-error #213: not built yet
			const { DurableObjectStorage } = (await import(/* @vite-ignore */ SHIM)) as typeof import("../../../do/src/testing.js")

			const storage = DurableObjectStorage.make()
			const sql = storage.sql
			sql.exec("CREATE TABLE notes (v)")
			sql.exec("CREATE TABLE pairs (a, b)")

			/** A next statement works. */
			const stillWorks = () => expect(sql.exec("SELECT 1 AS one").one()).toEqual({ one: 1 })
			const refused = (query: string, bindings: ReadonlyArray<unknown>, message?: RegExp) => {
				expect(() => sql.exec(query, ...bindings).toArray(), query.slice(0, 80)).toThrow(message)
				stillWorks()
			}

			// Transaction statements, with a message naming transactionSync.
			for (const statement of ["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT parcel_scan"]) {
				for (const written of [
					statement,
					statement.toLowerCase(),
					`/* a comment */ ${statement}`,
					`-- a comment\n${statement}`,
					`    ${statement}`,
					`\n\t  ${statement}`,
				]) {
					refused(written, [], /transactionSync/)
				}
			}

			// Bound parameters: 100 is the most.
			// An IN list, so the expression stays shallow: the depth limit is not what refuses 101.
			const placeholders = (n: number) => `SELECT 42 IN (${Array.from({ length: n }, () => "?").join(", ")}) AS found`
			const values = (n: number) => Array.from({ length: n }, (_, i) => i)
			refused(placeholders(101), values(101))
			expect(sql.exec(placeholders(100), ...values(100)).one()).toEqual({ found: 1 })

			// Statements: 100,000 bytes is the most, counted in bytes, not characters.
			refused(statementOfBytes(100_001), [])
			const twoByte = `SELECT '${"é".repeat(60_000)}' AS s`
			expect(twoByte.length).toBeLessThan(100_000)
			expect(bytesOf(twoByte)).toBeGreaterThan(100_000)
			refused(twoByte, [])
			expect(sql.exec(statementOfBytes(100_000)).toArray()).toHaveLength(1)

			// Values and rows: 8 MB is the most.
			refused("INSERT INTO notes VALUES (?)", [new ArrayBuffer(Math.ceil(8.1 * 1024 * 1024))])
			refused("INSERT INTO pairs VALUES (?, ?)", [new ArrayBuffer(5_000_000), new ArrayBuffer(5_000_000)])
			sql.exec("INSERT INTO notes VALUES (?)", new ArrayBuffer(8_000_000))
			expect(sql.exec("SELECT length(v) AS n FROM notes").one()).toEqual({ n: 8_000_000 })

			// The word alone is no transaction statement.
			sql.exec("INSERT INTO notes VALUES (?)", "BEGIN")
			expect(sql.exec("SELECT 'BEGIN' AS v").one()).toEqual({ v: "BEGIN" })
			expect(sql.exec("SELECT v FROM notes WHERE v = ?", "BEGIN").toArray()).toEqual([{ v: "BEGIN" }])

			// Expression depth, where this Node's node:sqlite can be told it.
			if (nodeTakesLimits()) refused(joinedOrs(101), [])
		},
		30_000
	)

	it.fails("#213: the shim's transactions commit and roll back", async () => {
		// @ts-expect-error #213: not built yet
		const { DurableObjectStorage } = (await import(/* @vite-ignore */ SHIM)) as typeof import("../../../do/src/testing.js")

		const storage = DurableObjectStorage.make()
		storage.sql.exec("CREATE TABLE scans (n INTEGER)")
		const insert = (n: number) => {
			storage.sql.exec("INSERT INTO scans VALUES (?)", n)
		}
		const stored = (): ReadonlyArray<unknown> =>
			storage.sql
				.exec("SELECT n FROM scans ORDER BY n")
				.toArray()
				.map((row: Record<string, unknown>) => row["n"])
		const boom = new Error("boom")
		const thrown = (f: () => unknown): unknown => {
			try {
				f()
			} catch (error) {
				return error
			}
			return undefined
		}

		// transactionSync returns its function's value and keeps its rows.
		expect(
			storage.transactionSync(() => {
				insert(1)
				insert(2)
				return "committed"
			})
		).toBe("committed")
		expect(stored()).toEqual([1, 2])

		// When the function throws, the error comes out and no row stays.
		expect(
			thrown(() =>
				storage.transactionSync(() => {
					insert(3)
					throw boom
				})
			)
		).toBe(boom)
		expect(stored()).toEqual([1, 2])

		// A nested one that throws loses only its own rows.
		storage.transactionSync(() => {
			insert(10)
			expect(
				thrown(() =>
					storage.transactionSync(() => {
						insert(11)
						throw boom
					})
				)
			).toBe(boom)
			insert(12)
		})
		expect(stored()).toEqual([1, 2, 10, 12])

		// Given an async function, transactionSync returns its promise and keeps what ran before the first await.
		let promise: Promise<void> | undefined
		const returned = storage.transactionSync(() => {
			promise = (async () => {
				insert(20)
				await Promise.resolve()
				insert(21)
			})()
			return promise
		})
		expect(returned).toBe(promise)
		await returned
		expect(stored()).toContain(20)

		// transaction(async txn) keeps its rows; txn.rollback() and a rejection lose them.
		await expect(
			storage.transaction(async () => {
				insert(30)
				await Promise.resolve()
				insert(31)
				return "kept"
			})
		).resolves.toBe("kept")
		expect(stored()).toEqual(expect.arrayContaining([30, 31]))

		await storage.transaction(async (txn: { rollback(): void }) => {
			insert(40)
			await Promise.resolve()
			insert(41)
			txn.rollback()
		})
		await expect(
			storage.transaction(async () => {
				insert(50)
				await Promise.resolve()
				insert(51)
				throw boom
			})
		).rejects.toBe(boom)
		const after = stored()
		for (const lost of [40, 41, 50, 51]) expect(after).not.toContain(lost)
		expect(after).toEqual(expect.arrayContaining([1, 2, 10, 12, 20, 30, 31]))
	})

	it.fails("#213: the package's main entry loads without Node, and the shim is its testing entry", async () => {
		expectScanFindsPlantedImports()

		const manifest = JSON.parse(read("packages/do/package.json")) as {
			readonly name?: string
			readonly exports?: Record<string, unknown>
		}
		expect(manifest.name).toBe("@causalog/do")
		expect(Object.keys(manifest.exports ?? {})).toEqual(expect.arrayContaining([".", "./testing"]))

		const testing = join(ROOT, "packages/do/src/testing.ts")
		const main = reach(ROOT, join(ROOT, "packages/do/src/index.ts"), testing, "@causalog/do/testing")
		expect(main.files).toContain("packages/do/src/index.ts")
		expect(main.builtins, "the main entry reaches no Node built-in").toEqual([])
		expect(main.testing, "the main entry does not load the testing entry").toEqual([])
		expect(main.unresolved).toEqual([])

		const shim = reach(ROOT, testing, testing, "@causalog/do/testing")
		expect(shim.builtins.map((load) => load.replace(/^.*: /, ""))).toContain("node:sqlite")

		// workers-check's classification, with a control on two entries it classifies today.
		const check = (await import(/* @vite-ignore */ sourceEntry("scripts/workers-check.ts"))) as WorkersCheck
		const { entries, skipped, failures } = check.repositoryEntries()
		expect(entries.find((entry) => entry.name === "@causalog/sqlite")?.kind).toBe("clean")
		expect(skipped.some((entry) => entry.startsWith("@causalog/projection-postgres/testing ("))).toBe(true)
		expect(entries.find((entry) => entry.name === "@causalog/do")?.kind).toBe("clean")
		expect(skipped.filter((entry) => entry.startsWith("@causalog/do/testing ("))).toHaveLength(1)
		expect(entries.map((entry) => entry.name)).not.toContain("@causalog/do/testing")
		expect(failures.filter((failure) => failure.includes("@causalog/do") || failure.includes("packages/do"))).toEqual(
			[]
		)
	})
})
