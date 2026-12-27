/**
 * A table's rows in date order. A dump file is not in `CreationDate` order (a site's `Posts.xml` is far from it), so
 * a first pass streams the file and keeps, per row it wants, its date and `Id` as numbers and its place in the file:
 * four numbers a row, never the rows' text. The index is sorted by `(CreationDate, Id)`, and a second pass reads each row from its place.
 */
import { createReadStream } from "node:fs"
import { open } from "node:fs/promises"
import { parseRow, RowsUnreadable, type Row } from "./Rows.ts"

const NEWLINE = 0x0a

/** The rows of `file` that `keep` accepts, in `(CreationDate, Id)` order, read lazily. */
export async function* sortedRows(file: string, keep: (row: Row) => boolean = () => true): AsyncGenerator<Row> {
	const dates: Array<number> = []
	const ids: Array<number> = []
	const offsets: Array<number> = []
	const lengths: Array<number> = []
	let offset = 0
	let line = 0
	let carry: Buffer | undefined
	const index = (bytes: Buffer, at: number) => {
		line++
		const text = bytes.toString("utf8")
		const start = text.indexOf("<row")
		if (start === -1 || text.slice(0, start).trim().replace(/^\uFEFF/, "") !== "") return
		const row = parseRow(text, start)
		if (row === undefined) throw new RowsUnreadable({ file, line, reason: "not a whole <row … /> line" })
		if (!keep(row)) return
		const date = row["CreationDate"]
		if (date === undefined) throw new RowsUnreadable({ file, line, reason: "a row without a CreationDate" })
		const time = Date.parse(`${date}Z`)
		if (Number.isNaN(time)) throw new RowsUnreadable({ file, line, reason: `a CreationDate that isn't a date: ${date}` })
		dates.push(time)
		ids.push(Number(row["Id"] ?? 0) || 0)
		offsets.push(at)
		lengths.push(bytes.length)
	}
	try {
		for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
			let from = 0
			let buffer = chunk
			let base = offset
			if (carry !== undefined) {
				buffer = Buffer.concat([carry, chunk])
				base = offset - carry.length
				carry = undefined
			}
			for (let i = buffer.indexOf(NEWLINE); i !== -1; i = buffer.indexOf(NEWLINE, from)) {
				index(buffer.subarray(from, i), base + from)
				from = i + 1
			}
			if (from < buffer.length) carry = Buffer.from(buffer.subarray(from))
			offset += chunk.length
		}
		if (carry !== undefined && carry.length > 0) index(carry, offset - carry.length)
	} catch (error) {
		if (error instanceof RowsUnreadable) throw error
		throw new RowsUnreadable({ file, line, reason: error instanceof Error ? error.message : String(error) })
	}
	const order = Array.from(dates.keys()).sort((a, b) => dates[a]! - dates[b]! || ids[a]! - ids[b]!)
	const handle = await open(file, "r")
	try {
		for (const i of order) {
			const bytes = Buffer.alloc(lengths[i]!)
			await handle.read(bytes, 0, bytes.length, offsets[i]!)
			const text = bytes.toString("utf8")
			yield parseRow(text, text.indexOf("<row"))!
		}
	} finally {
		await handle.close()
	}
}
