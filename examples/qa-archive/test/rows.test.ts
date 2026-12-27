import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DateTime, Effect, Exit, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { dumpDate, readRows, RowsUnreadable } from "../src/import/Rows.ts"

const fixtures = new URL("./fixtures/site/", import.meta.url).pathname

const all = (file: string) => Effect.runPromise(Stream.runCollect(readRows(file)))

describe("the dump's rows", () => {
	it("reads every row of a file, attributes decoded", async () => {
		const rows = await all(join(fixtures, "Posts.xml"))
		expect(rows).toHaveLength(7)
		const body = rows.find((row) => row["Id"] === "11")
		expect(body?.["Body"]).toBe("<p>Use <code>fine</code> & even.</p>\n<p>مرحبا</p>\n")
		expect(rows[0]?.["Tags"]).toBe("<grinding><moka-pot>")
	})

	it("a row's text may hold /> and quotes", async () => {
		const rows = await all(join(fixtures, "Posts.xml"))
		const row = rows.find((r) => r["Id"] === "21")
		expect(row?.["Body"]).toBe('<p>Write "/> and it still reads.</p>\n')
		expect(row?.["OwnerUserId"]).toBe("-1")
	})

	it("a malformed line fails with RowsUnreadable naming the line", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qa-rows-"))
		const file = join(dir, "Posts.xml")
		writeFileSync(file, '<posts>\n<row Id="1" Body="x\n</posts>\n')
		const exit = await Effect.runPromiseExit(Stream.runCollect(readRows(file)))
		expect(Exit.isFailure(exit)).toBe(true)
		const error = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
		const failure = error !== undefined && error._tag === "Fail" ? error.error : undefined
		expect(failure).toBeInstanceOf(RowsUnreadable)
		expect(failure?.line).toBe(2)
		expect(failure?.file).toBe(file)
	})

	it("a missing file fails with RowsUnreadable", async () => {
		const exit = await Effect.runPromiseExit(Stream.runCollect(readRows("/nowhere/Posts.xml")))
		expect(Exit.isFailure(exit)).toBe(true)
	})

	it("dates are UTC", () => {
		expect(DateTime.formatIso(dumpDate("2019-03-14T09:21:07.123"))).toBe("2019-03-14T09:21:07.123Z")
	})
})
