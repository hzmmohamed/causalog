/**
 * Where each dump table's import stopped: the last row imported, by its `(CreationDate, Id)`, the order the importer
 * reads a table in. Kept as a JSON file beside the store (`data/<target>.cursors.json`), so a stopped import
 * continues where each table stopped.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { Effect } from "effect"

/** A row's place in its table's order. */
export interface Position {
	readonly date: string
	readonly id: number
}

/** Whether `a` comes after `b` in a table's order. */
export const isAfter = (a: Position, b: Position): boolean => (a.date === b.date ? a.id > b.id : a.date > b.date)

/** The cursors of one store. */
export interface Cursors {
	readonly get: (table: string) => Position | undefined
	readonly set: (table: string, at: Position) => void
	/** Writes the cursors where they are kept. */
	readonly save: Effect.Effect<void>
	/** Forgets every cursor (a fresh import). */
	readonly clear: Effect.Effect<void>
}

const make = (initial: Record<string, Position>, write: (all: Record<string, Position>) => void, remove: () => void): Cursors => {
	let all = { ...initial }
	return {
		get: (table) => all[table],
		set: (table, at) => {
			all[table] = at
		},
		save: Effect.sync(() => write(all)),
		clear: Effect.sync(() => {
			all = {}
			remove()
		}),
	}
}

/** Cursors kept in memory only: the tests, and a store that is always fresh. */
export const memory = (): Cursors => make({}, () => {}, () => {})

/** Cursors kept in the JSON file at `path`, read now if it exists. */
export const file = (path: string): Cursors =>
	make(
		existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, Position>) : {},
		(all) => {
			mkdirSync(dirname(path), { recursive: true })
			writeFileSync(`${path}.tmp`, `${JSON.stringify(all, null, 2)}\n`)
			renameSync(`${path}.tmp`, path)
		},
		() => rmSync(path, { force: true })
	)

export const Cursors = { memory, file }
