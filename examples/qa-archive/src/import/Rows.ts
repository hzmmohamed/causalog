/**
 * The dump's rows. A Stack Exchange dump table is one XML file: a root element, then one `<row … />` per line, its
 * columns as attributes. Newlines inside a value are written as `&#xA;`, so a row never spans lines, and the file is
 * read line by line without loading it whole.
 */
import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { DateTime, Schema as S, Stream } from "effect"

/** One `<row … />`: its attributes by name, entities decoded. */
export type Row = Readonly<Record<string, string>>

/** A table file that can't be read, or a line that isn't a well-formed row. */
export class RowsUnreadable extends S.TaggedError<RowsUnreadable>()("RowsUnreadable", {
	file: S.String,
	line: S.Number,
	reason: S.String,
}) {}

const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }

/** Decodes the five named entities and the numeric ones (`&#xA;`, `&#10;`). */
export const decodeEntities = (value: string): string =>
	value.indexOf("&") === -1
		? value
		: value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, entity: string) => {
				if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
				if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10))
				return named[entity] ?? whole
			})

const attribute = /\s+([A-Za-z_][\w.-]*)="([^"]*)"/y
const end = /\s*\/>\s*$/y

/**
 * Parses one line that starts with `<row`: every attribute up to `/>`, or `undefined` when the line is not a whole
 * row. A value never holds a raw `"` (the dump writes `&quot;`), so `"/>` inside decoded text cannot end the row.
 */
export const parseRow = (line: string, start: number): Row | undefined => {
	const row: Record<string, string> = {}
	let at = start + 4
	for (;;) {
		attribute.lastIndex = at
		const match = attribute.exec(line)
		if (match === null) break
		row[match[1]!] = decodeEntities(match[2]!)
		at = attribute.lastIndex
	}
	end.lastIndex = at
	return end.test(line) ? row : undefined
}

/**
 * The rows of one table file, in file order, streamed. A line that starts a row but isn't one fails the stream with
 * `RowsUnreadable`, naming its line (counted from 1).
 */
export const readRows = (file: string): Stream.Stream<Row, RowsUnreadable> =>
	Stream.fromAsyncIterable(
		(async function* () {
			const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity })
			let n = 0
			for await (const line of lines) {
				n++
				const start = line.indexOf("<row")
				if (start === -1 || line.slice(0, start).trim().replace(/^\uFEFF/, "") !== "") continue
				const row = parseRow(line, start)
				if (row === undefined) throw new RowsUnreadable({ file, line: n, reason: "not a whole <row … /> line" })
				yield row
			}
		})(),
		(error) =>
			error instanceof RowsUnreadable
				? error
				: new RowsUnreadable({ file, line: 0, reason: error instanceof Error ? error.message : String(error) }),
	)

/** A dump date (`2019-03-14T09:21:07.123`, UTC without a zone) as a UTC date-time. */
export const dumpDate = (value: string): DateTime.Utc => DateTime.makeUnsafe(`${value}Z`)
