/** What the importer runs per dump table, and what a table's rows turn into. */
import type { Actor, EventStore } from "causalog"
import type { EventStoreReader } from "causalog/store"
import type { Effect } from "effect"
import type { Row } from "./Rows.ts"

/** Each imported tag's events by their dump `Id` (`seId`): how a row names the event of another row. */
export type Lookup = ReadonlyMap<string, Map<number, string>>

/** What one row asks of the store: a command run, appending one event of `tag` for the row's `seId`. */
export interface CommandCall {
	readonly tag: string
	readonly seId: number
	/** Runs the command; succeeds with the appended event's id. */
	readonly run: Effect.Effect<string, unknown, EventStore | EventStoreReader | Actor.Identifier>
}

/** A row the import leaves out, counted under `skipped[counted]`. */
export interface Skip {
	readonly skip: string
}

/** One dump table's import. */
export interface TableImporter {
	/** The table, as the cursors name it (`Users`, `Posts`). */
	readonly table: string
	/** The table's rows in `(CreationDate, Id)` order, joined with what they need from other tables. */
	readonly rows: (dir: string) => AsyncIterable<Row>
	/** The command a row runs, or why it is left out. */
	readonly toCommand: (row: Row, lookup: Lookup) => CommandCall | Skip
}
