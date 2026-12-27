/**
 * The import: a site's dump replayed as events, in date order, up to a cutoff. Each stage's tables are read in
 * `(CreationDate, Id)` order and merged by date, and each row runs its stage's import command, stamped with the
 * row's date. It resumes: a table's cursor is the last row whose command succeeded, saved every 1,000 rows and when
 * the import stops, and rows at or before it are passed over. Every event names its row's `Id` as its fact key, so a
 * row imported twice appends once.
 */
import { Actor, EventStore } from "causalog"
import type { EventStoreReader } from "causalog/store"
import { DateTime, Effect, Schema as S, Stream } from "effect"
import { Filter } from "../kit.ts"
import { registryAt } from "../model.ts"
import { isAfter, type Cursors, type Position } from "./Cursors.ts"
import type { Row } from "./Rows.ts"
import { importers as stage1 } from "./Stage1Rows.ts"
import type { Lookup, TableImporter } from "./Table.ts"
import { isWatermark } from "./Watermark.ts"

/** Each stage's tables, in the order rows of one instant are imported. */
export const IMPORTERS: Record<number, ReadonlyArray<TableImporter>> = { 1: stage1 }

/** What an import did. */
export interface ImportReport {
	readonly appended: Record<string, number>
	readonly skipped: Record<string, number>
	readonly seconds: number
	readonly eventsPerSecond: number
}

/** An import that stopped: a table it couldn't read, or a row whose command failed. */
export class ImportFailure extends S.TaggedError<ImportFailure>()("ImportFailure", {
	table: S.String,
	row: S.String,
	reason: S.String,
}) {}

export interface ImportOptions {
	readonly dir: string
	readonly stage: number
	readonly cutoff: DateTime.Utc
	readonly cursors: Cursors
	/** The tables to read instead of the stage's own (the tests wrap them). */
	readonly importers?: ReadonlyArray<TableImporter>
}

const SAVE_EVERY = 1_000

const reasonOf = (error: unknown): string =>
	error instanceof Error ? `${error.name}: ${error.message}` : typeof error === "object" && error !== null && "_tag" in error ? JSON.stringify(error) : String(error)

/** Every event the stores holds of the stage's tags, by its `seId`. */
const lookupOf = (stage: number) =>
	Effect.gen(function* () {
		const registry = registryAt(stage)
		const store = yield* EventStore.for(registry)
		const lookup = new Map<string, Map<number, string>>()
		for (const tag of Object.keys(registry.events) as Array<keyof typeof registry.events & string>) {
			const byId = new Map<number, string>()
			const events = yield* store.query(Filter.tag(tag))
			yield* Stream.runForEach(events, (event) =>
				Effect.sync(() => {
					const seId = (event.payload as { readonly seId?: number }).seId
					if (seId !== undefined) byId.set(seId, event.id as string)
				})
			)
			lookup.set(tag, byId)
		}
		return lookup
	})

interface Head {
	readonly importer: TableImporter
	readonly rows: AsyncIterator<Row>
	row: Row | undefined
}

const pull = (head: Head) =>
	Effect.tryPromise({
		try: () => head.rows.next(),
		catch: (error) => new ImportFailure({ table: head.importer.table, row: "", reason: reasonOf(error) }),
	}).pipe(
		Effect.map((next) => {
			head.row = next.done ? undefined : next.value
		})
	)

const positionOf = (row: Row): Position => ({ date: row["CreationDate"]!, id: Number(row["Id"]) })

/** Imports the site's dump in `dir` for `stage`, up to `cutoff`, continuing from `cursors`. */
export const importSite = (
	options: ImportOptions
): Effect.Effect<ImportReport, ImportFailure, EventStore | EventStoreReader | Actor.Identifier> =>
	Effect.gen(function* () {
		const started = Date.now()
		const importers = options.importers ?? IMPORTERS[options.stage]
		if (importers === undefined) return yield* new ImportFailure({ table: "", row: "", reason: `stage ${options.stage} has no importers` })
		const cutoff = DateTime.formatIso(options.cutoff).replace(/Z$/, "")
		const lookup: Lookup = yield* lookupOf(options.stage).pipe(
			Effect.mapError((error) => new ImportFailure({ table: "", row: "", reason: reasonOf(error) }))
		)
		const appended: Record<string, number> = {}
		const skipped: Record<string, number> = {}
		const heads: Array<Head> = importers.map((importer) => ({ importer, rows: importer.rows(options.dir)[Symbol.asyncIterator](), row: undefined }))
		for (const head of heads) yield* pull(head)
		let sinceSave = 0
		const step = Effect.gen(function* () {
			for (;;) {
				// The earliest row of any table; of one instant, the table listed first.
				let next: Head | undefined
				for (const head of heads)
					if (head.row !== undefined && head.row["CreationDate"]! <= cutoff && (next === undefined || head.row["CreationDate"]! < next.row!["CreationDate"]!)) next = head
				if (next === undefined) return
				const row = next.row!
				const table = next.importer.table
				const at = positionOf(row)
				const cursor = options.cursors.get(table)
				if (cursor === undefined || isAfter(at, cursor)) {
					if (isWatermark(table, row)) skipped["watermark"] = (skipped["watermark"] ?? 0) + 1
					else {
						const command = next.importer.toCommand(row, lookup)
						if ("skip" in command) skipped[command.skip] = (skipped[command.skip] ?? 0) + 1
						else {
							const events = yield* command.run.pipe(
								Effect.mapError((error) => new ImportFailure({ table, row: row["Id"] ?? "", reason: reasonOf(error) })),
								Effect.catchDefect((defect) => Effect.fail(new ImportFailure({ table, row: row["Id"] ?? "", reason: reasonOf(defect) })))
							)
							for (const event of events) {
								const known = lookup.get(event.tag)
								if (known?.has(event.seId) !== true) appended[event.tag] = (appended[event.tag] ?? 0) + 1
								known?.set(event.seId, event.id)
							}
						}
					}
					options.cursors.set(table, at)
					if (++sinceSave >= SAVE_EVERY) {
						sinceSave = 0
						yield* options.cursors.save
					}
				}
				yield* pull(next)
			}
		})
		yield* step.pipe(Effect.ensuring(options.cursors.save))
		for (const head of heads) yield* Effect.promise(async () => head.rows.return?.(undefined))
		const seconds = (Date.now() - started) / 1000
		const total = Object.values(appended).reduce((a, b) => a + b, 0)
		return { appended, skipped, seconds, eventsPerSecond: seconds === 0 ? total : total / seconds }
	})
