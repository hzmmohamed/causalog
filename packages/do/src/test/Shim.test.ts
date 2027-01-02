/**
 * The shim's paths that the criteria tests of #213 (`packages/sqlite/src/test/DurableObjectShim.test.ts`) do not
 * reach: the other transaction words, a query of several statements, the values it binds and refuses, and a
 * transaction inside another of the other kind.
 */
import { DatabaseSync } from "node:sqlite"

import { describe, expect, it } from "vitest"

import { Limits } from "../index.js"
import { DurableObjectStorage } from "../testing.js"

const withStorage = (f: (storage: DurableObjectStorage.Shim) => void | Promise<void>) => async () => {
	const storage = DurableObjectStorage.make()
	try {
		await f(storage)
	} finally {
		storage.close()
	}
}

const stored = (storage: DurableObjectStorage.Shim): ReadonlyArray<unknown> =>
	storage.sql
		.exec<{ n: number }>("SELECT n FROM scans ORDER BY n")
		.toArray()
		.map((row) => row.n)

describe("the Durable Object shim", () => {
	it(
		"refuses END and RELEASE as it refuses BEGIN, and a transaction word in any statement of a query",
		withStorage((storage) => {
			for (const query of ["END", "release causalog_shim_1", "SELECT 1; BEGIN", "SELECT 1;\n-- next\nrollback"]) {
				expect(() => storage.sql.exec(query), query).toThrow(/transactionSync/)
			}
			expect(storage.sql.exec("SELECT 'a;BEGIN' AS v").one()).toEqual({ v: "a;BEGIN" })
			expect(storage.sql.exec(`SELECT 1 AS "BEGIN"`).one()).toEqual({ BEGIN: 1 })
		})
	)

	it(
		"runs a query of several statements, the last one's rows in its cursor, and binds the values to the last one",
		withStorage((storage) => {
			const cursor = storage.sql.exec(
				"CREATE TABLE scans (n INTEGER); INSERT INTO scans VALUES (1); /* two */ INSERT INTO scans VALUES (2); SELECT n FROM scans ORDER BY n;"
			)
			expect(cursor.toArray()).toEqual([{ n: 1 }, { n: 2 }])
			// As in workerd: the values bind to the last statement; one before it may have no parameter.
			expect(storage.sql.exec("INSERT INTO scans VALUES (3); SELECT n FROM scans WHERE n > ?", 1).toArray()).toEqual([{ n: 2 }, { n: 3 }])
			expect(() => storage.sql.exec("INSERT INTO scans VALUES (?); SELECT 1", 4)).toThrow(/only the last statement can have parameters/)
			expect(() => storage.sql.exec("SELECT ':not a parameter' AS s; SELECT ? AS n", 5).toArray()).not.toThrow()
			// Nor is a sign in a comment, or a `$` inside a name.
			expect(() => storage.sql.exec("SELECT 1 AS a$b /* :c ? */; -- @d\nSELECT ? AS n", 6).toArray()).not.toThrow()
			expect(() => storage.sql.exec("SELECT $x AS v; SELECT 1", 7)).toThrow(/only the last statement can have parameters/)
			expect(stored(storage)).toEqual([1, 2, 3])
		})
	)

	it(
		"binds a typed array as a blob, a boolean or an object as its text, undefined as null, and refuses a bigint",
		withStorage((storage) => {
			storage.sql.exec("CREATE TABLE blobs (b)")
			storage.sql.exec("INSERT INTO blobs VALUES (?)", new Uint8Array([5, 6, 7]).subarray(1))
			const blob = storage.sql.exec<{ b: ArrayBuffer }>("SELECT b FROM blobs").one().b
			expect(Array.from(new Uint8Array(blob))).toEqual([6, 7])
			// As in workerd: what is not a string, a number, null or bytes is bound as the text String() gives it.
			const kept = (value: unknown) => storage.sql.exec("SELECT ? AS v, typeof(?) AS t", value, value).one()
			expect(kept(true)).toEqual({ v: "true", t: "text" })
			expect(kept(false)).toEqual({ v: "false", t: "text" })
			expect(kept({ n: 1 })).toEqual({ v: "[object Object]", t: "text" })
			expect(kept(undefined)).toEqual({ v: null, t: "null" })
			expect(kept(7)).toEqual({ v: 7, t: "real" })
			expect(() => storage.sql.exec("SELECT ? AS v", 1n)).toThrow(TypeError)
		})
	)

	it(
		"refuses a LIKE or GLOB pattern over 50 bytes itself, and matches as SQLite does below it",
		withStorage((storage) => {
			const like = (pattern: string, escape?: string) =>
				escape === undefined
					? storage.sql.exec<{ m: number }>("SELECT 'a_c' LIKE ? AS m", pattern).one().m
					: storage.sql.exec<{ m: number }>("SELECT 'a_c' LIKE ? ESCAPE ? AS m", pattern, escape).one().m
			// The shim's own refusal, whatever this Node's node:sqlite passes on to SQLite's limit.
			expect(() => like(`${"a".repeat(50)}%`)).toThrow(/LIKE or GLOB pattern too complex.*Limits.likePatternBytes/)
			expect(() => storage.sql.exec("SELECT 'abc' GLOB ? AS m", `${"a".repeat(50)}*`).toArray()).toThrow(/LIKE or GLOB pattern too complex.*Limits.likePatternBytes/)
			expect(like(`${"a".repeat(49)}%`)).toBe(0)
			expect([like("A%"), like("a\\_c", "\\"), like("ab_", "\\"), like("_")]).toEqual([1, 1, 0, 0])
			expect(storage.sql.exec<{ m: number }>("SELECT 'abc' GLOB 'a*' AS g, 'abc' GLOB 'A*' AS m").one()).toEqual({ g: 1, m: 0 })
			expect(storage.sql.exec("SELECT NULL LIKE 'a' AS m").one()).toEqual({ m: null })
		})
	)

	it(
		"answers LIKE and GLOB over an integer and a real as SQLite's own does",
		withStorage((storage) => {
			const schema = "CREATE TABLE nums (i INTEGER, r REAL)"
			const insert = "INSERT INTO nums VALUES (12, 1.0), (102, 2.5)"
			const query =
				"SELECT i LIKE '%2' AS a, i GLOB '1*' AS b, r LIKE '1.0' AS c, r LIKE '%.0' AS d, r GLOB '*.5' AS e, i LIKE ? AS f FROM nums ORDER BY i"
			storage.sql.exec(schema)
			storage.sql.exec(insert)
			const reference = new DatabaseSync(":memory:")
			reference.exec(schema)
			reference.exec(insert)
			const expected = reference.prepare(query).all("1%").map((row) => ({ ...row }))
			reference.close()
			expect(expected[0]).toEqual({ a: 1, b: 1, c: 1, d: 1, e: 0, f: 1 })
			expect(storage.sql.exec(query, "1%").toArray()).toEqual(expected)
		})
	)

	it(
		"counts a string's bytes against a value's limit",
		withStorage((storage) => {
			const text = "é".repeat(Limits.rowBytes / 2 + 1)
			expect(text.length).toBeLessThan(Limits.rowBytes)
			expect(() => storage.sql.exec("SELECT length(?) AS n", text)).toThrow(/Limits.rowBytes/)
		})
	)

	it(
		"gives one() no row as an error, and raw() both columns of one name",
		withStorage((storage) => {
			expect(() => storage.sql.exec("SELECT 1 AS n WHERE 0").one()).toThrow(/exactly one/)
			const cursor = storage.sql.exec("SELECT 1 AS n, 2 AS n")
			expect(cursor.columnNames).toEqual(["n", "n"])
			expect([...cursor.raw()]).toEqual([[1, 2]])
			expect(storage.sql.exec("CREATE TABLE t (x)").columnNames).toEqual([])
		})
	)

	it(
		"discards a transactionSync inside transaction() with it, and keeps a rolled-back transaction's value",
		withStorage(async (storage) => {
			storage.sql.exec("CREATE TABLE scans (n INTEGER)")
			const value = await storage.transaction(async (txn) => {
				storage.transactionSync(() => storage.sql.exec("INSERT INTO scans VALUES (1)"))
				await Promise.resolve()
				storage.sql.exec("INSERT INTO scans VALUES (2)")
				txn.rollback()
				return "discarded"
			})
			expect(value).toBe("discarded")
			expect(stored(storage)).toEqual([])

			await storage.transaction(async () => {
				storage.sql.exec("INSERT INTO scans VALUES (3)")
				expect(() =>
					storage.transactionSync(() => {
						storage.sql.exec("INSERT INTO scans VALUES (4)")
						throw new Error("inner")
					})
				).toThrow("inner")
			})
			expect(stored(storage)).toEqual([3])
		})
	)

	it(
		"runs two overlapping transaction() calls one after the other, so one that throws loses only its own rows",
		withStorage(async (storage) => {
			storage.sql.exec("CREATE TABLE scans (n INTEGER)")
			const order: Array<string> = []
			const boom = new Error("boom")
			const first = storage.transaction(async () => {
				order.push("first starts")
				storage.sql.exec("INSERT INTO scans VALUES (1)")
				await new Promise((resolve) => setTimeout(resolve, 5))
				storage.sql.exec("INSERT INTO scans VALUES (2)")
				order.push("first ends")
				throw boom
			})
			const second = storage.transaction(async () => {
				order.push("second starts")
				storage.sql.exec("INSERT INTO scans VALUES (3)")
				await Promise.resolve()
				storage.sql.exec("INSERT INTO scans VALUES (4)")
				return "kept"
			})
			await expect(first).rejects.toBe(boom)
			await expect(second).resolves.toBe("kept")
			expect(order).toEqual(["first starts", "first ends", "second starts"])
			expect(stored(storage)).toEqual([3, 4])

			// The other way round: the first keeps its rows, the second throws and loses its own.
			const kept = storage.transaction(async () => {
				await Promise.resolve()
				storage.sql.exec("INSERT INTO scans VALUES (5)")
			})
			const lost = storage.transaction(async () => {
				storage.sql.exec("INSERT INTO scans VALUES (6)")
				throw boom
			})
			await kept
			await expect(lost).rejects.toBe(boom)
			expect(stored(storage)).toEqual([3, 4, 5])
		})
	)

	it(
		"nests a transaction() started inside another instead of waiting for it",
		withStorage(async (storage) => {
			storage.sql.exec("CREATE TABLE scans (n INTEGER)")
			await storage.transaction(async () => {
				storage.sql.exec("INSERT INTO scans VALUES (1)")
				await expect(
					storage.transaction(async () => {
						storage.sql.exec("INSERT INTO scans VALUES (2)")
						await Promise.resolve()
						throw new Error("inner")
					})
				).rejects.toThrow("inner")
				await storage.transaction(async () => {
					storage.sql.exec("INSERT INTO scans VALUES (3)")
				})
			})
			expect(stored(storage)).toEqual([1, 3])
		})
	)

	it(
		"runs two overlapping transaction() calls nested in one transaction one after the other",
		withStorage(async (storage) => {
			storage.sql.exec("CREATE TABLE scans (n INTEGER)")
			const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
			const results = await storage.transaction(async () => {
				storage.sql.exec("INSERT INTO scans VALUES (1)")
				const a = storage
					.transaction(async () => {
						storage.sql.exec("INSERT INTO scans VALUES (2)")
						await sleep(5)
						throw new Error("boom")
					})
					.catch((error: Error) => `A: ${error.message}`)
				const b = storage
					.transaction(async () => {
						storage.sql.exec("INSERT INTO scans VALUES (3)")
						await sleep(20)
						return "B: ok"
					})
					.catch((error: Error) => `B: ${error.message}`)
				return [await a, await b]
			})
			expect(results).toEqual(["A: boom", "B: ok"])
			expect(stored(storage)).toEqual([1, 3])
		})
	)
})
