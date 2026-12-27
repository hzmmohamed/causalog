import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { sortedRows } from "../src/import/Sorted.ts"

const collect = async (file: string) => {
	const out = []
	for await (const row of sortedRows(file)) out.push(row)
	return out
}

describe("a table in date order", () => {
	it("sorts by (CreationDate, Id) across chunk boundaries, with a BOM, CRLF and multi-byte text", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qa-sorted-"))
		const file = join(dir, "Posts.xml")
		const n = 3_000
		const lines = ["\uFEFF<?xml version=\"1.0\" encoding=\"utf-8\"?>", "<posts>"]
		// Dates descending, two rows per instant, bodies long and multi-byte so rows straddle the 64 KB chunks.
		for (let i = 0; i < n; i++) {
			const second = String(59 - (Math.floor(i / 2) % 60)).padStart(2, "0")
			const minute = String(59 - Math.floor(i / 120)).padStart(2, "0")
			lines.push(`  <row Id="${n - i}" CreationDate="2016-01-01T00:${minute}:${second}.000" Body="مرحبا é ${"ü".repeat(i % 97)} ${i}" />`)
		}
		lines.push("</posts>", "")
		writeFileSync(file, lines.join("\r\n"))
		const rows = await collect(file)
		expect(rows).toHaveLength(n)
		const keys = rows.map((r) => [r["CreationDate"]!, Number(r["Id"])] as const)
		const sorted = [...keys].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))
		expect(keys).toEqual(sorted)
		const byId = new Map(rows.map((r) => [Number(r["Id"]), r["Body"]]))
		for (const i of [0, 1, 96, 1_234, n - 1]) expect(byId.get(n - i)).toBe(`مرحبا é ${"ü".repeat(i % 97)} ${i}`)
	})

	it("keeps only the rows asked for", async () => {
		const dir = mkdtempSync(join(tmpdir(), "qa-sorted-"))
		const file = join(dir, "PostHistory.xml")
		writeFileSync(file, '<posthistory>\n  <row Id="2" PostHistoryTypeId="5" CreationDate="2016-01-01T00:00:00.000" />\n  <row Id="1" PostHistoryTypeId="2" CreationDate="2016-01-02T00:00:00.000" />\n</posthistory>\n')
		const out = []
		for await (const row of sortedRows(file, (r) => r["PostHistoryTypeId"] === "2")) out.push(row["Id"])
		expect(out).toEqual(["1"])
	})
})
