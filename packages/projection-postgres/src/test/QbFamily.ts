/**
 * One projector family declared twice (QL06): with DDL strings, and with
 * effect-qb's `Table.make`. Same tables, keys, defaults, LWW groups, touch
 * column, index and handlers; the Postgres test runs both over one history
 * and compares every row (`@causalog/postgres`,
 * `src/test/projector/QbTable.pg.test.ts`), the core tests check the model,
 * the rendered statements and that the parser is not loaded.
 *
 * - `things`: two LWW groups (`name`, `size`), an insert-only `created_at`, a
 *   touch column, a default, a nullable column with an index; tombstoned, so
 *   a removal is a tombstone and a later rename revives the row.
 * - `renames`: one LWW group stamped by columns of its own names.
 * - `seen`: insert-only.
 */
import { Column, Query, Table } from "effect-qb"
import { DateTime, Effect, Schema as S } from "effect"

import { DraftEventChain } from "../../../causalog/src/DraftEventChain.js"
import { EventStore } from "../../../causalog/src/EventStore.js"
import * as Registry from "../../../causalog/src/Registry.js"
import { Projector } from "../Builder.js"
import type { ProjectorHandler } from "../Builder.js"
import { ddl } from "../../../projection/src/Ddl.js"
import { Freshness } from "../../../projection/src/Freshness.js"
import { del, insert, stamp, upsert } from "../../../projection/src/Intent.js"
import * as QbTable from "../qb/QbTable.js"
import type { Intent } from "../SqlIntent.js"

export const registry = Registry.define({
	Things: {
		ThingDefined: { payload: { name: S.String, size: S.Number }, oneFactPer: ["name", "size"] },
		ThingRenamed: {
			payload: { name: S.String },
			backlinks: { thing: "ThingDefined" },
			oneFactPer: ["name", "thing"],
		},
		ThingRemoved: { payload: {}, backlinks: { thing: "ThingDefined" }, oneFactPer: ["thing"] },
	},
})

// ============================================================================
// The two declarations
// ============================================================================

export const things = Table.make("things", {
	id: Column.text().pipe(Column.primaryKey),
	name: Column.text(),
	size: Column.int().pipe(Column.default(Query.literal(0))),
	note: Column.text().pipe(Column.nullable),
	created_at: QbTable.timestamptz(),
	updated_at: QbTable.timestamptz(),
})

export const renames = Table.make("renames", {
	thing_id: Column.text().pipe(Column.primaryKey),
	latest: Column.text(),
	renamed_at: QbTable.timestamptz(),
	rename_event: Column.text(),
})

export const seen = Table.make("seen", {
	id: Column.text().pipe(Column.primaryKey),
	thing_id: Column.text(),
})

export const thingsOptions = {
	lww: ["name", "size"],
	touch: "updated_at",
	comment: "Things.",
	columns: { note: "A note." },
} as const

/**
 * The effect-qb declaration's options: the string form's, and the index on
 * `note` (the `indexes` option: effect-qb's `Index.make` would do, at a far
 * higher type cost, `bench/types`).
 */
export const thingsQbOptions = {
	...thingsOptions,
	indexes: [{ name: "idx_things_note", columns: ["note"] }],
} as const

export const renamesOptions = {
	lww: [{ group: "rename", at: "renamed_at", event: "rename_event" }],
} as const

export const thingsDdl = ddl`
	CREATE TABLE things (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		size INTEGER NOT NULL DEFAULT 0,
		note TEXT,
		created_at TIMESTAMPTZ NOT NULL,
		updated_at TIMESTAMPTZ NOT NULL
	)`

export const renamesDdl = ddl`
	CREATE TABLE renames (
		thing_id TEXT PRIMARY KEY,
		latest TEXT NOT NULL,
		renamed_at TIMESTAMPTZ NOT NULL,
		rename_event TEXT NOT NULL
	)`

export const seenDdl = ddl`CREATE TABLE seen (id TEXT PRIMARY KEY, thing_id TEXT NOT NULL)`

export const noteIndexDdl = ddl`CREATE INDEX idx_things_note ON things (note)`

/** The rows of the effect-qb declaration (`Table.SelectOf`), for typed intents. */
export type FamilyRows = QbTable.Rows<
	typeof things | typeof renames | typeof seen,
	{ things: "name" | "size"; renames: "rename" }
>

// ============================================================================
// Handlers, shared
// ============================================================================

type Reg = typeof registry

const backlink = (e: { readonly backlinks: unknown }, key: string) =>
	(e.backlinks as Readonly<Record<string, string>>)[key] ?? ""

const defined: ProjectorHandler<Reg, "ThingDefined"> = (e) =>
	Effect.succeed<ReadonlyArray<Intent>>([
		upsert("things", { id: e.id }, { name: e.payload.name }, stamp(e), {
			group: "name",
			insert: { created_at: e.occurredAt },
		}),
		upsert("things", { id: e.id }, { size: e.payload.size }, stamp(e), { group: "size" }),
		insert("seen", { id: e.id }, { thing_id: e.id }, stamp(e)),
	])

const renamed: ProjectorHandler<Reg, "ThingRenamed"> = (e) =>
	Effect.succeed<ReadonlyArray<Intent>>([
		upsert("things", { id: backlink(e, "thing") }, { name: e.payload.name }, stamp(e), {
			group: "name",
		}),
		upsert("renames", { thing_id: backlink(e, "thing") }, { latest: e.payload.name }, stamp(e), {
			group: "rename",
			insert: {},
		}),
	])

const removed: ProjectorHandler<Reg, "ThingRemoved"> = (e) =>
	Effect.succeed<ReadonlyArray<Intent>>([
		del("things", { id: backlink(e, "thing") }, stamp(e)),
		del("seen", { id: backlink(e, "thing") }, stamp(e)),
	])

const base = (id: string, batchSize: number) =>
	Projector.for(registry)
		.withId(id)
		.withName(id)
		.withSchema(id)
		.freshness(Freshness.ANALYTIC)
		.batchSize(batchSize)

/** The family with DDL strings. */
export const stringProjector = (batchSize = 1000) =>
	base("family_ddl", batchSize)
		.table("things", thingsDdl, thingsOptions)
		.table("renames", renamesDdl, renamesOptions)
		.table("seen", seenDdl)
		.index(noteIndexDdl)
		.events(["ThingDefined", "ThingRenamed", "ThingRemoved"])
		.on("ThingDefined", defined)
		.on("ThingRenamed", renamed)
		.on("ThingRemoved", removed)
		.build()

/** The same family with effect-qb tables. */
export const qbProjector = (batchSize = 1000) =>
	base("family_qb", batchSize)
		.table(things, thingsQbOptions)
		.table(renames, renamesOptions)
		.table(seen)
		.events(["ThingDefined", "ThingRenamed", "ThingRemoved"])
		.on("ThingDefined", defined)
		.on("ThingRenamed", renamed)
		.on("ThingRemoved", removed)
		.build()

// ============================================================================
// A history
// ============================================================================

const origin = DateTime.makeUnsafe("2026-10-01T00:00:00Z")
const at = (seconds: number) => DateTime.add(origin, { seconds })

const define = (name: string, size: number, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingDefined",
		payload: { name, size },
		backlinks: {},
		occurredAt: at(t),
	})

const rename = (thing: string, name: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingRenamed",
		payload: { name },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const remove = (thing: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingRemoved",
		payload: {},
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const append = (chains: ReadonlyArray<DraftEventChain<typeof registry, {}, {}, any>>) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.map(store.append(DraftEventChain.concat(chains)), (r) => r.all as ReadonlyArray<string>)
	)

/**
 * Three things; renames out of stamp order; `b` removed at 30, renamed at 25
 * (below the tombstone: lost) and at 45 (above it: revived); `c` removed
 * once and never renamed. Several appends, so several batches.
 */
export const history = Effect.gen(function* () {
	const [a, b, c] = yield* append([define("a", 3, 1), define("b", 30, 2), define("c", 7, 3)])
	yield* append([rename(a!, "a-late", 50), rename(a!, "a-early", 20), rename(b!, "b2", 40)])
	yield* append([remove(b!, 30), rename(b!, "b-lost", 25), remove(c!, 10)])
	yield* append([rename(b!, "b-revived", 45)])
	return [a!, b!, c!] as const
})
