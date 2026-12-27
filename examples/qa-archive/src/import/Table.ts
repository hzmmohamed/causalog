/** What the importer runs per dump table, and what a table's rows turn into. */
import type { Actor, EventStore } from "causalog"
import type { EventStoreReader } from "causalog/store"
import type { Effect } from "effect"
import type { Row } from "./Rows.ts"

/** Each imported tag's events by their dump `Id` (`seId`): how a row names the event of another row. */
export type Lookup = ReadonlyMap<string, Map<number, string>>

/** An event a row's commands appended: its tag, its dump `Id` and its id. */
export interface Appended {
	readonly tag: string
	readonly seId: number
	readonly id: string
}

/**
 * What one row asks of the store: its command, and before it any row of another table it names that isn't imported
 * yet (a post's owner who registered after it), so a row's references never depend on the order of the import.
 */
export interface CommandCall {
	/** Runs the commands; succeeds with every event they appended, the row's own last. */
	readonly run: Effect.Effect<ReadonlyArray<Appended>, unknown, EventStore | EventStoreReader | Actor.Identifier>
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
